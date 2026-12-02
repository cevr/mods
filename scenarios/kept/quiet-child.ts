// A working child is quiet: a worker whose cell starts a background shell ends its turn, and its parent hears nothing (no
// report, no note, no turn) while the shell runs; when the shell ends and the child is done, the parent gets exactly
// one report. Needs a fork with quiet reports (feat/quiet-reports): an older one reports each idle as "running".
import { Effect, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, holdsFor, kernelCall, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { reportsOf } from "./handback-once.ts"

const SLEEP = "sleep 27"
const CHILD_WORD = "QUIET_CHILD_SAID"

/** The child's shell still running. */
const sleeping = Effect.sync(() => table().filter((proc) => proc.args === SLEEP).length > 0)

/** The parent's turns: each wake of it is one. */
const turns = (text: string) => text.split('"type":"assistant"').length - 1

export const quietChild: Scenario = {
  name: "quiet-child",
  covers: ["mods/kernel/", "cmd/kernel/", "mods/orchestrate/", "cmd/orchestrate/", "mods/subagents/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const parent = yield* session(server)
    const task = `${kernelCall(`await tools.shell({ command: ${quote(`${SLEEP}; echo QUIET_SHELL_DONE`)}, description: "Quiet sleeper", background: true })`)}\nverify: say ${CHILD_WORD}`
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Quiet child", prompt: ${quote(task)} }).then((h) => h.sessionID)`), "START")
    const child = Option.getOrElse(started, () => "")
    const settled = yield* until(context(server, parent), (text) => text.includes("START_SAID"), 30_000)
    const base = turns(settled.value)
    // The worker's cell starts its shell and answers at once; the worker then ends its turn with the shell running.
    const ran = yield* until(sleeping, (running) => running, 30_000)
    // While the shell runs: no report and no turn of the parent.
    const quiet = yield* holdsFor(Effect.zip(context(server, parent), sleeping), ([text, running]) => !running || (reportsOf(text, child) === 0 && turns(text) === base), 40_000)
    const during = quiet.value[0]
    const done = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0, 60_000)
    const after = yield* holdsFor(context(server, parent), (text) => reportsOf(text, child) <= 1, 6000)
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
