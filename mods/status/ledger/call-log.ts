// Orchestrate's subagent calls as the host's ledger holds them (@dotfiles/opencode-orchestrate session-reports.ts):
// each subagent session a root started, as the call and the return the status model folds (agent-calls.ts). A
// session is its own call: started, and returned `running` until its newest start has an end after it, then
// `completed` (or `error` when it failed). A ledger that does not answer is `CallLogUnreadable`, with its reason. The
// rows are the checkout's project's only (the ledger shows each session its own project); a checkout in none has none.
import { DateTime, Effect, Layer, Option } from "effect"
import { type SessionRow, sessionsWhere } from "@dotfiles/opencode-orchestrate/ledger-store"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { AgentCalled, AgentReturned, type Event } from "../agent-calls.ts"
import { CallLog, CallLogUnreadable } from "../service.ts"

/** How far back the calls are read: a call older than three days is no live one, and owns no run now. */
export const READ_WITHIN_HOURS = 72

/** How a session's call stands: running until an end after its newest start. */
export const statusOf = (row: SessionRow): string => {
  const ended = Option.filter(row.ended, (end) => Option.match(row.started, { onNone: () => true, onSome: (start) => end >= start }))
  if (Option.isNone(ended)) return "running"
  if (Option.contains(row.outcome, "failed")) return "error"
  return "completed"
}

/** A session's step, as its description said it: `<role> <unit> r<N>`. */
const descriptionOf = (row: SessionRow): Option.Option<string> =>
  Option.map(Option.all({ role: row.role, unit: row.unit }), ({ role, unit }) => [role, unit, ...Option.toArray(Option.map(row.round, (n) => `r${n}`))].join(" "))

/** The call and the return a session row is, under its parent; none for a session with no parent. */
export const eventsOf = (row: SessionRow): ReadonlyArray<Event> =>
  Option.match(row.parent, {
    onNone: () => [],
    onSome: (parent) => [
      AgentCalled.make({
        sessionID: parent,
        callID: row.id,
        agent: Option.getOrElse(row.agent, () => "subagent"),
        ...Option.match(descriptionOf(row), { onNone: () => ({}), onSome: (description) => ({ description }) }),
        child: row.id,
      }),
      AgentReturned.make({ sessionID: parent, callID: row.id, child: row.id, status: statusOf(row) }),
    ],
  })

export const layer = Layer.effect(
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
        return rows.flatMap(eventsOf)
      }).pipe(Effect.withSpan("LedgerCallLog.events")),
    })
  }),
)
