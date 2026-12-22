// Orchestrate's subagent calls as the host's ledger holds them (@dotfiles/opencode-orchestrate session-reports.ts):
// each subagent session a root started, as the call and the return the status model folds (agent-calls.ts). A
// session is its own call: started, and returned `running` until its newest start has an end after it, then
// `completed` (or `error` when it failed). A ledger that does not answer is `CallLogUnreadable`, with its reason. The
// rows are the checkout's project's only (the ledger shows each session its own project); a checkout in none has none.
import { DateTime, Effect, Layer, Option } from "effect"
import { type SessionRow, sessionsWhere } from "@dotfiles/opencode-orchestrate/ledger-store"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import type { HostRun } from "@dotfiles/opencode-orchestrate/session-ends"
import { AgentCalled, AgentReturned, type Event } from "../agent-calls.ts"
import { CallLog, CallLogUnreadable } from "../service.ts"

/** How far back the calls are read: a call older than three days is no live one, and owns no run now. */
export const READ_WITHIN_HOURS = 72

/** Whether a session's call is open: no end after its newest start. */
export const isOpen = (row: SessionRow): boolean =>
  Option.isNone(Option.filter(row.ended, (end) => Option.match(row.started, { onNone: () => true, onSome: (start) => end >= start })))

/**
 * How a session's call stands: running until an end after its newest start, and only while the host runs it (`run`,
 * the host's record; none when it cannot say). An open call the host does not run is `held` when it never ran (a
 * latched start) and otherwise reads as the end the ledger's reconcile gives it (session-ends.ts `settledWrites`),
 * before that pass has written it: no child of a dead server is listed running.
 */
export const statusOf = (row: SessionRow, run: Option.Option<HostRun> = Option.none()): string => {
  if (isOpen(row)) return Option.match(Option.filter(run, (each) => each._tag !== "Running"), { onNone: () => "running", onSome: (stopped) => openStatus(row, stopped) })
  if (Option.contains(row.outcome, "failed")) return "error"
  return "completed"
}

/** An open call the host does not run: held when it never ran, else its last run's end. */
const openStatus = (row: SessionRow, run: HostRun): string => {
  if (Option.isNone(row.started)) return "held"
  if (run._tag === "Idle" && Option.contains(run.outcome, "failed")) return "error"
  return "completed"
}

/** The host's record of a session by its id, as a run; none when the host cannot say (no session it holds). */
export type HostRuns = (id: string) => Effect.Effect<Option.Option<HostRun>>

/** A session's step in words, for people: `<role> <unit> r<N>`. */
const descriptionOf = (row: SessionRow): Option.Option<string> =>
  Option.map(Option.all({ role: row.role, unit: row.unit }), ({ role, unit }) => [role, unit, ...Option.toArray(Option.map(row.round, (n) => `r${n}`))].join(" "))

/** The call and the return a session row is, under its parent; none for a session with no parent. */
export const eventsOf = (row: SessionRow, run: Option.Option<HostRun> = Option.none()): ReadonlyArray<Event> =>
  Option.match(row.parent, {
    onNone: () => [],
    onSome: (parent) => [
      AgentCalled.make({
        sessionID: parent,
        callID: row.id,
        agent: Option.getOrElse(row.agent, () => "subagent"),
        ...Option.match(descriptionOf(row), { onNone: () => ({}), onSome: (description) => ({ description }) }),
        ...Option.match(row.unit, { onNone: () => ({}), onSome: (unit) => ({ unit }) }),
        ...Option.match(row.run, { onNone: () => ({}), onSome: (run) => ({ run }) }),
        child: row.id,
      }),
      AgentReturned.make({ sessionID: parent, callID: row.id, child: row.id, status: statusOf(row, run) }),
    ],
  })

/** The call log on the ledger, each open row held to the host's record of its session (`runs`). */
export const layerWith = (runs: HostRuns) =>
  Layer.effect(
    CallLog,
    Effect.gen(function* () {
      const store = yield* LedgerStore
      return CallLog.of({
        events: Effect.gen(function* () {
          const since = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: READ_WITHIN_HOURS }))
          // A checkout in no project has no calls on the ledger: none, not an error (orchestrate's status says "no project" once).
          const rows = yield* store.sessions(sessionsWhere({ since })).pipe(
            Effect.catchIf((unavailable) => unavailable.noProject === true, () => Effect.succeed<ReadonlyArray<SessionRow>>([])),
            Effect.mapError((unavailable) => new CallLogUnreadable({ message: `the ledger does not answer: ${unavailable.reason}` })),
          )
          // An open call is held to the host's record; an ended one reads as the ledger says.
          const runOfRow = (row: SessionRow) => Effect.when(runs(row.id), Effect.succeed(isOpen(row))).pipe(Effect.map(Option.flatten))
          const held = yield* Effect.forEach(rows, (row) => Effect.map(runOfRow(row), (run) => eventsOf(row, run)), { concurrency: 4 })
          return held.flat()
        }).pipe(Effect.withSpan("LedgerCallLog.events")),
      })
    }),
  )

/** The call log on the ledger alone: an open row runs. */
export const layer = layerWith(() => Effect.succeedNone)
