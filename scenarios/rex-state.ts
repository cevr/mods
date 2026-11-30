// Real OpenCode TUIs in real terminals (ptys from Bun.spawn's `terminal`),
// with the Rex mod's TUI plugin (cmd/rex) loaded and told they run in a Rex
// pane (TERM_PROGRAM=rex, a made-up REX_SESSION and REX_BLOCK: never a real
// pane). The driver provides the isolated server, its configuration and the
// scripted model; each TUI is an ordinary client of them (the driver's
// `environment`), outside the driver's control, so its exit is the
// scenario's own. The scenario keeps every byte each TUI writes and, as a
// fake Rex, reads the program status (OSC 7501) and program resume (OSC 7577)
// reports out of them. Three TUIs:
//
// - `quit`, with a resume token (REX_RESUME_TOKEN, made up by the test): a
//   turn asks a question through the `question` form (answered "1"), runs a
//   shell command and ends; `/new` and a second turn switch to a new session;
//   `/exit` quits it, as the user would.
// - `signal`, with the token, started as Rex resumes the first session
//   (`-s <id>`): SIGTERM stops it, as a terminal that ends does.
// - `plain`, with no token: it starts, goes idle, and SIGTERM stops it.
//
// Last it prints every report each terminal received, in order and as sent
// (`{ tui, osc, body }`), as JSON after `rex heard: ` (tests/rex-state.test.ts
// parses and checks them), and writes the bytes to REX_STATE_LOG when set.
// Run: OPENCODE_DEV=<opencode checkout> REX_RESUME_TOKEN=<22+ of [A-Za-z0-9_-]> bunx opencode-drive run scenarios/rex-state.ts
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect, Option, Schedule, Stream } from "effect"
import { testHostEnv } from "../scripts/test-host.ts"
import { Llm, OpenCodeDriver } from "./test-driver.ts"
import { elapsedForReport } from "../tests/hang-guard.ts"

const ASK = "Run the slow check."
const ASK_AGAIN = "Say hello."
const COMMAND = "sleep 2 && echo checked"
const DONE = "The check passed."

const { env } = process
const { OPENCODE_DEV = "", REX_RESUME_TOKEN = "" } = env
const log = Option.fromUndefinedOr(env.REX_STATE_LOG)

/** Which TUI wrote a report. */
type Tui = "quit" | "signal" | "plain"

/** One report as its terminal received it: the TUI, the OSC number and the body, untouched. */
interface Sent {
  readonly tui: Tui
  /** "7501" or "7577". */
  readonly osc: string
  readonly body: string
}

const OSC = new RegExp(String.raw`\u001b\](7501|7577);([^\u0007\u001b]*)(?:\u0007|\u001b\\)`, "g")

/** Every byte each TUI wrote to its terminal, as text. */
const written: Record<Tui, string> = { quit: "", signal: "", plain: "" }

const sentBy = (tui: Tui): ReadonlyArray<Sent> =>
  [...written[tui].matchAll(OSC)].map((match) => ({ tui, osc: match[1] ?? "", body: match[2] ?? "" }))

/** The fields of a body, a base64 `msg`, `title` or `argv` element decoded: enough to wait on. */
const fieldsOf = (body: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    body.split(":").map((pair) => {
      const [name = "", ...rest] = pair.split("=")
      const value = rest.join("=")
      if (name === "msg" || name === "title") return [name, Buffer.from(value, "base64").toString("utf8")]
      if (name === "argv") return [name, value.split(",").map((arg) => Buffer.from(arg, "base64").toString("utf8")).join(" ")]
      return [name, value]
    }),
  )

const status = (tui: Tui) => sentBy(tui).filter((sent) => sent.osc === "7501").map((sent) => fieldsOf(sent.body))
const resumes = (tui: Tui) => sentBy(tui).filter((sent) => sent.osc === "7577").map((sent) => fieldsOf(sent.body))

/** The fork's TUI as the driver starts it for a development checkout, with `args`. */
const tuiCommand = (args: ReadonlyArray<string>) => {
  const solid = join(OPENCODE_DEV, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js")
  return [process.execPath, "--conditions=browser", `--preload=${solid}`, join(OPENCODE_DEV, "packages", "cli", "src", "index.ts"), ...args]
}

/** Polls `check` every 50 ms for up to `seconds`, failing with `what` when it never holds. */
const until = (check: () => boolean, what: string, seconds: number) =>
  Effect.sync(check).pipe(
    Effect.filterOrFail(Boolean, () => what),
    Effect.retry({ schedule: Schedule.spaced("50 millis"), times: seconds * 20 }),
  )

export default OpenCodeDriver.use(
  {
    opencode: { dev: OPENCODE_DEV },
    config: { autoupdate: false, username: "Demo" },
    tuiConfig: { animations: false, tabs: { mode: "off" }, plugins: [`${process.cwd()}/cmd/rex`] },
    tui: { viewport: { cols: 100, rows: 30 } },
    project: { git: true },
  },
  ({ llm, directory, environment }) =>
    Effect.gen(function* () {
      yield* llm.serve((req) => {
        const s = JSON.stringify(req)
        if (s.includes("You name conversations") && s.includes(ASK_AGAIN)) return Stream.make(Llm.text("rex again"), Llm.finish())
        if (s.includes("You name conversations")) return Stream.make(Llm.text("rex check"), Llm.finish())
        if (s.includes(ASK_AGAIN)) return Stream.make(Llm.text("Hello."), Llm.finish())
        if (s.includes("call_check")) return Stream.make(Llm.text(DONE), Llm.finish())
        if (s.includes("call_pick")) return Stream.make(Llm.toolCall({ index: 0, id: "call_check", name: "shell", input: { command: COMMAND } }), Llm.finish("tool-calls"))
        return Stream.make(
          Llm.toolCall({
            index: 0,
            id: "call_pick",
            name: "question",
            input: { questions: [{ question: "Which check should run?", header: "Check", options: [{ label: "Slow", description: "the slow one" }, { label: "Fast", description: "the fast one" }] }] },
          }),
          Llm.finish("tool-calls"),
        )
      })

      /** One TUI in a pty of its own, its bytes kept under `tui`; the resume token only when `token`. Killed when the scenario ends early. */
      const start = (tui: Tui, token: boolean, args: ReadonlyArray<string> = []) => {
        const exited = { done: false }
        // Neither Rex's own token, should the run start in a Rex pane, nor the test's under its own name reaches the TUI but as OSC7577_TOKEN.
        const { OSC7577_TOKEN: _inherited, REX_RESUME_TOKEN: _test, ...rest } = env
        const resume = Option.match(Option.liftPredicate(REX_RESUME_TOKEN, () => token), { onNone: () => ({}), onSome: (value) => ({ OSC7577_TOKEN: value }) })
        const decoder = new TextDecoder()
        return Effect.acquireRelease(
          Effect.sync(() => {
            const child = Bun.spawn(tuiCommand(args), {
              cwd: directory,
              onExit: () => {
                exited.done = true
              },
              env: { ...rest, ...environment, TERM: "xterm-256color", TERM_PROGRAM: "rex", REX_SESSION: `session:rex-state-${tui}`, REX_BLOCK: `block:rex-state-${tui}`, ...resume, ...testHostEnv() },
              terminal: {
                cols: 100,
                rows: 30,
                data: (_terminal, data) => {
                  written[tui] += decoder.decode(data, { stream: true })
                },
              },
            })
            return { child, exited }
          }),
          ({ child }) =>
            Effect.sync(() => {
              if (!exited.done) child.kill("SIGKILL")
              child.terminal?.close()
            }),
        )
      }

      /** Types `text` as a user would, until the screen shows it (keys sent before the composer has the focus are lost), then Enter. */
      const typeIn = (tui: Tui, child: Bun.Subprocess, text: string) =>
        Effect.sync(() => {
          const before = written[tui].length
          child.terminal?.write(text)
          return before
        }).pipe(
          Effect.flatMap((before) => until(() => written[tui].slice(before).includes(text.slice(-4)), `the composer never showed ${text}`, 2)),
          Effect.retry({ times: 10 }),
          Effect.andThen(Effect.sync(() => child.terminal?.write("\r"))),
        )

      // The user's TUI: a question, a shell call, a new session, a quit.
      const quit = yield* start("quit", true)
      yield* until(() => status("quit").some((report) => report.state === "idle"), "the TUI never reported idle", 60)
      yield* until(() => resumes("quit").some((report) => report.argv === "opencode"), "the TUI never reported its resume command off a session", 10)
      yield* typeIn("quit", quit.child, ASK)
      yield* until(() => status("quit").some((report) => report.state === "blocked" && report.kind === "question"), "Rex never heard the question block the session", 30)
      yield* Effect.sync(() => quit.child.terminal?.write("1"))
      yield* until(() => status("quit").some((report) => report.state === "working" && report.msg === `shell: ${COMMAND}`), "Rex never heard the command at work", 30)
      yield* until(() => {
        const reports = status("quit")
        const working = reports.findIndex((report) => report.state === "working" && report.msg === `shell: ${COMMAND}`)
        return reports.slice(working).some((report) => report.state === "idle" && report.title === "rex check")
      }, "Rex never heard the session idle after the turn", 30)
      const first = Option.getOrElse(Option.fromUndefinedOr(resumes("quit").findLast((report) => (report.argv ?? "").startsWith("opencode -s "))?.argv), () => "")
      yield* typeIn("quit", quit.child, "/new")
      yield* until(() => resumes("quit").at(-1)?.argv === "opencode", "the TUI never reported the new session's home", 10)
      yield* typeIn("quit", quit.child, ASK_AGAIN)
      yield* until(() => {
        const last = resumes("quit").at(-1)?.argv ?? ""
        return last.startsWith("opencode -s ") && last !== first
      }, "the TUI never reported the second session", 30)
      yield* until(() => status("quit").some((report) => report.state === "idle" && report.title === "rex again"), "Rex never heard the second session idle", 30)
      yield* typeIn("quit", quit.child, "/exit")
      yield* until(() => quit.exited.done, "the TUI did not exit within 15 s of /exit", 15)
      yield* until(() => resumes("quit").at(-1)?.clear === "1", "Rex never heard the resume record cleared after /exit", 2)

      // The terminal resumes the first session; then the terminal ends.
      const resumed = yield* start("signal", true, first.split(" ").slice(1))
      yield* until(() => resumes("signal").some((report) => report.argv === first), "the resumed TUI never reported its session", 60)
      yield* until(() => status("signal").some((report) => report.state === "idle" && report.title === "rex check"), "the resumed TUI never reported idle", 30)
      const elapsed = elapsedForReport()
      yield* Effect.sync(() => resumed.child.kill("SIGTERM"))
      yield* until(() => resumed.exited.done, "the TUI did not exit within 15 s of its SIGTERM", 15)
      yield* Console.log(`the TUI exited ${elapsed()} after SIGTERM`)
      // Bytes still in the pty when it exited.
      yield* until(() => status("signal").at(-1)?.state === "clear", "Rex never heard the record cleared after the TUI's SIGTERM", 2)

      // A terminal that gives no token.
      const plain = yield* start("plain", false)
      yield* until(() => status("plain").some((report) => report.state === "idle"), "the tokenless TUI never reported idle", 60)
      yield* Effect.sync(() => plain.child.kill("SIGTERM"))
      yield* until(() => plain.exited.done, "the tokenless TUI did not exit within 15 s of its SIGTERM", 15)
      yield* until(() => status("plain").at(-1)?.state === "clear", "Rex never heard the tokenless TUI's record cleared", 2)
    }).pipe(
      Effect.scoped,
      Effect.ensuring(
        Effect.suspend(() => {
          Option.map(log, (path) => writeFileSync(path, Object.values(written).join("")))
          return Console.log(`rex heard: ${JSON.stringify([...sentBy("quit"), ...sentBy("signal"), ...sentBy("plain")])}`)
        }),
      ),
    ),
)
