// The status mod's one handler: read the call log and the runs, each on its
// own, and answer with what could be read and why the rest could not. Status
// decides nothing, so it has no aggregate: the call log folds into the
// AgentCalls view, and the runs' tables parse into units.
import { Context, Effect, Layer, Option, Result } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { AgentCalls, live, runSession } from "./agent-calls.ts"
import { unitsOf } from "./run-table.ts"
import { CallLog, RunTables } from "./service.ts"
import type { Snapshot } from "./status.ts"

export class Status extends Context.Service<
  Status,
  {
    /** The live agents and the runs of the repository holding `directory`. A half that cannot be read is empty, and `errors` says why. */
    readonly snapshot: (directory: string) => Effect.Effect<Snapshot>
  }
>()("dotfiles-opencode/status/Status") {}

export const layer = Layer.effect(
  Status,
  Effect.gen(function* () {
    const callLog = yield* CallLog
    const runTables = yield* RunTables
    return {
      snapshot: Effect.fn("Status.snapshot")(function* (directory: string) {
        const [calls, tables] = yield* Effect.all(
          [callLog.events.pipe(Effect.map((events) => fold(AgentCalls, events)), Effect.result), runTables.list(directory).pipe(Effect.result)],
          { concurrency: "unbounded" },
        )
        const agents = Result.map(calls, live)
        /** Each run, naming its orchestrator when the call log can be read and shows a step of one of its units. */
        const runs = Result.map(tables, (listed) =>
          listed.runs.map((run) => {
            const units = unitsOf(run.table)
            const row = { name: run.name, ...(run.dir === undefined ? {} : { dir: run.dir }), units }
            const session = Option.flatMap(Result.getSuccess(calls), (state) => runSession(state, run.name, units.map((unit) => unit.unit)))
            return Option.match(session, { onNone: () => row, onSome: (owner) => ({ ...row, session: owner }) })
          }),
        )
        return {
          agents: Result.getOrElse(agents, () => []),
          runs: Result.getOrElse(runs, () => []),
          errors: [
            ...(Result.isFailure(agents) ? [`Agents: ${agents.failure.message}`] : []),
            // The runs not listed at all, or each run the script failed on, on its own: the other runs still show.
            ...Result.match(tables, { onFailure: (failure) => [failure], onSuccess: (listed) => listed.unreadable }).map((each) => `Runs: ${each.message}`),
          ],
        }
      }),
    }
  }),
)
