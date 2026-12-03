// The orchestrate status's ledger line: why the host's ledger is not used now, said once a session for each cause.
import { Duration, Effect, Option } from "effect"
import { unavailableLine } from "./ledger-store.ts"
import { LedgerStore, LedgerUnavailable } from "./service.ts"

/**
 * Why `ledger` is not used now, read with a probe bounded by `within`: a read that fails, else the reason its writes
 * wait (a store that reads but refuses writes); none while it answers or the probe is slow.
 */
export const whyDown = (ledger: LedgerStore["Service"], repo: string, within: Duration.Input): Effect.Effect<Option.Option<LedgerUnavailable>> =>
  Effect.suspend(() => ledger.units(repo)).pipe(
    Effect.timeoutOption(within),
    Effect.andThen(Effect.map(ledger.down, Option.map((reason) => new LedgerUnavailable({ reason })))),
    Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.succeedSome(unavailable)),
  )

/** The lines a session's status tells of `down`: its line the first time `told` has it for the session, else none. */
export const noticeOf = (told: Set<string>, sessionID: string, down: Option.Option<LedgerUnavailable>): ReadonlyArray<string> =>
  Option.match(Option.map(down, unavailableLine), {
    onNone: () => [],
    onSome: (line) => {
      const key = `${sessionID} ${line}`
      if (told.has(key)) return []
      told.add(key)
      return [line]
    },
  })
