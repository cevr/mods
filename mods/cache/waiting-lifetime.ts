// The cache lifetime a waiting implementor holds (the daily riff, 2026-12-20): a subagent implementor whose turn
// ends with background work pending (a shell, a job or a child of its own, as keep-warm counts them) asks for the
// hour on its next request at any prompt size; one with none pending keeps today's size rule (>= 80k on Anthropic)
// untouched. The choice is the session's existing metadata lifetime (cacheTTL, the subagent tool's lever), read by
// the pool and the auth plugin already.
//
// Once the hour is chosen, the session keeps it until the cache it was written for has expired: a request or a
// keep-warm ping that uses that cache runs the hold to at least its own expiry. A switch back to five minutes inside
// the hour would ask for another lifetime than the warm prefix's and rewrite the whole prompt.
import { Option, Schema } from "effect"

/** One hour, the longer lifetime a provider offers. */
export const HOUR_MS = 3_600_000

/** What a turn's end (or a reconcile) decides for a session's held hour. */
export const LifetimeChoice = Schema.TaggedUnion({
  /** Choose the hour, held until `until` (epoch ms). */
  Set: { until: Schema.Number },
  /** Keep a live hour until `until`. */
  Keep: { until: Schema.Number },
  /** Clear the hour: its cache has expired. */
  Clear: {},
  /** Nothing to change. */
  Unchanged: {},
})
export type LifetimeChoice = typeof LifetimeChoice.Type

const keep = (until: number): LifetimeChoice => LifetimeChoice.cases.Keep.make({ until })
const clear: LifetimeChoice = LifetimeChoice.cases.Clear.make({})
const unchanged: LifetimeChoice = LifetimeChoice.cases.Unchanged.make({})

/** Keep a live hour until it expires; clear it once its cache has expired. */
export const atReconcile = (input: { readonly now: number; readonly until: Option.Option<number> }): LifetimeChoice =>
  Option.match(input.until, {
    onNone: () => unchanged,
    onSome: (until) => {
      if (input.now < until) return keep(until)
      return clear
    },
  })

/**
 * A turn ended: an eligible subagent with pending work chooses the hour (a full hour from now); without pending
 * work, a held hour stands until it expires and is cleared after.
 */
export const atTurnEnd = (input: {
  readonly now: number
  readonly eligible: boolean
  readonly pending: boolean
  readonly until: Option.Option<number>
}): LifetimeChoice => {
  if (input.eligible && input.pending) return LifetimeChoice.cases.Set.make({ until: input.now + HOUR_MS })
  return atReconcile({ now: input.now, until: input.until })
}

/** A request or ping used the cache for `ttlMs` at `at`: a held hour runs to at least that cache's expiry. */
export const afterUse = (input: { readonly until: Option.Option<number>; readonly at: number; readonly ttlMs: number }): Option.Option<number> =>
  Option.map(input.until, (until) => Math.max(until, input.at + input.ttlMs))
