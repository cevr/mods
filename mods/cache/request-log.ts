// The server's request log: each model request a session sent, its prompt's
// fingerprint and what the cache made of it, judged against the session's
// request before it. A line per request goes to the ledger file
// (`~/.cache/opencode-cache-ledger/ledger.jsonl`) and the TUI reads a session's
// causes over the `dotfiles-opencode.cache` RPC, to name which segment of a
// changed prefix changed. The RPC definition is the wire contract, kept byte
// for byte.
import { Option, Schema } from "effect"
import { firstChange, type Change, type Segment } from "./fingerprint.ts"
import { NOISE_FLOOR_TOKENS } from "./miss.ts"

/** A request as the server saw it go out. */
export interface Sent {
  /** When it went out (epoch ms): the cache's lifetime runs from here. */
  readonly at: number
  readonly kind: "primary" | "compaction"
  readonly agent: string
  /** `providerID/modelID`. */
  readonly model: string
  /** The pool's login (credential id, never a token) it went out on, when the pool chose one. */
  readonly login?: string
  /** How long its cache keeps the prompt. */
  readonly ttlMs: number
  readonly segments: ReadonlyArray<Segment>
}

/** What the provider billed a request's prompt as. */
export interface Tokens {
  /** Every prompt token: uncached input, cache reads and cache writes. */
  readonly prompt: number
  readonly read: number
  readonly write: number
}

/**
 * Why a request wrote what it wrote.
 * - `first`: no earlier request of the session went out through this server,
 *   and the ledger kept none from another (`Kept`).
 * - `hit`: the cache read the previous prompt (all but the noise floor); its
 *   writes are the prompt's new end.
 * - `uncached`: neither it nor the request before reported any cache activity.
 * - `model`: it went to another model than the request before, inside its
 *   lifetime. The first primary request after a compaction (its prefix is the
 *   new summary on either model) and a request past the lifetime (the old
 *   cache had expired) are judged as on the same model.
 * - `expired`: it went out after the previous request's lifetime ran out, counted
 *   from the newest keep-warm ping that read its cache since (`Previous.warmedAt`).
 *   Sent on another login, the line still names the login it left (`from`): the
 *   cache was gone before the move, so the move is not its cause.
 * - `login`: inside the lifetime (a ping's included), the pool sent it on another login.
 * - `compaction`: inside the lifetime, it is a compaction's summary request, or
 *   the first request after a compaction.
 * - `prefix`: inside the lifetime, on one login, its prompt changed: `change`
 *   names the first segment that changed.
 * - `unchanged`: inside the lifetime, on one login, its prompt held the
 *   previous one unchanged and the cache still did not read it (the provider
 *   dropped it, or the login reached another organisation's cache).
 * - `mixed-ttl`: its wait sat inside the previous request's longest breakpoint
 *   lifetime but past a shorter one (the request carried breakpoints of
 *   different lifetimes): the cache kept the blocks of the long one and lost
 *   the rest.
 */
export const Cause = Schema.Literals(["first", "hit", "uncached", "model", "expired", "mixed-ttl", "login", "compaction", "prefix", "unchanged"])
export type Cause = typeof Cause.Type

/** Where in the prompt a cache breakpoint sits. */
export const BreakpointScope = Schema.Literals(["tools", "system", "messages"])
export type BreakpointScope = typeof BreakpointScope.Type

/** A cache breakpoint a request carried, and the ttl it went out with (from the request body's marker, not config). */
export const Breakpoint = Schema.Struct({ scope: BreakpointScope, ttlMs: Schema.Number })
export type Breakpoint = typeof Breakpoint.Type

/** The causes of a miss inside the cache's lifetime: what no wait explains. */
export const UNEXPLAINED: ReadonlySet<Cause> = new Set(["login", "prefix", "unchanged"])

export const ChangeSchema = Schema.Struct({
  segment: Schema.String,
  previous: Schema.optionalKey(Schema.String),
  offsetTokens: Schema.Number,
  head: Schema.optionalKey(Schema.String),
})

/** One line of the ledger file. Times are epoch ms; logins are credential ids, never tokens. */
export const LedgerLine = Schema.Struct({
  at: Schema.Number,
  host: Schema.String,
  sessionID: Schema.String,
  /** The assistant message the request wrote; none for a compaction's summary request. */
  messageID: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(["primary", "compaction"]),
  agent: Schema.String,
  model: Schema.String,
  login: Schema.optionalKey(Schema.String),
  ttlMs: Schema.Number,
  /** The request's cache breakpoints, each with the ttl its marker carried when it went out. */
  breakpoints: Schema.optionalKey(Schema.Array(Breakpoint)),
  /** The request before it's cache breakpoints and their ttls. */
  previousBreakpoints: Schema.optionalKey(Schema.Array(Breakpoint)),
  /** Since the previous request of the session went out. */
  gapMs: Schema.optionalKey(Schema.Number),
  prompt: Schema.Number,
  read: Schema.Number,
  write: Schema.Number,
  /** Prompt tokens the previous request cached that this one did not read. */
  missed: Schema.optionalKey(Schema.Number),
  cause: Cause,
  change: Schema.optionalKey(ChangeSchema),
  /** The login the previous request went out on, when the pool moved this one (`login`, or `expired` after a move). */
  from: Schema.optionalKey(Schema.String),
  /**
   * The previous request was read back from the ledger (`Kept`): another
   * process sent it, so OpenCode restarted between the two (or another
   * location's copy of the plugin sent it).
   */
  restored: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Whether the session's own background work (a shell, a job, a child) still ran when the turn before this request
   * ended; absent when no turn end came between them (a step inside a turn) or on lines written before it was kept.
   */
  pendingAtTurnEnd: Schema.optionalKey(Schema.Boolean),
})
export type LedgerLine = typeof LedgerLine.Type

/** The request before, with what it was billed. */
export interface Previous {
  readonly sent: Sent
  readonly tokens: Tokens
  /** The newest keep-warm ping that read the session's cache after `sent` went out: its lifetime runs from there. */
  readonly warmedAt?: number
}

const SegmentSchema = Schema.Struct({
  label: Schema.String,
  hash: Schema.String,
  chars: Schema.Number,
  head: Schema.optionalKey(Schema.String),
  ttlMs: Schema.optionalKey(Schema.Number),
})

/**
 * A session's newest judged request as the ledger keeps it between
 * processes, with whether a compaction rewrote the context since: the next
 * process judges the session's first request against it, so a restart names
 * what it changed instead of `first`.
 */
export const Kept = Schema.Struct({
  sent: Schema.Struct({
    at: Schema.Number,
    kind: Schema.Literals(["primary", "compaction"]),
    agent: Schema.String,
    model: Schema.String,
    login: Schema.optionalKey(Schema.String),
    ttlMs: Schema.Number,
    segments: Schema.Array(SegmentSchema),
  }),
  tokens: Schema.Struct({ prompt: Schema.Number, read: Schema.Number, write: Schema.Number }),
  compacted: Schema.Boolean,
  warmedAt: Schema.optionalKey(Schema.Number),
})
export type Kept = typeof Kept.Type

/** A request's cause, with the evidence the line keeps. */
export interface Judgement {
  readonly cause: Cause
  readonly gapMs?: number
  readonly missed?: number
  readonly change?: Change
  readonly from?: string
  readonly previousBreakpoints?: ReadonlyArray<Breakpoint>
}

/** The evidence every judgement against a previous request carries. */
interface JudgedBase {
  gapMs: number
  previousBreakpoints?: ReadonlyArray<Breakpoint>
}

const breakpointScope = (label: string): Option.Option<BreakpointScope> => {
  if (label.startsWith("tool ")) return Option.some("tools")
  if (label.startsWith("system[")) return Option.some("system")
  if (label.startsWith("messages[")) return Option.some("messages")
  return Option.none()
}

/** The cache breakpoints a request's segments carry, in prompt order. */
export const breakpointsOf = (sent: { readonly segments: ReadonlyArray<Segment> }): ReadonlyArray<Breakpoint> => {
  const found: Array<Breakpoint> = []
  for (const segment of sent.segments) {
    const ttlMs = Option.fromUndefinedOr(segment.ttlMs)
    if (Option.isNone(ttlMs)) continue
    const scope = breakpointScope(segment.label)
    if (Option.isNone(scope)) continue
    found.push({ scope: scope.value, ttlMs: ttlMs.value })
  }
  return found
}

/** The two lifetimes of a mixed-ttl wait: the shortest and longest ttl of the previous request's breakpoints. */
const mixedTtls = (breakpoints: ReadonlyArray<Breakpoint>): Option.Option<{ readonly shortMs: number; readonly longMs: number }> => {
  if (breakpoints.length === 0) return Option.none()
  const ttls = breakpoints.map((breakpoint) => breakpoint.ttlMs)
  const shortMs = Math.min(...ttls)
  const longMs = Math.max(...ttls)
  if (shortMs >= longMs) return Option.none()
  return Option.some({ shortMs, longMs })
}

/**
 * Judge a request against the session's request before it. `compacted` says
 * a compaction rewrote the context since then. A miss is the part of the
 * smaller of the two prompts the cache did not read, above the noise floor.
 * The prefix is compared for every miss inside the lifetime, so a login move
 * or a compaction still names the segment that changed.
 */
export const judge = (previous: Previous | undefined, sent: Sent, tokens: Tokens, compacted: boolean): Judgement => {
  if (previous === undefined) return { cause: "first" }
  const gapMs = Math.max(0, sent.at - previous.sent.at)
  // A keep-warm ping that read the cache renewed it for its lifetime: the wait that counts runs from the newest one.
  const waitedMs = sent.at - Math.max(previous.sent.at, Option.getOrElse(Option.fromUndefinedOr(previous.warmedAt), () => previous.sent.at))
  const lapsed = waitedMs > previous.sent.ttlMs
  const before = breakpointsOf(previous.sent)
  const base: JudgedBase = { gapMs }
  if (before.length > 0) base.previousBreakpoints = before
  // The login the pool moved the request from, when it moved it.
  const left = Option.filter(Option.fromUndefinedOr(previous.sent.login), (login) => Option.exists(Option.fromUndefinedOr(sent.login), (now) => now !== login))
  if (sent.model !== previous.sent.model && !(compacted && sent.kind === "primary") && !lapsed) return { cause: "model", ...base }
  if (tokens.read + tokens.write === 0 && previous.tokens.read + previous.tokens.write === 0) return { cause: "uncached", ...base }
  const missed = Math.min(previous.tokens.prompt, tokens.prompt) - tokens.read
  if (missed <= NOISE_FLOOR_TOKENS) return { cause: "hit", ...base }
  if (lapsed) return { cause: "expired", ...base, missed, ...Option.match(left, { onNone: () => ({}), onSome: (from) => ({ from }) }) }
  // Its wait sat inside the longest breakpoint lifetime but past a shorter one: the shorter one expired while the longer kept its blocks.
  const mixed = mixedTtls(before)
  if (Option.isSome(mixed) && waitedMs > mixed.value.shortMs && waitedMs <= mixed.value.longMs) {
    if (Option.isSome(left)) return { cause: "mixed-ttl", ...base, missed, from: left.value }
    return { cause: "mixed-ttl", ...base, missed }
  }
  const change = firstChange(previous.sent.segments, sent.segments)
  const evidence = { ...base, missed, ...(change === undefined ? {} : { change }) }
  if (Option.isSome(left)) return { cause: "login", ...evidence, from: left.value }
  if (compacted || sent.kind === "compaction") return { cause: "compaction", ...evidence }
  return { cause: change === undefined ? "unchanged" : "prefix", ...evidence }
}

/** The ledger line of a judged request. */
export const lineOf = (input: {
  readonly host: string
  readonly sessionID: string
  readonly messageID?: string
  readonly sent: Sent
  readonly tokens: Tokens
  readonly judgement: Judgement
  /** The previous request was read back from the ledger. */
  readonly restored?: boolean
  /** Whether work was pending at the turn's end before it; none when no turn end came between. */
  readonly turnEnd?: Option.Option<boolean>
}): LedgerLine => {
  const { sent, tokens, judgement } = input
  const current = breakpointsOf(sent)
  let line: LedgerLine = {
    at: sent.at,
    host: input.host,
    sessionID: input.sessionID,
    ...(input.messageID === undefined ? {} : { messageID: input.messageID }),
    kind: sent.kind,
    agent: sent.agent,
    model: sent.model,
    ...(sent.login === undefined ? {} : { login: sent.login }),
    ttlMs: sent.ttlMs,
    ...(judgement.gapMs === undefined ? {} : { gapMs: judgement.gapMs }),
    prompt: tokens.prompt,
    read: tokens.read,
    write: tokens.write,
    ...(judgement.missed === undefined ? {} : { missed: judgement.missed }),
    cause: judgement.cause,
    ...(judgement.change === undefined ? {} : { change: judgement.change }),
    ...(judgement.from === undefined ? {} : { from: judgement.from }),
    ...(input.restored === true ? { restored: true as const } : {}),
  }
  if (current.length > 0) line = { ...line, breakpoints: current }
  const previous = Option.fromUndefinedOr(judgement.previousBreakpoints)
  if (Option.isSome(previous) && previous.value.length > 0) line = { ...line, previousBreakpoints: previous.value }
  const pending = Option.flatten(Option.fromUndefinedOr(input.turnEnd))
  if (Option.isSome(pending)) line = { ...line, pendingAtTurnEnd: pending.value }
  return line
}

/**
 * The cache mod's own RPC: the TUI asks the server how each of a session's steps was judged (`steps`); the kernel
 * asks when a session's newest primary request went out and the lifetime its cache was written for (`clock`,
 * answering a `CacheClock` or `{}` for a session this copy saw no request of), and hears each one as it goes out
 * (event `sent`, a `SentClock`).
 */
export const CACHE_LEDGER = {
  id: "dotfiles-opencode.cache",
  methods: {
    steps: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      output: { type: "object" },
    },
    clock: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      output: { type: "object" },
    },
  },
  events: {
    sent: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, at: { type: "number" }, ttlMs: { type: "number" }, kept: { type: "boolean" } },
        required: ["sessionID", "at", "ttlMs"],
      },
    },
  },
} as const

/** When a session's newest primary request went out, and the lifetime its cache was written for. */
export const CacheClock = Schema.Struct({ at: Schema.Number, ttlMs: Schema.Number })
export type CacheClock = typeof CacheClock.Type

/**
 * The `sent` event: a session's primary request went out. `kept`: the cache mod's keep-warm decides whether this
 * cache is kept warm, so no other wake keeps it for warmth (the kernel's status stands down).
 */
export const SentClock = Schema.Struct({ sessionID: Schema.String, at: Schema.Number, ttlMs: Schema.Number, kept: Schema.optionalKey(Schema.Boolean) })
export type SentClock = typeof SentClock.Type

/** The steps method's question. */
export const StepsQuery = Schema.Struct({ sessionID: Schema.String })
export type StepsQuery = typeof StepsQuery.Type

/** One judged step: the assistant message it wrote, its cause, and the segment that changed. */
export const StepCause = Schema.Struct({
  messageID: Schema.String,
  cause: Cause,
  change: Schema.optionalKey(ChangeSchema),
})
export type StepCause = typeof StepCause.Type

/** The steps method's answer: the session's steps this server judged since it started, oldest first. */
export const SessionSteps = Schema.Struct({ steps: Schema.Array(StepCause) })
export type SessionSteps = typeof SessionSteps.Type
