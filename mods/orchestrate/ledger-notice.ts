// The orchestrate status's ledger line: why the host's ledger is not used now, said once a session for each cause.
import { Duration, Effect, Option } from "effect"
import { unavailableLine } from "./ledger-store.ts"
import { LedgerStore, LedgerUnavailable } from "./service.ts"

/**
 * Why `ledger` is not used now, read with a probe bounded by `within`: a read that fails, else the reason its writes
 * wait (a store that reads but refuses writes); none while it answers or the probe is slow. A read's failure carries
 * what the ledger being down costs its kept writes (`costs`), as `down`'s reason does.
 */
export const whyDown = (ledger: LedgerStore["Service"], repo: string, within: Duration.Input): Effect.Effect<Option.Option<LedgerUnavailable>> =>
  Effect.suspend(() => ledger.units(repo)).pipe(
    Effect.timeoutOption(within),
    Effect.andThen(Effect.map(ledger.down, Option.map((reason) => new LedgerUnavailable({ reason })))),
    Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.map(ledger.costs, (costs) => Option.some(new LedgerUnavailable({ reason: `${unavailable.reason}${costs}`, ...Option.match(Option.fromUndefinedOr(unavailable.noProject), { onNone: () => ({}), onSome: (noProject) => ({ noProject }) }) })))),
  )

const COST_PREFIXES = ["; its journal ", "; the oldest kept writes are dropped"] as const

/** Splits a reason into its cause and the cost clauses (process/ledger-store.ts `costs`). */
const splitCostClauses = (line: string): ReadonlyArray<string> => {
  const parts: Array<string> = []
  let start = 0
  while (true) {
    let next = -1
    for (const marker of COST_PREFIXES) {
      const at = line.indexOf(marker, start)
      if (at >= 0 && (next < 0 || at < next)) next = at
    }
    if (next < 0) {
      parts.push(line.slice(start))
      return parts
    }
    parts.push(line.slice(start, next))
    start = next + 2
  }
}

/**
 * The lines a session's status tells of `down`: once a session for each cause, and each clause of what it costs the
 * kept writes once a session too, whatever cause it comes with (a cause may change while the cost lasts): the line
 * with its cause and only the clauses not yet told, when either is new; else none.
 */
export const noticeOf = (told: Set<string>, sessionID: string, down: Option.Option<LedgerUnavailable>): ReadonlyArray<string> =>
  Option.match(Option.map(down, unavailableLine), {
    onNone: () => [],
    onSome: (line) => {
      const [cause = line, ...costs] = splitCostClauses(line)
      const fresh = costs.filter((cost) => !told.has(`${sessionID} cost ${cost}`))
      const key = `${sessionID} ${cause}`
      if (told.has(key) && fresh.length === 0) return []
      told.add(key)
      for (const cost of fresh) told.add(`${sessionID} cost ${cost}`)
      return [[cause, ...fresh].join("; ")]
    },
  })

/**
 * The status line that lost work could not be read for `reason`: once a session for each reason, as the ledger's own
 * line is told (`noticeOf`); none when told already.
 */
export const lostUnreadOf = (told: Set<string>, sessionID: string, reason: string): ReadonlyArray<string> => {
  const key = `${sessionID} lost ${reason}`
  if (told.has(key)) return []
  told.add(key)
  return [`Lost work: not read, the ledger could not be read: ${reason}`]
}
