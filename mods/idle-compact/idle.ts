// When an idle session compacts: shortly before its prompt cache expires,
// while compacting still reads the long prefix from cache. After it expires
// the next message writes the whole context again at the cache-write rate;
// compacted, the next message starts from a short summary instead.
//
// The cache was last refreshed at the start of the session's last model
// request (Anthropic counts the lifetime from a request's start, not its end;
// cache.ts), so the clock runs from there. It compacts at expiry minus the
// margin, and only when:
// - it is a main session, not a subagent's (unless the policy says so);
// - no execution runs: no turn, no tool, no permission or question awaited
//   (a foreground subagent is its parent's running tool call, so it counts);
// - it waits on nothing of its own: no background subagent or shell it started
//   still runs, and the pool holds no start of it. Such work wakes the session
//   when it ends, and keep-warm holds the cache warm for that wake (the cache
//   mod); compacted in the middle of the wait, the wake would write the new
//   prefix whole (the daily riff of 2026-12-15);
// - it made a request since its last compaction, which wrote that cache, and
//   that request is not the first on top of the compaction's summary: the
//   summary request is no model request of the session's, and the first one
//   after it only loads the summary, so it is no new work (a session that
//   compacted, idle or automatic or manual, waits for real work first);
// - the request was cached, on a provider whose lifetime is known, and the
//   lifetime it asked for could be read (a catalog or agent that could not be
//   read skips it as `ttl-unknown` rather than guess the provider's default);
// - the request's prompt is above the threshold;
// - the cache has not expired yet;
// - compacting costs less than the next request writing the whole prompt
//   again (price.ts), when the catalog prices the model. An unpriced model
//   compacts on the threshold alone.
//
// A session that receives input after its cache expired starts from its
// derived checkpoint (`atResume`), whether it is a root's or a subagent's.
import { Data, Match, Option, Result } from "effect"
import { marginOf, type Margins } from "./cache.ts"
import type { NoCacheReason } from "./cache-end.ts"
import { type Bill, billOf, type Price, SUMMARY_PROMPT } from "./price.ts"

/** The session's last model request, as the cache sees it. */
export interface LastRequest {
  /** When the request started, in epoch ms: the cache's last refresh. */
  readonly startedAt: number
  /** The request's prompt in tokens: input, cache reads and cache writes. */
  readonly prompt: number
  /** Whether the provider read or wrote the cache for it. */
  readonly cached: boolean
  /** The cache lifetime the request got, in ms; none when unknown. */
  readonly ttl: Option.Option<number>
  /**
   * Why the lifetime could not be resolved, when it could not: the catalog or
   * the agent the request ran under could not be read, so the lifetime the
   * request asked for is not known, and no provider default stands in for it.
   */
  readonly unresolved?: string | undefined
  /** The model's input window in tokens; none when unknown. */
  readonly window: Option.Option<number>
  /** The model's catalog prices; absent when the catalog does not price it. */
  readonly price?: Price | undefined
  /** The model the request ran on, `providerID/id`: the pool is asked where its next one would go. */
  readonly model: { readonly providerID: string; readonly id: string }
  /** The agent it ran under: its own cache lifetime keeps the session on a login. */
  readonly agent: string
}

/**
 * Who writes the session's checkpoint when it compacts, as the host decides it: the orchestrate plugin's `checkpoint`
 * option for the session's agent (mods/orchestrate/checkpoint-way.ts, asked over its rpc). `summary`: a model request
 * reads the prompt and writes a summary. `derived`: the view of the session's log, with no model request at all
 * (the host takes the compaction hook's result as the summary). `unread`: the way could not be read (no orchestrate
 * plugin answers, or its answer failed), priced as a model summary, the host's own compaction, and logged as unread.
 */
export type Checkpoint = { readonly way: "summary" } | { readonly way: "derived" } | { readonly way: "unread"; readonly why: string }

/** The checkpoint's way as a log line says it. */
export const wayOf = (checkpoint: Checkpoint): string =>
  Match.value(checkpoint).pipe(
    Match.when({ way: "unread" }, ({ why }) => `unread (${why}), priced as a model summary`),
    Match.orElse(({ way }) => way),
  )

/** Who writes the checkpoint, as `billOf` prices it: only a derived one is written with no model call. */
const writerOf = (checkpoint: Checkpoint) =>
  Match.value(checkpoint.way).pipe(
    Match.when("derived", () => "derived" as const),
    Match.orElse(() => "model" as const),
  )

/** What is known of a session when deciding. */
export interface Facts {
  /** It is a subagent's session. */
  readonly child: boolean
  /** An execution runs: a turn, a tool, or a permission or question it awaits. */
  readonly running: boolean
  /** What it waits on, described: its own background subagents and jobs still running, a start the pool holds. */
  readonly busy: ReadonlyArray<string>
  /** The last request since the last compaction, if any. */
  readonly last: Option.Option<LastRequest>
  /** It compacted, or idle compaction already started for this cache, after the last request. */
  readonly compacted: boolean
  /** The last request is the first after a compaction: it loaded the summary, and no work came since. */
  readonly onSummary: boolean
  /** The model selected for the session's next request (`Session.Info.model`); none when the host picks it. */
  readonly model: Option.Option<{ readonly providerID: string; readonly id: string }>
  /** Who writes its checkpoint when it compacts. */
  readonly checkpoint: Checkpoint
}

/** The plugin's settings. */
export interface Policy {
  /** A lifetime that overrides every provider's, in ms. */
  readonly ttl: Option.Option<number>
  /** How long before expiry to compact, in ms. */
  readonly margins: Margins
  /** The threshold: this share of the model's window, */
  readonly ratio: number
  /** or this many tokens, whichever is smaller (this alone when the window is unknown). */
  readonly cap: number
  /** Subagents' sessions compact too. */
  readonly subagents: boolean
}

/** Why a session does not compact. */
export type Reason =
  | "subagent-session"
  | "running"
  | "waiting"
  | "no-request"
  | "compacted"
  | "no-new-work"
  | "no-cache"
  | "ttl-unknown"
  | "too-small"
  | "expired"
  | "costs-more"

export type Decision = Data.TaggedEnum<{
  /** Compact at `at` (epoch ms); `at` may have passed, which means now. */
  Due: {
    readonly at: number
    readonly expiresAt: number
    readonly ttl: number
    readonly prompt: number
    readonly threshold: number
  }
  Skip: { readonly reason: Reason }
}>
export const Decision = Data.taggedEnum<Decision>()

/** The prompt size a session must exceed to compact. */
export const thresholdOf = (window: Option.Option<number>, policy: Pick<Policy, "ratio" | "cap">): number =>
  Option.match(window, {
    onNone: () => policy.cap,
    onSome: (tokens) => Math.min(Math.floor(tokens * policy.ratio), policy.cap),
  })

const skip = (reason: Reason) => Decision.Skip({ reason })

/** The lifetime the session's cache is judged by: the policy's, else the request's. */
const ttlOf = (last: LastRequest, policy: Pick<Policy, "ttl">) => Option.orElse(policy.ttl, () => last.ttl)

/**
 * What compacting the session's last prompt costs and avoids; none when the
 * lifetime is unknown or the catalog does not price the model. The write is
 * billed at the lifetime the request asked for, the policy's when it did not say.
 */
export const billFor = (last: LastRequest, policy: Pick<Policy, "ttl">, checkpoint: Checkpoint): Option.Option<Bill> =>
  Option.flatMap(Option.orElse(last.ttl, () => policy.ttl), (ttl) => billOf(last.price, last.prompt, ttl, "cached", writerOf(checkpoint)))

/**
 * Why the session does not compact, from its record alone (whose it is and whether it runs), before its context is
 * read; none when its context must say.
 */
export const ruledOut = (session: Pick<Facts, "child" | "running">, policy: Pick<Policy, "subagents">): Option.Option<Reason> => {
  if (session.child && !policy.subagents) return Option.some("subagent-session")
  if (session.running) return Option.some("running")
  return Option.none()
}

/** The pool's word that the session's next request leaves the login its cache lives on (the pool's `move` method). */
export interface Move {
  readonly from: string
  readonly to: string
  /** `from` is not held: the summary request can still go out there, on the warm cache. */
  readonly fromServes: boolean
}

/** Why a session the pool moves goes uncompacted. */
export type MoveReason = "compacted" | "no-request" | "no-new-work" | "too-small" | "costs-more"

export type MoveDecision = Data.TaggedEnum<{
  /** Compact first, the summary request on the old login (`old`, warm) or the new one (`new`, uncached); a derived checkpoint makes none. */
  Compact: { readonly on: "old" | "new"; readonly prompt: number; readonly threshold: number; readonly bill: Option.Option<Bill> }
  /** Let it move as it is. */
  Stay: { readonly reason: MoveReason; readonly bill: Option.Option<Bill> }
}>
export const MoveDecision = Data.taggedEnum<MoveDecision>()

/** How the summary request reads the prompt on each login: warm on the old one, uncached on the new one. */
const SUMMARY_READ = { old: "cached", new: "uncached" } as const

/**
 * Whether a session the pool is about to move to another login compacts first, so the moved request carries the
 * summary instead of the whole context: idle compaction's heuristic at the move. Its last request since its last
 * compaction must be above the threshold (`thresholdOf`), be new work (not the first request on a summary: a
 * session compacted for a move that moves again soon stays), and its cache must not have compacted already (one
 * attempt per cache); and compacting must cost less than the moved request writing the whole prompt again
 * (`billOf`), read from the warm cache when the old login still serves, else uncached on the new one; a derived
 * checkpoint (`facts.checkpoint`) reads nothing and costs only the next request writing its prompt. An unpriced
 * model compacts on the threshold alone. Whose session it is and whether it runs do not count: the move is the
 * session's next request, a subagent's too.
 */
export const beforeMove = (facts: Pick<Facts, "last" | "compacted" | "onSummary" | "checkpoint">, move: Move, policy: Pick<Policy, "ttl" | "ratio" | "cap">): MoveDecision => {
  const on = Match.value(move.fromServes).pipe(
    Match.when(true, () => "old" as const),
    Match.orElse(() => "new" as const),
  )
  const unpriced = Option.none<Bill>()
  if (facts.compacted) return MoveDecision.Stay({ reason: "compacted", bill: unpriced })
  if (Option.isNone(facts.last)) return MoveDecision.Stay({ reason: "no-request", bill: unpriced })
  if (facts.onSummary) return MoveDecision.Stay({ reason: "no-new-work", bill: unpriced })
  const last = facts.last.value
  const threshold = thresholdOf(last.window, policy)
  const bill = Option.flatMap(Option.orElse(last.ttl, () => policy.ttl), (ttl) =>
    billOf(last.price, last.prompt, ttl, SUMMARY_READ[on], writerOf(facts.checkpoint)),
  )
  if (last.prompt <= threshold) return MoveDecision.Stay({ reason: "too-small", bill })
  if (Option.isSome(bill) && bill.value.cost >= bill.value.avoided) return MoveDecision.Stay({ reason: "costs-more", bill })
  return MoveDecision.Compact({ on, prompt: last.prompt, threshold, bill })
}

/** The cache of the session's last request and its lifetime; the reason when it has none that ends. */
export const lifeOf = (facts: Pick<Facts, "last">, policy: Pick<Policy, "ttl">): Result.Result<{ readonly startedAt: number; readonly ttlMs: number }, NoCacheReason> =>
  Result.gen(function* () {
    const last = yield* Result.fromOption(facts.last, (): NoCacheReason => "no-request")
    if (!last.cached) return yield* Result.fail<NoCacheReason>("no-cache")
    const ttlMs = yield* Result.fromOption(ttlOf(last, policy), (): NoCacheReason => "ttl-unknown")
    return { startedAt: last.startedAt, ttlMs }
  })

/** How long ago, at `now`, a cache expired; zero or less while it lives. */
export const expiredFor = (life: { readonly startedAt: number; readonly ttlMs: number }, now: number): number => now - (life.startedAt + life.ttlMs)

/**
 * The prompt a cold resume starts from its checkpoint above, in tokens: the break-even `billOf` prices a derived
 * checkpoint at (64k written for the next request), so above it the fold writes less than the whole prompt.
 */
export const COLD_TOKENS = SUMMARY_PROMPT

/** Why a root's derived checkpoint may not replace its transcript at a cold resume: his words or his attachment are not whole, or the host's kept tail could not be known. */
export type OwnerFoldBlock = "owner-words-over-bound" | "owner-attachment-over-bound" | "kept-tail-unknown"

/** Why a session that receives input sends its transcript as it is. */
export type ResumeReason = "compacted" | "no-request" | "no-new-work" | "too-small" | "no-cache" | "ttl-unknown" | "warm" | OwnerFoldBlock

/** Why a resume starts from its derived checkpoint: its cache expired, or the model moved to another provider that holds no cache. */
export type FoldCause =
  | { readonly kind: "expired"; readonly ttl: number; readonly agoMs: number }
  | { readonly kind: "provider-switch"; readonly from: string; readonly to: string }

export type ResumeDecision = Data.TaggedEnum<{
  /** The whole prompt would be written again, so it starts from its derived checkpoint. */
  Fold: { readonly prompt: number; readonly cause: FoldCause }
  /** It sends its transcript. */
  Send: { readonly reason: ResumeReason }
}>
export const ResumeDecision = Data.taggedEnum<ResumeDecision>()

/**
 * What a session that receives input at `now` (epoch ms) builds its next request from. A root's or a subagent's
 * session whose last request is older than its cache's lifetime, or whose selected model is on another provider (the
 * cache cannot follow it to that provider, warm or not), on a prompt above `COLD_TOKENS`, folds: the request would
 * write its whole prompt again. Its checkpoint is the view of its log, which asks no model, so nothing is priced: only
 * a model's summary, which would write or read that same prompt, could cost more than it saves. Nor does one whose
 * cache or lifetime is not known fold, unless its provider switched.
 */
export const atResume = (
  facts: Pick<Facts, "last" | "compacted" | "onSummary" | "model">,
  now: number,
  policy: Pick<Policy, "ttl">,
): ResumeDecision => {
  const send = (reason: ResumeReason) => ResumeDecision.Send({ reason })
  if (facts.compacted) return send("compacted")
  if (Option.isNone(facts.last)) return send("no-request")
  if (facts.onSummary) return send("no-new-work")
  const last = facts.last.value
  if (last.prompt <= COLD_TOKENS) return send("too-small")
  const moved = Option.flatMap(facts.model, (next) => Option.liftPredicate(next.providerID, (providerID) => providerID !== last.model.providerID))
  if (Option.isSome(moved))
    return ResumeDecision.Fold({ prompt: last.prompt, cause: { kind: "provider-switch", from: last.model.providerID, to: moved.value } })
  if (!last.cached) return send("no-cache")
  return Option.match(ttlOf(last, policy), {
    onNone: () => send("ttl-unknown"),
    onSome: (ttl) => {
      const agoMs = expiredFor({ startedAt: last.startedAt, ttlMs: ttl }, now)
      if (agoMs <= 0) return send("warm")
      return ResumeDecision.Fold({ prompt: last.prompt, cause: { kind: "expired", ttl, agoMs } })
    },
  })
}

/** Whether and when the session compacts, judged at `now` (epoch ms). */
export const due = (facts: Facts, now: number, policy: Policy): Decision => {
  const out = ruledOut(facts, policy)
  if (Option.isSome(out)) return skip(out.value)
  if (facts.busy.length > 0) return skip("waiting")
  if (facts.compacted) return skip("compacted")
  if (Option.isNone(facts.last)) return skip("no-request")
  if (facts.onSummary) return skip("no-new-work")
  const last = facts.last.value
  if (!last.cached) return skip("no-cache")
  // A lifetime that could not be read is not guessed: a default could be too short and compact a live cache early.
  if (last.unresolved !== undefined && Option.isNone(policy.ttl)) return skip("ttl-unknown")
  const ttl = ttlOf(last, policy)
  if (Option.isNone(ttl)) return skip("no-cache")
  const threshold = thresholdOf(last.window, policy)
  if (last.prompt <= threshold) return skip("too-small")
  const expiresAt = last.startedAt + ttl.value
  if (now >= expiresAt) return skip("expired")
  const bill = billFor(last, policy, facts.checkpoint)
  if (Option.isSome(bill) && bill.value.cost >= bill.value.avoided) return skip("costs-more")
  const at = Math.max(last.startedAt, expiresAt - marginOf(ttl.value, policy.margins))
  return Decision.Due({ at, expiresAt, ttl: ttl.value, prompt: last.prompt, threshold })
}
