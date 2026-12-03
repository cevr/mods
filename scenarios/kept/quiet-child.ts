// A working child is quiet: a worker whose cell starts a background shell ends its turn, and its parent hears nothing (no
// report, no note, no turn) while the shell runs (it blocks on a FIFO until the scenario writes to it); when the shell
// ends and the child is done, the parent gets exactly one report. Needs a fork with quiet reports (feat/quiet-reports):
// an older one reports each idle as "running".
import { Effect, FileSystem, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, kernelCall, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

/** The child's shell: it blocks reading a FIFO in the scenario's folder until the scenario writes to it (no timer ends it). */
const blocked = (fifo: string) => `cat ${fifo}`
const CHILD_WORD = "QUIET_CHILD_SAID"

/** The child's shell still running. */
const running = (fifo: string) => Effect.sync(() => table().filter((proc) => proc.args === blocked(fifo)).length > 0)

/** The parent's turns: each wake of it is one. */
const turns = (text: string) => text.split('"type":"assistant"').length - 1

export const quietChild: Scenario = {
  name: "quiet-child",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/orchestrate/", "cmd/orchestrate/", "mods/subagents/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const fifo = `${scratch.dir}/release.fifo`
    yield* exec("fifo", "/usr/bin/mkfifo", [fifo], { cwd: scratch.dir, env: {} })
    const parent = yield* session(server)
    const task = `${kernelCall(`await tools.shell({ command: ${quote(`${blocked(fifo)}; echo QUIET_SHELL_DONE`)}, description: "Quiet sleeper", background: true })`)}\nverify: say ${CHILD_WORD}`
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Quiet child", prompt: ${quote(task)} }).then((h) => h.sessionID)`), "START")
    const child = Option.getOrElse(started, () => "")
    // The parent's own turn is over once its reply says START_SAID (the prompt holds the word once, the reply again).
    const settled = yield* until(context(server, parent), (text) => text.split("START_SAID").length > 2, 30_000)
    const base = turns(settled.value)
    // The worker's cell starts its shell and answers at once; the worker then ends its turn with the shell running.
    const ran = yield* until(running(fifo), (up) => up, 30_000)
    // While the shell runs (it blocks on the FIFO until the scenario writes): once the server settled, with the worker's
    // turn over and its shell still running, the parent has no report and took no turn.
    const quiet = yield* onceSettled(server, Effect.zip(context(server, parent), running(fifo)), ([text, up]) => up && reportsOf(text, child) === 0 && turns(text) === base)
    const during = quiet.value[0]
    // The shell ends when the scenario writes to its FIFO; the worker is then done and its report comes.
    yield* fs.writeFileString(fifo, "go\n").pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "release", reason: String(cause) })))
    const done = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0, 60_000)
    const after = yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, child) <= 1)
    const reports = reportsOf(after.value, child)
    const still = plain(after.value).includes("Background work still running")
    return outcomeOf([
      [child.startsWith("ses_"), `the parent starts a worker (${Option.getOrElse(started, () => "no answer")})`],
      [ran.held, "the worker's shell runs"],
      [quiet.held, `while the shell runs the parent gets no report and takes no turn (${reportsOf(during, child)} reports, ${turns(during) - base} turns)`],
      [done.held, "when the shell ends and the worker is done, its report comes"],
      [reports === 1 && !still, `exactly one report, of a finished worker (${[String(reports), ...Option.toArray(Option.liftPredicate("it says work still runs", () => still))].join(", ")})`],
    ], [`note: the parent's session ends: ${plain(after.value).slice(-1200)}`])
  }),
}
