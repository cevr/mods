// The heavy agents working on this host, read from the host's ledger: the implementor and verifier sessions any root
// on the host started (session-reports.ts), so two roots each count the other's. A child counts while its session
// still works, as the host answers. A start older than `MAX_AGE_HOURS` is not read, so a session the host can no
// longer answer for is not counted for ever. A ledger that does not answer is `HostUnread`: the footer then takes the
// host's cores alone.
import { Array as Arr, DateTime, Effect, Option } from "effect"
import { HEAVY_ROLES } from "../heavy.ts"
import { sessionsWhere } from "../ledger-store.ts"
import { HostUnread, LedgerStore } from "../service.ts"

/** How far back a start is read: no implementor or verifier round runs this long. */
export const MAX_AGE_HOURS = 12

/** The heavy children started at or after `since` (ISO 8601), as the ledger holds them, oldest first. */
export const heavyChildren = (since: string): Effect.Effect<ReadonlyArray<string>, HostUnread, LedgerStore> =>
  Effect.flatMap(LedgerStore, (store) => store.sessions(sessionsWhere({ agents: HEAVY_ROLES, since }))).pipe(
    Effect.map((rows) => rows.map((row) => row.id)),
    Effect.mapError((unavailable) => new HostUnread({ reason: `the ledger does not answer: ${unavailable.reason}` })),
  )

/**
 * How many heavy agents `children` gives work now: those started in the last `MAX_AGE_HOURS` whose session `alive`
 * says still works, `except` not counted.
 */
export const working =
  <R>(children: (since: string) => Effect.Effect<ReadonlyArray<string>, HostUnread, R>, alive: (sessionID: string) => Effect.Effect<boolean>) =>
  (except: Option.Option<string>): Effect.Effect<number, HostUnread, R> =>
    Effect.gen(function* () {
      const since = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: MAX_AGE_HOURS }))
      const counted = Arr.filter(yield* children(since), (child) => !Option.contains(except, child))
      const live = yield* Effect.forEach(counted, alive, { concurrency: 8 })
      return Arr.filter(live, Boolean).length
    })
