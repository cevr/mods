// A worker that waits on its own background shell command, in the Prime look
// with the orchestrate plugin: it moves a shell command to the background
// and ends its turn, and OpenCode tells the parent nothing while its own
// background work runs (the fork's 3e159b023c: a subagent reports once, when
// its own background work has ended); the shell's stop notice wakes it, and
// the answer it writes then reaches the parent as its one report. Replayed
// against OpenCode with a scripted model.
//
// The shell command waits for a release file the scenario writes once it has
// the waiting frame, so the waiting state lasts as long as the frame takes to
// come, however slow the host: a fixed `sleep 3` can end before the worker's
// waiting row draws, and then the frame never comes.
// Run: OPENCODE_DEV=<opencode checkout> OPENCODE_DRIVE_MEDIA_DIR=<dir> bunx opencode-drive run scenarios/prime-wake.ts
//
// The parent's model says which report it got: `Root heard: …` for the
// answer written after the shell, `Root heard it waits.` for the line the
// worker wrote before it, were that reported while it still waited.
//
// It writes, under SCENARIO_OUT:
// - `wake-bg-waiting`: the worker has ended its turn and waits on its shell;
// - `wake-bg-done`: its answer has reached the parent.
// Both at All: a finished worker's notice shows its report only there.
// Each frame is a `.txt` of its text and a `.json` of its styled lines. A
// wait that times out writes `<frame>.timeout.txt` and keeps the run's server
// and TUI logs in `<frame>.logs`.
import { Effect, Schedule, Stream } from "effect"
import { cpSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { Llm, OpenCodeDriver } from "./test-driver.ts"
import { inLedgerProject, ledgerOptions } from "../tests/ledger.ts"
import { envelopesInJson } from "../sim/envelopes.ts"

const root = process.cwd()
const out = resolve(process.env.SCENARIO_OUT ?? "out")
type Frame = { lines: ReadonlyArray<{ spans: ReadonlyArray<{ text: string }> }> }
const text = (frame: Frame) => frame.lines.map((l) => l.spans.map((s) => s.text).join("").trimEnd()).join("\n")

const ASK = "Run the slow check in a background worker."
const STARTED = "Worker started."
const WAITING = "Waiting for the check."
const HEARD_WAITING = "Root heard it waits."
// The worker moves its shell command to the background, ends its turn, and answers once its shell's notice wakes it.
const WORKER = {
  id: "call_bg",
  description: "Run the slow check",
  prompt: "Worker brief B.",
  shell: "call_sleep_b",
  release: `${out}/release-bg`,
  answer: "Background check passed after its shell.",
  heard: "Root heard: the background check passed.",
}

const finish = (words: string) => Stream.make(Llm.text(words), Llm.finish())

/** The worker's slow check: it ends once the scenario writes its release file, or after two minutes. */
const check = `for i in $(seq 600); do [ -e '${WORKER.release}' ] && exit 0; sleep 0.2; done`

/** The worker's next step: start its shell, then wait, then answer once the shell's notice is in. */
const work = (request: string) => {
  if (!request.includes(WORKER.shell))
    return Stream.make(
      Llm.toolCall({ index: 0, id: WORKER.shell, name: "shell", input: { command: check, background: true } }),
      Llm.finish("tool-calls"),
    )
  // The shell's stop notice, in either envelope (mods/subagents/envelope.ts).
  if (envelopesInJson(request).some((each) => each.kind === "shell")) return finish(WORKER.answer)
  return finish(WAITING)
}

/** The parent's next step: start the worker, then say which report it got. */
const lead = (request: string) => {
  if (!request.includes(WORKER.id))
    return Stream.make(
      Llm.toolCall({ index: 0, id: WORKER.id, name: "subagent", input: { description: WORKER.description, prompt: WORKER.prompt } }),
      Llm.finish("tool-calls"),
    )
  if (request.includes(WORKER.answer)) return finish(WORKER.heard)
  if (request.includes(WAITING)) return finish(HEARD_WAITING)
  return finish(STARTED)
}

export default OpenCodeDriver.use(
  {
    opencode: process.env.OPENCODE_DEV ? { dev: process.env.OPENCODE_DEV } : undefined,
    config: {
      autoupdate: false,
      username: "Demo",
      // A Wednesday afternoon, so the Sabbath never stops the worker; the call log stays in the run's output.
      plugins: [{ package: `${root}/cmd/orchestrate`, options: { now: "2026-11-04T15:00:00Z", ...ledgerOptions(out) } }],
    },
    tuiConfig: {
      animations: false,
      tabs: { mode: "off" },
      theme: { name: "prime", mode: "dark" },
      plugins: [`${root}/cmd/prime`],
      // Each call its own row, as these frames read them; the default (low) folds a turn's calls into one.
      session: { verbosity: "medium" },
    },
    tui: { viewport: { cols: 106, rows: 40 } },
    project: {
      git: true,
      files: { ".opencode/themes/prime.json": readFileSync(`${root}/themes/prime.json`, "utf8") },
    },
  },
  ({ ui, llm, artifacts, directory }) =>
    Effect.gen(function* () {
      // The scenario's project: its directory given an origin, registered on the scratch ledger (no project, no rows).
      yield* inLedgerProject(out, directory)
      yield* llm.serve((req) => {
        const s = JSON.stringify(req)
        if (s.includes("You name conversations")) return finish("slow check")
        // The worker's request carries its brief but never the parent's prompt.
        if (!s.includes(ASK) && s.includes(WORKER.prompt)) return work(s)
        return lead(s)
      })
      // Under load the host's startup panel can still sit beneath the rows; a
      // frame is ready only once it has gone.
      const until = (name: string, ready: (frame: string) => boolean, times = 300) =>
        ui.capture().pipe(
          Effect.flatMap((frame) => (ready(text(frame)) && !text(frame).includes("Finishing startup") ? Effect.void : Effect.fail("pending"))),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times }),
          Effect.tapError(() =>
            ui.capture().pipe(
              Effect.map((frame) => writeFileSync(`${out}/${name}.timeout.txt`, text(frame))),
              // The run's server and TUI logs go with the run; keep them beside the frame.
              Effect.andThen(Effect.sync(() => cpSync(`${artifacts}/logs`, `${out}/${name}.logs`, { recursive: true }))),
            ),
          ),
        )
      const save = (name: string) =>
        Effect.gen(function* () {
          const { images: _, ...frame } = yield* ui.capture()
          writeFileSync(`${out}/${name}.txt`, text(frame))
          writeFileSync(`${out}/${name}.json`, JSON.stringify(frame))
          console.log("screenshot:", yield* ui.screenshot(name))
        })
      const waiting = (frame: string) =>
        frame.split("\n").some((line) => new RegExp(`${WORKER.description}  ●──◆──○  implement  gpt-sim-model m… +[\\dhms ]+  waits on its shell`).test(line))

      // At All the parent's subagent call is a `✓ subagent · …` row (below All, `● Ran …`).
      const atAll = (frame: string) => /^ {2}\S subagent · /m.test(frame)
      // Ctrl+O until the frame shows All. A press is never taken on faith: one sent while the
      // session screen was still coming up was lost under load (batch bh), and the frames then
      // read Details, where a finished worker's notice is its header alone. A press that went
      // past All (to Overview) just cycles on.
      const toAll = Effect.gen(function* () {
        for (let press = 0; press < 6; press++) {
          if (atAll(text(yield* ui.capture()))) return
          yield* ui.press("o", { ctrl: true })
          yield* ui.capture().pipe(
            Effect.filterOrFail((frame) => atAll(text(frame)), () => "pending"),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 30 }),
            Effect.ignore,
          )
        }
        return yield* until("wake-all", atAll, 0)
      })

      yield* ui.submit(ASK)
      // The parent's call has drawn its row (and its line after it), at whatever level the TUI shows.
      yield* until("wake-started", (frame) => frame.includes(STARTED))
      // At All (Ctrl+O) the worker's notices hang their reports under their headers, which the frames read.
      yield* toAll
      // The worker has said it waits and ended its turn, and its row says it waits on its shell; the parent
      // has no report yet. Its shell still runs, until the release.
      yield* until("wake-bg-waiting", (frame) => frame.includes(STARTED) && waiting(frame))
      yield* save("wake-bg-waiting")
      yield* Effect.sync(() => writeFileSync(WORKER.release, ""))
      yield* until("wake-bg-done", (frame) => frame.includes(WORKER.heard) && frame.includes(WORKER.answer))
      yield* save("wake-bg-done")
    }),
)
