// A child session's run on the host's ledger, as the host runs it: `started` is when it first runs (a held, latched
// start has none until it does: the ledger's `started` is a run's, and the dock reads a row with one and no end as
// running), and every end that bypasses its hand-back ends its row with an outcome.
//
// The ends, and where each is written:
// - a hand-back: `handedBack` (session-reports.ts), succeeded with its verdict.
// - its call answering: the call log's `done` line (session-reports.ts `writesOf`), succeeded or failed.
// - a run ending (`session.execution.*`, `executionWrites`): succeeded, failed, stopped (interrupted by the user:
//   a handle's stop, an Escape), timed out (interrupted for inactivity). An interrupt for the server's shutdown, or
//   one a new message supersedes, is no end: the server may run it again.
// - the session removed (`session.deleted`, `removedWrites`): removed, unless it had ended.
// - anything else the server no longer runs (a restart that did not resume it, a SIGKILL that published nothing):
//   `settledWrites`, from the host's own record of the session, a minute after the plugin starts and every minute
//   after: its last run's outcome (interrupted when it says none), or removed when the host no longer has it.
import { DateTime, Match, Option, Schema } from "effect"
import { type LedgerWrite, type SessionRow, sessionEnd, sessionReport } from "./ledger-store.ts"
import type { Where } from "./session-reports.ts"

/** How a run of a session began or ended, as the host says it (`session.execution.*`). */
export const Execution = Schema.TaggedUnion({
  Started: {},
  Succeeded: {},
  Failed: {},
  Interrupted: { reason: Schema.Literals(["user", "shutdown", "superseded", "inactivity"]) },
})
export type Execution = typeof Execution.Type

/** The host's record of a child session now: gone, running, or idle after its last run. */
export const HostRun = Schema.TaggedUnion({
  Gone: {},
  Running: {},
  Idle: { outcome: Schema.Option(Schema.String), at: Schema.Option(Schema.Number) },
})
export type HostRun = typeof HostRun.Type

/** An interrupt that ends a session, and its outcome: the user's (a handle's stop, an Escape) and inactivity's. */
const INTERRUPTS: Partial<Record<Extract<Execution, { readonly _tag: "Interrupted" }>["reason"], string>> = { user: "stopped", inactivity: "timed out" }

const iso = (at: number): string => DateTime.formatIso(DateTime.makeUnsafe(at))

/** The outcome a run's end gives its session; none for a start, or an interrupt the server may run again. */
export const outcomeOf = Match.type<Execution>().pipe(
  Match.tagsExhaustive({
    Started: () => Option.none<string>(),
    Succeeded: () => Option.some("succeeded"),
    Failed: () => Option.some("failed"),
    Interrupted: ({ reason }) => Option.fromUndefinedOr(INTERRUPTS[reason]),
  }),
)

/** A child's run as its row's writes: its start, or its end with an outcome. */
export const executionWrites = (where: Where, child: string, parent: string, at: number, execution: Execution): ReadonlyArray<LedgerWrite> => {
  if (execution._tag === "Started") return [sessionReport(child, at, "run", { repo: where.repo, host: where.host, parent, started: iso(at) })]
  return Option.toArray(Option.map(outcomeOf(execution), (outcome) => sessionReport(child, at, `end-${outcome}`, { ended: iso(at), outcome })))
}

/** A removed session's end, when its row has none. */
export const removedWrites = (rows: ReadonlyArray<SessionRow>, at: number): ReadonlyArray<LedgerWrite> =>
  rows.flatMap((row) => Option.toArray(Option.map(Option.filter(Option.some(row), (open) => Option.isNone(open.ended)), (open) => sessionReport(open.id, at, "removed", { ended: iso(at), outcome: "removed" }))))

/**
 * A host session's record as a run: running while its newest run began after the last one ended, in this server
 * process (`since`, its start). A run begun before the process, with no end, runs in no process: the server that ran
 * it died with no teardown (a SIGKILL, a crash) and published no end, and the host's own record keeps its `busy` with
 * no `idle` for good. A run the restart recovers starts again (a new `session.execution.started`, a new `busy`).
 */
export const hostRunOf = (time: { readonly busy: Option.Option<number>; readonly idle: Option.Option<number> }, outcome: Option.Option<string>, since: number): HostRun => {
  const running = Option.exists(time.busy, (busy) => busy >= since && Option.match(time.idle, { onNone: () => true, onSome: (idle) => busy > idle }))
  if (running) return HostRun.cases.Running.make({})
  return HostRun.cases.Idle.make({ outcome, at: time.idle })
}

/** A host session (`ctx.session.get`) as a run in the server process begun at `since` (`hostRunOf`). */
export const hostRunOfSession = (
  session: { readonly time: { readonly busy?: DateTime.DateTime; readonly idle?: DateTime.DateTime }; readonly outcome?: string },
  since: number,
): HostRun =>
  hostRunOf(
    { busy: Option.map(Option.fromUndefinedOr(session.time.busy), DateTime.toEpochMillis), idle: Option.map(Option.fromUndefinedOr(session.time.idle), DateTime.toEpochMillis) },
    Option.fromUndefinedOr(session.outcome),
    since,
  )

/** When this server process began, to the millisecond: the `since` of its runs (`hostRunOf`). */
export const processStart = (): number => Math.floor(performance.timeOrigin)

/**
 * The ends of open rows (started, no end) the server no longer runs: `runOf` gives the host's record of each, none for
 * a row the host cannot answer for (another server's, on a shared store), which is left as it is.
 */
export const settledWrites = (rows: ReadonlyArray<SessionRow>, runOf: (row: SessionRow) => Option.Option<HostRun>, now: number): ReadonlyArray<LedgerWrite> =>
  rows.flatMap((row) =>
    Option.toArray(
      Option.flatMap(
        Option.filter(Option.some(row), (open) => Option.isSome(open.started) && Option.isNone(open.ended)),
        (open) =>
          Option.flatMap(runOf(open), (run): Option.Option<LedgerWrite> => {
            if (run._tag === "Running") return Option.none()
            if (run._tag === "Gone") return Option.some(sessionEnd(open.id, now, "removed", { ended: iso(now), outcome: "removed" }))
            const at = Option.getOrElse(run.at, () => now)
            const outcome = Option.getOrElse(run.outcome, () => "interrupted")
            return Option.some(sessionEnd(open.id, Math.max(at, now), `settled-${outcome}`, { ended: iso(at), outcome }))
          }),
      ),
    ),
  )
