// agy as a subagent kind, in real OpenCode with the seam (`ctx.agent.external`):
// the scripted parent's kernel cell calls `tools.subagent({ agent: "agy" })`,
// the host makes a child session and hands its turn to the acp-agent plugin,
// whose agy (scenarios/fake-agy.ts) calls its one tool, the kernel cell, in
// that child session: the cell keeps a binding and writes a file. The child's
// reply (the fake's text, streamed as agent_message_chunk) comes back to the
// parent as the subagent's background result; the parent's own kernel has no
// such binding, and a follow-up turn on the child reads it back (the cell ran
// in the child's kernel, on the agy kept for the child). Then the parent stops
// that idle child and three times starts a child, waits for its reply and stops
// it: no agy or bridge process of the plugin is left.
// Run: OPENCODE_DEV=<fork with the seam> SCENARIO_OUT=out bunx opencode-drive run scenarios/agy-subagent.ts
//
// It writes, under SCENARIO_OUT: `file.txt` (the file the cell wrote, or
// "missing"), `request.json` (the parent's last model request, which holds
// its cell's answer), `final.txt` (the last frame), `left.txt` (the agy
// processes left after the stops; empty expected), `dock.txt` (each distinct dock row of the first child seen
// while the run went on: its model cell is agy's, never the host's stand-in), `child.json` (the first child's messages: its
// transcript), `midturn.json` (a child's step seen running with usage already on it) and `done.timeout.txt` when the run does not finish.
import { BunServices } from "@effect/platform-bun"
import { Array as Arr, Effect, Fiber, FileSystem, Option, Path, Ref, Schedule, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

const env = (name: string) => Option.fromUndefinedOr(import.meta.env[name])
/** The repository: ACP_ROOT when the runner names it, else the folder the run started in (run from the repository). */
const root = Option.getOrElse(Option.orElse(env("ACP_ROOT"), () => env("PWD")), () => ".")
const out = Option.getOrElse(env("SCENARIO_OUT"), () => "out")
const acpDir = `${out}/acp`
const loginsDir = `${out}/logins`
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface Frame {
  readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string }> }>
}
const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

const ASK = "Have agy write the file as a subagent."
const FILE = "agy-subagent.txt"
/** The child's cell: keep a binding in its kernel, and write the file. */
const CODE = `await new Promise((done) => setTimeout(done, 1500)); const agyCell = "kept in the child"; await tools.write({ path: "${FILE}", content: "written by agy\\n" })`
const STARTED = "The agy subagent is running."
const DONE = "The agy subagent answered."
/** The child's reply, handed to the parent as a background result. */
const LETTER = /<background-result kind=\\"subagent\\" sessionID=/

/** A child's step still running with usage already on it: agy's usage reached the host mid-turn. */
const LiveStep = Schema.Struct({ type: Schema.Literal("assistant"), tokens: Schema.Struct({ input: Schema.Number }), time: Schema.Struct({ completed: Schema.optionalKey(Schema.Unknown) }) })
const decodeLive = Schema.decodeUnknownOption(LiveStep)
const liveIn = (messages: ReadonlyArray<unknown>) =>
  messages.flatMap((message) => Option.toArray(Option.filter(decodeLive(message), (step) => step.tokens.input > 0 && Option.isNone(Option.fromUndefinedOr(step.time.completed)))))

const say = (words: string): Stream.Stream<Llm.Output> => Stream.make(Llm.text(words), Llm.finish())
const cell = (id: string, code: string): Stream.Stream<Llm.Output> => Stream.make(Llm.toolCall({ index: 0, id, name: "kernel", input: { code } }), Llm.finish("tool-calls"))
const LETTER_START = '<background-result kind=\\"subagent\\"'
const CHILD = /<background-result kind=\\"subagent\\" sessionID=\\"(ses_[A-Za-z0-9]+)/

/** The first child the parent heard from. */
const childOf = (s: string) => Option.getOrElse(Option.flatMap(Option.fromNullishOr(CHILD.exec(s)), (match) => Option.fromUndefinedOr(match[1])), () => "")

/**
 * One cell: stop `first` (idle, its agy kept), then three times start an agy child, wait until it has replied, and
 * stop it. It answers each stop's state; the run then counts the agy and bridge processes left (none expected).
 */
const stops = (first: string) => `
const settled = async (handle) => {
  for (let tick = 0; tick < 300; tick++) {
    const now = await handle.refresh()
    if (now.state !== "running") return now.state
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return "timeout"
}
const said = [(await (await tools.subagent.handle(${encode(first)})).stop()).state]
for (const n of [1, 2, 3]) {
  const handle = await tools.subagent({ agent: "agy", description: "stop " + n, prompt: '"reply ' + n + '"' })
  said.push(await settled(handle))
  said.push((await handle.stop()).state)
}
"stops: " + said.join(",")`

/** The parent's next answer to a request whose JSON is `s`. */
const answer = (s: string): Stream.Stream<Llm.Output> => {
  if (s.includes("You name conversations")) return say("agy subagent")
  // A model agy does not offer is refused with the list it offers; one it offers is the one the child runs on.
  if (!s.includes("call_bad")) return cell("call_bad", `await tools.subagent(${encode({ agent: "agy", model: "gemini-4-carbon-high", description: "a model agy lacks", prompt: "1" })}).then(() => "taken", (error) => "refused: " + error.message)`)
  if (!s.includes("call_agy")) return cell("call_agy", `await tools.subagent(${encode({ agent: "agy", model: "gemini-4-neon-high", description: "write the file", prompt: CODE })})`)
  if (!LETTER.test(s)) return say(STARTED)
  // The child's binding is not the parent's: its cell ran in the child's own kernel.
  if (!s.includes("call_parent")) return cell("call_parent", `"parent sees " + typeof agyCell`)
  // A follow-up turn on the same child reads the binding back: its cell runs in the child's kernel again, on the kept agy.
  if (!s.includes("call_again")) {
    return cell("call_again", `await tools.subagent(${encode({ agent: "agy", description: "read it back", sessionID: childOf(s), prompt: "agyCell" })})`)
  }
  if (s.split(LETTER_START).length < 3) return say(STARTED)
  // Stop the first child, idle with its agy kept; then three times start a child, wait for its reply, and stop it.
  if (!s.includes("call_stops")) return cell("call_stops", stops(childOf(s)))
  return say(DONE)
}

export default OpenCodeDriver.use(
  {
    opencode: Option.getOrUndefined(Option.map(env("OPENCODE_DEV"), (dev) => ({ dev }))),
    config: {
      autoupdate: false,
      username: "Demo",
      plugins: [`${root}/cmd/kernel`, `${root}/cmd/orchestrate`, { package: `${root}/cmd/acp-agent`, options: { dir: acpDir, logins: loginsDir, agy: ["env", `FAKE_AGY_LOG=${out}/fake-agy.log`, "bun", `${root}/scenarios/fake-agy.ts`] } }],
    },
    tuiConfig: { animations: false, tabs: { mode: "off" }, plugins: [`${root}/cmd/prime`] },
    tui: { viewport: { cols: 120, rows: 40 } },
    llm: { settlementTimeout: 180_000 },
    project: { git: true, files: { "README.md": "agy subagent scenario\n" } },
  },
  ({ ui, llm, directory, opencode }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const last = yield* Ref.make("")
      // The first child's dock rows (its description names its unit), each distinct one as it was drawn.
      const rows = yield* Ref.make<ReadonlySet<string>>(new Set())
      const seen = (frame: Frame) => Ref.update(rows, (was) => new Set([...was, ...text(frame).split("\n").filter((line) => line.includes("write the file") && line.includes("──")).map((line) => line.trim())]))
      // The fake agy's one login, `main`, signed in (the fake keeps its sign-in as a marker in its gemini dir).
      yield* fs.makeDirectory(path.join(loginsDir, "main", ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(path.join(loginsDir, "main", ".gemini", "antigravity-cli", "fake-agy-signed-in"), "")
      yield* llm.serve((req) => {
        const s = encode(req)
        return Stream.unwrap(Effect.as(Effect.when(Ref.set(last, s), Effect.succeed(!s.includes("You name conversations"))), answer(s)))
      })
      const log = path.join(directory, "..", "logs", "opencode", "log", "opencode-local.log")
      // Watches the children while the run goes on for a step with usage before its end; the first one is kept.
      const watching = yield* opencode.session.list().pipe(
        Effect.map((page) => page.data.filter((session) => Option.isSome(Option.fromNullishOr(session.parentID)))),
        Effect.flatMap((children) => Effect.forEach(children, (session) => opencode.session.context({ sessionID: session.id }))),
        Effect.flatMap((all) => Option.match(Arr.head(liveIn(all.flat())), { onNone: () => Effect.fail("pending"), onSome: Effect.succeed })),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 900 }),
        Effect.flatMap((step) => fs.writeFileString(out + "/midturn.json", encode(step))),
        Effect.ignore,
        Effect.forkChild,
      )
      yield* ui.submit(ASK)
      yield* ui.capture().pipe(
        Effect.tap(seen),
        Effect.flatMap((frame) => Effect.when(Effect.fail("pending"), Effect.succeed(!text(frame).includes(DONE)))),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: Number(Option.getOrElse(env("ACP_WAIT_TICKS"), () => "1200")) }),
        Effect.tapError(() =>
          ui.capture().pipe(
            Effect.flatMap((frame) => fs.writeFileString(`${out}/done.timeout.txt`, text(frame))),
            Effect.andThen(Effect.flatMap(Ref.get(last), (s) => fs.writeFileString(`${out}/request.json`, s))),
            Effect.andThen(fs.copyFile(log, `${out}/server.log`).pipe(Effect.ignore)),
          ),
        ),
      )
      // The children have ended by now, so their units hide: the dock takes the keys (Down) and ctrl+o shows the done ones.
      yield* ui.press("down")
      yield* ui.press("o", { ctrl: true })
      yield* ui.capture().pipe(
        Effect.tap(seen),
        Effect.flatMap((frame) => Effect.when(Effect.fail("pending"), Effect.succeed(!text(frame).split("\n").some((line) => line.includes("write the file") && line.includes("neon high"))))),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
        Effect.ignore,
      )
      yield* Fiber.interrupt(watching)
      yield* fs.writeFileString(`${out}/dock.txt`, [...(yield* Ref.get(rows))].join("\n"))
      yield* fs.writeFileString(`${out}/file.txt`, yield* fs.readFileString(path.join(directory, FILE)).pipe(Effect.orElseSucceed(() => "missing")))
      yield* fs.writeFileString(`${out}/request.json`, yield* Ref.get(last))
      // The first child's transcript, as the server keeps it: what agy did in its turn, part by part.
      const child = childOf(yield* Ref.get(last))
      const listed = yield* opencode.session.list().pipe(Effect.map((page) => page.data), Effect.orElseSucceed(() => []))
      const transcript = yield* Effect.forEach(listed.filter((session) => session.id === child), (session) => opencode.session.context({ sessionID: session.id })).pipe(
        Effect.map((found) => Option.getOrElse(Option.fromUndefinedOr(found[0]), () => [])),
        Effect.orElseSucceed(() => []),
      )
      yield* fs.writeFileString(`${out}/child.json`, encode(transcript))
      yield* fs.writeFileString(`${out}/final.txt`, text(yield* ui.capture()))
      yield* fs.copyFile(log, `${out}/server.log`).pipe(Effect.ignore)
      // The agy and bridge processes of this run's plugin left after the stops: none expected.
      const left = yield* spawner.string(ChildProcess.make("pgrep", ["-fl", acpDir], { forceKillAfter: "5 seconds" })).pipe(Effect.orElseSucceed(() => ""))
      yield* fs.writeFileString(`${out}/left.txt`, left)
    }).pipe(Effect.provide(BunServices.layer)),
)
