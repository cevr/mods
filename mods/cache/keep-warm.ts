// When to keep a session's prompt cache warm: the one decision every keep-warm
// asks. A session that waits on work that will resume it (a running subagent,
// a kept call) holds a cache it will read again; a ping (one minimal request
// that reads the cached prefix and writes nothing of note) renews it before it
// lapses. A ping is worth sending only while the pings until the resume cost
// less than writing the prefix again once.
//
// - Never while a turn runs: the turn's own requests renew the cache.
// - Never before the lifetime less its margin since the newest request (ping or
//   real); the margin grows with the lifetime (`marginOf`).
// - Never when nothing pending will resume the session: an idle root with no
//   running work lets its cache lapse.
// - Never when the pings until the expected resume cost more than one
//   rewrite. With no expected resume (a subagent runs as long as it runs), the
//   pings of this wait so far and the next together stay within one rewrite:
//   a ski-rental rule, never worse than twice the best choice in hindsight.
// - At most one ping a lifetime window: the ping is due at the window's end
//   less the margin, and a ping starts a new window.
import { Option, Schema } from "effect"

const MINUTE = 60_000

/** The time a ping may take to leave (the pool's pace, the host's queue): most of the short tier's margin. */
export const DISPATCH_SLACK_MS = 35_000

/**
 * How long before the cache lapses a ping is due: a twelfth of the lifetime
 * (the owner's 55 of 60 minutes) and the dispatch slack (which makes the 5
 * minute tier's 4 of 5), never more than half the lifetime.
 */
export const marginOf = (lifetimeMs: number): number => Math.min(lifetimeMs / 12 + DISPATCH_SLACK_MS, lifetimeMs / 2)

/** When a window that began at `lastRequestAt` has its ping due. */
export const dueAt = (lastRequestAt: number, lifetimeMs: number): number => lastRequestAt + lifetimeMs - marginOf(lifetimeMs)

/** USD per million tokens, the write rate being the lifetime's own (Anthropic's hour writes at 2x input, price.ts `writeRate`). */
export interface Prices {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}

/** The prompt a ping adds after the cached prefix, and the output it allows, in tokens: what a ping costs beyond the read. */
export const PING_PROMPT_TOKENS = 40
export const PING_OUTPUT_TOKENS = 16

/** What one ping costs: the cached prefix read, its own short prompt written, its few output tokens. */
export const pingCostUsd = (cachedTokens: number, prices: Prices): number =>
  (cachedTokens * prices.cacheRead + PING_PROMPT_TOKENS * prices.cacheWrite + PING_OUTPUT_TOKENS * prices.output) / 1_000_000

/** What letting the cache lapse costs at the resume: the prefix written again instead of read. */
export const rewriteCostUsd = (cachedTokens: number, prices: Prices): number =>
  (cachedTokens * Math.max(0, prices.cacheWrite - prices.cacheRead)) / 1_000_000

/** What the session waits on. */
export const WaitingOn = Schema.TaggedUnion({
  /** A turn of the session runs: its own requests keep the cache. */
  Turn: {},
  /** Nothing pending will resume it. */
  Nothing: {},
  /** Work that will resume it runs (a subagent, a kept call): `count` of them. */
  Work: { count: Schema.Number },
  /** An implementor handed back and its unit is in verify awaiting a verdict (`round`): bounded per hand-back. */
  Verify: { round: Schema.Number },
})
export type WaitingOn = typeof WaitingOn.Type

/** One implementor hand-back a session waits to resume: its round. */
export interface Verification {
  readonly round: number
}

/**
 * How many pings one implementor hand-back may keep its cache warm through verification: on a five-minute cache six
 * pings cover about 30 minutes (due every 4 minutes). Six pings cost at most about 0.6 of one cache write; a round-2
 * rewrite costs about 2.
 */
export const VERIFICATION_PINGS = 6

export interface Window {
  readonly now: number
  /** When the newest request that read or wrote the cache went out, a ping's too. */
  readonly lastRequestAt: number
  readonly lifetimeMs: number
  /** The prefix the cache holds: the newest request's cache reads and writes. */
  readonly cachedTokens: number
  readonly prices: Prices
  readonly waitingOn: WaitingOn
  /** Pings sent since the session's newest real request: what this wait spent already. */
  readonly pings: number
  /** Pings sent for this hand-back's verification wait (when `waitingOn` is Verify). */
  readonly verifyPings?: number
  /** When the session is expected to resume, when anything says so. */
  readonly expectedResumeAt: Option.Option<number>
}

/** Why a cache is let lapse. */
export const LapseReason = Schema.Literals(["cold", "nothing-pending", "nothing-cached", "costlier", "verify-cap"])
export type LapseReason = typeof LapseReason.Type

export const Decision = Schema.TaggedUnion({
  /** Nothing to do now: a turn renews the cache, or the resume comes before it lapses. */
  None: {},
  /** Ping at `at` (now or later); decide again then. */
  PingAt: { at: Schema.Number },
  /** Let the cache lapse, and why. */
  LetLapse: { reason: LapseReason },
})
export type Decision = typeof Decision.Type

const NONE: Decision = Decision.cases.None.make({})
const lapse = (reason: LapseReason): Decision => Decision.cases.LetLapse.make({ reason })

/** How many pings keep the cache from `lastRequestAt` until `resumeAt`: one each window that would lapse before it. */
export const pingsUntil = (lastRequestAt: number, lifetimeMs: number, resumeAt: number): number => {
  const step = lifetimeMs - marginOf(lifetimeMs)
  let count = 0
  for (let start = lastRequestAt; start + lifetimeMs < resumeAt; start += step) count++
  return count
}

/** Ping at `at` unless the pings it takes cost more than one rewrite. */
const pingUnless = (costlier: boolean, at: number): Decision => {
  if (costlier) return lapse("costlier")
  return Decision.cases.PingAt.make({ at })
}

export const keepWarm = (window: Window): Decision => {
  const { now, lastRequestAt, lifetimeMs, cachedTokens, prices, waitingOn } = window
  if (waitingOn._tag === "Turn") return NONE
  if (!(lifetimeMs > 0) || now >= lastRequestAt + lifetimeMs) return lapse("cold")
  if (waitingOn._tag === "Nothing" || (waitingOn._tag === "Work" && waitingOn.count <= 0)) return lapse("nothing-pending")
  if (waitingOn._tag === "Verify" && (window.verifyPings ?? 0) + 1 > VERIFICATION_PINGS) return lapse("verify-cap")
  if (!(cachedTokens > 0)) return lapse("nothing-cached")
  const ping = pingCostUsd(cachedTokens, prices)
  const rewrite = rewriteCostUsd(cachedTokens, prices)
  const at = dueAt(lastRequestAt, lifetimeMs)
  return Option.match(window.expectedResumeAt, {
    // With no known resume, this wait's pings so far and the next stay within one rewrite.
    onNone: () => pingUnless((window.pings + 1) * ping > rewrite, at),
    onSome: (resumeAt) => {
      if (resumeAt <= lastRequestAt + lifetimeMs) return NONE
      return pingUnless(pingsUntil(lastRequestAt, lifetimeMs, resumeAt) * ping > rewrite, at)
    },
  })
}

/** Minutes, for reading numbers in tests and the measure. */
export const minutes = (ms: number): number => ms / MINUTE
