// The steps a session started, read from the host's ledger: its children's sessions (session-reports.ts), each with
// the unit its step names. A ledger that does not answer fails the read (`LedgerUnavailable`): it is never "no steps".
// One that answers that the checkout is in no project it knows (`noProject`) has had nothing written for it: no steps.
import { Boolean as Bool, DateTime, Effect, Layer, Option, Order, Array as Arr } from "effect"
import { type Calls, NO_CALLS } from "../ledger.ts"
import { type SessionRow, sessionsWhere } from "../ledger-store.ts"
import { LedgerStore, type LedgerUnavailable, StepLog } from "../service.ts"

const msOf = (at: Option.Option<string>): Option.Option<number> => Option.map(Option.flatMap(at, DateTime.make), DateTime.toEpochMillis)

/** The description a step's child was started with, as its session row keeps it: `<role> <unit> r<N>`. */
const descriptionOf = (row: SessionRow): Option.Option<string> =>
  Option.map(Option.all({ role: row.role, unit: row.unit }), ({ role, unit }) => [role, unit, ...Option.toArray(Option.map(row.round, (n) => `r${n}`))].join(" "))

/** A session's calls as the ledger's rows of its children give them: newest called first, and each unit's newest step. */
export const callsOf = (rows: ReadonlyArray<SessionRow>): Calls => {
  const children = rows.flatMap((row) =>
    Option.toArray(
      Option.map(msOf(Option.orElse(row.started, () => row.firstStart)), (calledAt) => ({
        child: row.id,
        agent: Option.getOrElse(row.agent, () => "subagent"),
        description: descriptionOf(row),
        startedAt: Option.getOrElse(msOf(row.firstStart), () => calledAt),
        calledAt,
      })),
    ),
  )
  const units = new Map<string, number>()
  for (const child of children)
    for (const unit of Option.toArray(Option.flatMap(Arr.findFirst(rows, (row) => row.id === child.child), (row) => row.unit)))
      units.set(unit, Math.max(Option.getOrElse(Option.fromUndefinedOr(units.get(unit)), () => 0), child.calledAt))
  return { children: Arr.sort(children, Order.mapInput(Order.flip(Order.Number), (child: { readonly calledAt: number }) => child.calledAt)), units }
}

/** The rows `read` gives, none when the ledger answers that the checkout is in no project (nothing is written for it). */
const answered = <A>(read: Effect.Effect<ReadonlyArray<A>, LedgerUnavailable>): Effect.Effect<ReadonlyArray<A>, LedgerUnavailable> =>
  read.pipe(Effect.catchTag("LedgerUnavailable", (unavailable) => Bool.match(unavailable.noProject === true, { onTrue: () => Effect.succeed([]), onFalse: () => Effect.fail(unavailable) })))

export const layer = Layer.effect(
  StepLog,
  Effect.gen(function* () {
    const store = yield* LedgerStore
    const children = (sessionID: string) => answered(store.sessions(sessionsWhere({ parent: sessionID })))
    return StepLog.of({
      units: Effect.fn("LedgerStepLog.units")(function* (sessionID: string) {
        return [...new Set((yield* children(sessionID)).flatMap((row) => Option.toArray(row.unit)))]
      }),
      // The sessions that started a step: the parents of this project's children that name a unit, once each.
      sessions: answered(store.sessions(sessionsWhere({}))).pipe(
        Effect.map((rows) => Arr.dedupe(rows.flatMap((row) => Option.toArray(Option.flatMap(Option.liftPredicate(row, (each) => Option.isSome(each.unit)), (each) => each.parent))))),
      ),
      calls: Effect.fn("LedgerStepLog.calls")(function* (sessionID: string) {
        const rows = yield* children(sessionID)
        if (rows.length === 0) return NO_CALLS
        return callsOf(rows)
      }),
    })
  }),
)
