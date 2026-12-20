// The contracts the cache mod's server half needs from outside: the ledger
// file its lines go to, and each session's newest judged request kept beside
// it. `laws.ts` states what every implementation of the log owes.
import { Context, type Effect, type Option, Schema } from "effect"
import type { Prices, Verification, WaitingOn } from "./keep-warm.ts"
import type { Kept, LedgerLine } from "./request-log.ts"

/** The ledger could not be written or read. */
export class LedgerUnavailable extends Schema.TaggedError<LedgerUnavailable>()("LedgerUnavailable", {
  message: Schema.String,
}) {}

/** The ledger of judged requests: appended to as each request settles, read by the report. */
export class RequestLog extends Context.Service<
  RequestLog,
  {
    /** Add a line after every line before it. */
    readonly append: (line: LedgerLine) => Effect.Effect<void, LedgerUnavailable>
    /** Every line that decodes, oldest first; a line that does not is skipped. */
    readonly read: Effect.Effect<ReadonlyArray<LedgerLine>, LedgerUnavailable>
    /** Keep the session's newest judged request, in place of the one kept before. */
    readonly keep: (sessionID: string, kept: Kept) => Effect.Effect<void, LedgerUnavailable>
    /** The session's newest judged request as any process kept it; none when none was, or it does not decode. */
    readonly last: (sessionID: string) => Effect.Effect<Option.Option<Kept>, LedgerUnavailable>
  }
>()("dotfiles-opencode/cache/RequestLog") {}

// ── Keep-warm ──

/** The orchestrate plugin's unit-wait query: the session keep-warm asks about. */
export const UnitWaitQuery = Schema.Struct({ sessionID: Schema.String })
export type UnitWaitQuery = typeof UnitWaitQuery.Type

export const UnitWait = Schema.Struct({
  verifying: Schema.Boolean,
  round: Schema.Number,
})
export type UnitWait = typeof UnitWait.Type

/**
 * The orchestrate plugin's RPC: whether a session is an implementor handed back whose unit is in verify awaiting a
 * verdict, and the hand-back's round (so the six-ping cap is counted per hand-back). Unknown or unreadable is
 * `{ verifying: false, round: 0 }`.
 */
export const UNIT_WAIT = {
  id: "dotfiles-opencode.orchestrate.unit",
  methods: { unit: { input: Schema.toStandardSchemaV1(UnitWaitQuery), output: Schema.toStandardSchemaV1(UnitWait) } },
  events: {},
} as const

/**
 * A session's cache as keep-warm keeps it: its newest request (a real one or a
 * ping) and what it cached. Durable, so a schedule a stop interrupts is armed
 * again at the start; the next window is written before a ping leaves.
 */
export const WarmSchedule = Schema.Struct({
  sessionID: Schema.String,
  /** The plugin copy's location whose hooks saw the request: only that copy keeps it warm (every copy hears every session's events). */
  location: Schema.String,
  /** When the newest request that read or wrote the cache went out. */
  at: Schema.Number,
  ttlMs: Schema.Number,
  /** `providerID/modelID` of the newest real request. */
  model: Schema.String,
  /** The agent it ran as: its own lifetime is part of where the pool keeps the cache. */
  agent: Schema.OptionFromOptionalKey(Schema.String),
  /** The pool's login the cache was written on, when the pool named one. */
  login: Schema.OptionFromOptionalKey(Schema.String),
  /** The prefix the cache holds: the newest step's cache reads and writes; 0 before the first step ends. */
  cachedTokens: Schema.Number,
  /** Pings sent since the newest real request. */
  pings: Schema.Number,
  /** The hand-back round the schedule is pinging for, and the pings sent for it (the six-ping cap). */
  verifyRound: Schema.optionalKey(Schema.Number),
  verifyPings: Schema.optionalKey(Schema.Number),
})
export type WarmSchedule = typeof WarmSchedule.Type

/** Where the schedules are kept: the plugin's storage in OpenCode, memory in tests. */
export class WarmSchedules extends Context.Service<
  WarmSchedules,
  {
    readonly get: (sessionID: string) => Effect.Effect<Option.Option<WarmSchedule>>
    readonly put: (schedule: WarmSchedule) => Effect.Effect<void>
    readonly remove: (sessionID: string) => Effect.Effect<void>
    readonly list: Effect.Effect<ReadonlyArray<WarmSchedule>>
  }
>()("dotfiles-opencode/cache/WarmSchedules") {}

/** What keep-warm reads of the host and the pool at a decision, and the ping it sends. */
export class WarmHost extends Context.Service<
  WarmHost,
  {
    /** What the session waits on now: its own turn, running subagents, or nothing. */
    readonly waiting: (sessionID: string) => Effect.Effect<WaitingOn>
    /** The parent of a session, when it is a subagent. */
    readonly parentOf: (sessionID: string) => Effect.Effect<Option.Option<string>>
    /** The model's prices for a cache of `ttlMs` and a prompt of `tokens`; none when the catalog does not price it. */
    readonly prices: (model: string, ttlMs: number, tokens: number) => Effect.Effect<Option.Option<Prices>>
    /** Whether the session's next request would leave the login its cache is on (the pool's `move`); false without a pool. */
    readonly moved: (schedule: WarmSchedule) => Effect.Effect<boolean>
    /** The implementor hand-back whose unit awaits verification, when there is one; none when not, unknown or unreadable. */
    readonly verifying?: (sessionID: string) => Effect.Effect<Option.Option<Verification>>
    /** Whether the pool's existing admission rules hold the session's next send: a held ping is dropped, not queued. */
    readonly held?: (sessionID: string) => Effect.Effect<boolean>
    /** One minimal request that reads the session's cached prefix and writes no history: its usage, none when it failed. */
    readonly ping: (sessionID: string) => Effect.Effect<Option.Option<PingUsage>>
    /** The ping's cost, told to the pool as a keep-warm request of the session (never a turn). */
    readonly spent: (sessionID: string, usage: PingUsage, login: Option.Option<string>) => Effect.Effect<void>
    /** A primary request or a keep-warm ping used the session's cache for `ttlMs` at `at`: a held hour runs to its expiry. */
    readonly cacheUsed?: (sessionID: string, at: number, ttlMs: number) => Effect.Effect<void>
  }
>()("dotfiles-opencode/cache/WarmHost") {}

/** What a ping read and wrote, and its cost (USD). */
export interface PingUsage {
  readonly read: number
  readonly write: number
  readonly cost: number
}
