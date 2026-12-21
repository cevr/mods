// The cache lifetime an implementor or verifier subagent holds (daily riff 2026-12-21, round 3): the hour from its
// first request, at any prompt size, where its provider offers it, and never another. A lifetime switch on a live
// cache writes the whole prompt again (13 of 13 ledger rows), so a grant at a turn's end or at a step, or the pool's
// 80k size rule, cost a full rewrite whenever they fired on a live session; the hour from the first request has no
// switch. The choice is the session's metadata lifetime (`cacheTTL`, the subagent tool's lever), which the pool and
// the auth plugin read at each request; an explicit one (the lever's) always wins. Roots and other agents keep
// today's rules (their role's lifetime, the size rule).

/** The subagents that hold the hour from their first request. */
export const HOUR_AGENTS: ReadonlyArray<string> = ["implementor", "verifier"]

/** The lifetime such a subagent holds. */
export const HOUR = "1h"

/** What the rule reads of a session. */
export interface LifetimeFacts {
  /** It has a parent: a subagent. */
  readonly subagent: boolean
  readonly agent: string
  /** The lifetimes its provider offers (mods/pool/lifetimes.ts `OFFERED`). */
  readonly offered: ReadonlyArray<string>
  /** It chose a lifetime already (the lever's, or this rule's before). */
  readonly chosen: boolean
}

/** Whether to write the hour into the session's metadata before its next request. */
export const asksForTheHour = (facts: LifetimeFacts): boolean =>
  facts.subagent && !facts.chosen && HOUR_AGENTS.includes(facts.agent) && facts.offered.includes(HOUR)
