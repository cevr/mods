// The pool model's handlers: each gathers what one moment of a request needs
// from the outside systems (the provider's logins, its quota, the ledger), has
// the AccountPool aggregate decide it, and writes what changed to the ledger.
// The Fleet aggregate (fleet.ts) keeps this host's starts and its peers'
// reports, which the pace counts, in the FleetStore every instance of the
// plugin on the host shares.
// The aggregate is the one decision entry point, so the stories run exactly
// what these do. The plugin calls these and nothing else.
import { Array as Arr, Cause, Clock, Context, Data, DateTime, Deferred, Effect, Exit, Layer, Match, Option, Order, Predicate, Ref, Result, Schema, Scope, Semaphore, Stream, SynchronizedRef } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { AGREEMENT_UNAVAILABLE } from "@dotfiles/decider/hold-reason"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import {
  AccountPool,
  AccountsHeld,
  everyHeld,
  ClearHold,
  FailUsageRead,
  type HoldLifted,
  ModelUnavailable,
  RefuseRegion,
  type RegionRefused,
  type RegionLifted,
  regionOf,
  type RegionMark,
  LiftRegion,
  LiftHold,
  type NotLifted,
  ListLogins,
  PlaceRequest,
  PruneLedger,
  RecordStep,
  RefuseRequest,
  ReleaseRun,
  ReserveRecovery,
  restored,
  TakeReading,
  type AccountPoolState,
  type Command,
  type Event as PoolEvent,
  PoolId,
  type RequestPlaced,
} from "./account-pool.ts"
import { type Grown, promptSize } from "./lifetimes.ts"
import { answeredOn, cachedOn, held, held as accountHeld, heldFor, liveHold, lastPlacedAt, PIN_IDLE_MS, placedOn, rank, sessionAccount, status, withPendingLaunches, type RequestKind, type Rules } from "./accounts.ts"
import * as Burn from "./burn.ts"
import * as FleetModel from "./fleet.ts"
import * as FleetPlans from "./fleet-plans.ts"
import * as LaunchCost from "./launch-cost.ts"
import { dispatchPace, FORCED_WEEK, type HoldReason, LACKS_LOGIN, needsSignIn, needsUsageRefresh, nextRetryAt, noFreshEvidence, poolPace, regionPace, RequestHeld, requiredScopes, staleTracked, storeHeld, UNPOOLED, UNREAD_RETRY_MS, type DispatchPolicy, type Pace, type Standings } from "./pace.ts"
import { activeHeldReason, type Hold, holdRecheckAt, type RecoveryAttempt, shownKind, UNREADABLE_HOLD_MS } from "./hold.ts"
import { limitsLine, weeklyRatios, type Tally, type Tokens } from "./limits.ts"
import { type AccountStanding, type AccountStatus, worthLine } from "./status.ts"
import * as LaunchQueue from "./launch-queue.ts"
import * as Available from "./available.ts"
import { lineOf, type PacePlan } from "./weekly-pace.ts"
import { asReading, causeOnlyMark, ClaimAnswer, MODEL_REFUSAL_MS, MONTH_WINDOW, QuotaWindow, Refusal, regionWords, renewLine, type SignInProvider, USAGE_TIMEOUT_MS, UsageUnread, type QuotaReading, retryAfterMs, type UsageRead } from "./quota.ts"
import * as Lease from "./lease.ts"
import type { LeaseAnswer, LeaseMessage } from "./lease.ts"
import * as ResetsModel from "./resets.ts"
import { DEFAULTS, PROVIDERS } from "./provider/catalog.ts"
import { AccountId, familyOf, type ProviderId, reported, type ResetKey, type Said, saidOf, saidOfUnread, USAGE_RETAIN_MS, type WindowKey } from "./provider/domain.ts"
import { Providers, SignInStatus, signInTeller, SpendStore, Worth } from "./provider/service.ts"
import { FleetStore, Ledger, Limits, Logins, Owner, Peers, PeerUnreachable, PushStore, Quota, ResetsStore, Workload, LoginsUnavailable } from "./service.ts"
import * as PushModel from "./push.ts"
import { logAccount, scrubLogText, type LogAccountEntry } from "./log-account.ts"
import { used as usedOf } from "./usage-text.ts"
import type { PushAnswer, PushRequest } from "./push.ts"

/** A failure's type, as OpenCode names it, and the hold it stands for. */
const REFUSED_KIND = new Map([
  ["Authentication", "unauthorized" as const],
  ["RateLimit", "rate-limit" as const],
  ["QuotaExceeded", "rate-limit" as const],
])

/** A refused answer of a request, as the pool takes it: classified by its provider, its wire facts only in words. */
export interface RespondedInput {
  readonly providerID: string
  readonly sessionID: string
  readonly kind: RequestKind
  /** What the provider's refusal is (its host side's `refusal`). */
  readonly refusal: Refusal
  /** The answer in a few words for the log (`403 (permission_error)`): never its body. */
  readonly answered: string
  readonly credentialID?: string
  /** The request's model: a refusal of it alone holds it alone on the login. */
  readonly model?: string
  /** The response's `retry-after` header, as it came. */
  readonly retryAfter?: string
  /** The NAMES of the response's rate-limit headers (`rateLimitHeaderNames`), never their values: the hold's log line. */
  readonly rateLimitHeaders?: ReadonlyArray<string>
}
import type {
  Alerts,
  FleetStatus,
  PlanRecords,
  Report,
  SharedReading,
  LoginsQuery,
  LostLogin,
  PoolsStatus,
  RefreshOutage,
  ResetsStatus,
  SessionAnswer,
  SessionLogins,
  SessionQuery,
  StepLogin,
  LaunchRequest,
} from "./status.ts"
import { OUTAGE_AFTER_MS, outage } from "./alerts.ts"

/** A claim sent: the provider's answer, the windows read before it, and how the fleet agreed to it. */
const SentClaim = Schema.TaggedStruct("sent", { answer: ClaimAnswer, before: Schema.Array(QuotaWindow), lease: Schema.optionalKey(Schema.String) })
/** A claim not sent, and why (`UnsentWhy`): nothing reached the provider. */
const UnsentClaim = Schema.TaggedStruct("unsent", { why: ResetsModel.UnsentWhy, message: Schema.String, unread: Schema.optionalKey(UsageUnread) })
/** What became of a claim (`sendClaim`). */
type Sent = typeof SentClaim.Type | typeof UnsentClaim.Type

/** The pool's settings, from the plugin's options: its rules (the cache life) and the providers it pools. */
export interface Config extends Rules {
  /** Each pooled provider, by id, to the pool (its integration) whose logins it uses. */
  readonly providers: Readonly<Record<string, PoolId>>
  /** How long every refresh from an outside store must fail before it is an outage; default `OUTAGE_AFTER_MS`. */
  readonly refreshOutageMs?: number
  /**
   * Providers whose pace a pool measures without placing their requests: the
   * provider's own login chooses the account (its client's own login), and the
   * pool only reads its quota. A provider in `providers` is placed as well.
   */
  readonly paced?: Readonly<Record<string, PoolId>>
  /**
   * Providers in `paced` whose requests the pool itself places and signs
   * (provider id to pool id): their requests use the pool's placement, refusal,
   * retry and spend attribution while their quota stays meter-driven.
   */
  readonly placedPaced?: Readonly<Record<string, PoolId>>
  /** Whose sign-in a paced-only pool's logins are, as its renew line names it (the provider of its meter); default the pool's id. */
  readonly signInOf?: (pool: PoolId) => SignInProvider
  /** This host in the fleet, and what an admitted agent costs the pace until it settles; default `DEFAULT_FLEET`. */
  readonly fleet?: FleetConfig
  /**
   * The pools whose rate-limit resets the pool works, by pool, and the
   * policy's key whose resets they are (resets.ts). A pool not named has its
   * resets left alone.
   */
  readonly resets?: Readonly<Record<string, ResetKey>>
  /** Whether resets are claimed with no one asked (resets.ts `Review.auto`); default true. False: only on the owner's yes. */
  readonly autoClaims?: boolean
  /** What one queued orchestrate unit is taken to cost, as a share of one account's week, for a push plan's need; default push.ts `UNIT_COST`. */
  readonly unitCost?: number
}

export interface FleetConfig {
  /** This host's name in its reports. */
  readonly host: string
  /** How long an admitted agent counts on the pace before its spend shows in a reading (ms). */
  readonly settleMs: number
  /** Minimum estimate per launch, as a share of one account's week; recent completed work may raise it. */
  readonly startCost: number
  /** How often the host reads each peer (ms): the plugin's instances on the host share the reads. */
  readonly pollMs: number
  /** How long a claim's lease holds without a release (ms; lease.ts `LEASE_MS`). */
  readonly leaseMs?: number
  /** How long a host waits for a peer's lease answer before it passes the peer over (ms; lease.ts `LEASE_WAIT_MS`). */
  readonly leaseWaitMs?: number
}

/**
 * Ten minutes covers a reading's lag: the auth plugin reads after each
 * response and the sweep every ten minutes. Half a percentage point is the
 * cold-start floor; completed agents of the same model family calibrate the
 * next launch. This is a forecast, so actual work may overshoot it.
 */
/**
 * How long a peer a launch found silent (no answer to its lease ask or report) is not asked again by the host's
 * launches: a burst of starts, or one soon after, pays that silence's wait once. A peer that answers anything
 * meanwhile is asked again at once.
 */
export const SILENT_PEER_MS = 30_000

/**
 * How a launch round came out: the fleet's agreement held, and why (`Held`); or the fleet's lease held here
 * (`Agreed`), with the peers' reports read under it, the peers passed over and why, and when it ends.
 */
type RoundOutcome = Data.TaggedEnum<{
  Held: { readonly reason: string; readonly reasonCode: "fleet-busy" | "fleet-unavailable" }
  Agreed: {
    readonly replies: ReadonlyArray<readonly [string, { readonly report: Report; readonly seenAt: number }]>
    readonly skipped: ReadonlyMap<string, string>
    readonly expiresAt: number
  }
}>
const RoundOutcome = Data.taggedEnum<RoundOutcome>()

/** One peer's standing for `available`, on what the last asks and polls found. */
type PeerStanding = Data.TaggedEnum<{
  Ok: {}
  Lacks: { readonly reason: string }
  Skipped: { readonly reason: string }
}>
const PeerStanding = Data.taggedEnum<PeerStanding>()

/** Why a launch cannot use a peer's report received at `receivedAt`; none when it can. */
const unusable = (report: Report, receivedAt: number): Option.Option<string> => {
  if (report.launchProtocol !== 1) return Option.some("has not installed negotiated launch admission")
  if (Math.abs(report.at - receivedAt) > FleetModel.SKEW_MS) return Option.some("clock is outside the launch agreement's tolerance")
  return Option.none()
}
type AgreedRound = Data.TaggedEnum.Value<RoundOutcome, "Agreed">
/**
 * One provider's launch round on a host: one lease ask of each peer and one report read, shared by every start that
 * asks while it is sought or held. The starts using it (`users`); `closed` once its lease is too near its end to join.
 */
interface LaunchRound {
  readonly id: string
  readonly provider: ResetKey
  readonly requestedAt: number
  readonly expiresAt: number
  users: number
  settled: boolean
  closed: boolean
  readonly granted: Array<string>
  /** A start's next try after an unanswered reservation began it (`LaunchRequest.retry`): a peer found silent and not heard since passes. */
  readonly retry: boolean
  readonly outcome: Deferred.Deferred<RoundOutcome>
  readonly ended: Deferred.Deferred<void>
}
interface HostLaunches {
  readonly rounds: Map<string, LaunchRound>
  readonly silent: Map<string, { readonly until: number; readonly why: string }>
  readonly unusable: Map<string, string>
  /** How often a peer fell silent, became unusable, or answered again: `available` reuses no answer built before one. */
  turns: number
}
/** The launch rounds and silent peers of the host whose leases these are: every pool instance on them shares one. */
const hostLaunchesBy = new WeakMap<Lease.Leases["Service"], HostLaunches>()
const hostLaunches = (leases: Lease.Leases["Service"]): HostLaunches =>
  Option.getOrElse(Option.fromUndefinedOr(hostLaunchesBy.get(leases)), () => {
    const made: HostLaunches = { rounds: new Map(), silent: new Map(), unusable: new Map(), turns: 0 }
    hostLaunchesBy.set(leases, made)
    return made
  })

export const DEFAULT_FLEET: FleetConfig = { host: "this host", settleMs: 10 * 60_000, startCost: 0.005, pollMs: 30_000 }

/** The pool whose quota paces a provider: the one it is placed through, else the one it is only measured through. */
const measuredBy = (config: Config, providerID: string): PoolId | undefined =>
  Object.hasOwn(config.providers, providerID)
    ? config.providers[providerID]
    : config.paced !== undefined && Object.hasOwn(config.paced, providerID)
      ? config.paced[providerID]
      : undefined

/** Where a request goes out, and the lifetime its cache is written for when its agent keeps its own (ms). */
export interface Placed {
  readonly credentialID: string
  readonly cacheLifeMs?: number
}

/**
 * A session's next request would leave the login its cache lives on: `from` that login, `to` the one it would go
 * out on, and whether `from` still serves one more request (not held: the move is the pace's, not a refusal's).
 */
export interface Move {
  readonly from: string
  readonly to: string
  readonly fromServes: boolean
}

/**
 * What a step used, for the limit tally: its model, its tokens, and, for a
 * provider only paced (never placed), the login the host sent it on.
 */
export interface StepUsage {
  readonly providerID: string
  readonly model: string
  readonly tokens: Tokens
  readonly credentialID?: string
}

/** The forceRun method's question: the child's session, the provider its start runs on, and whether it is forced. */
export const ForceRunInput = Schema.Struct({
  providerID: Schema.String,
  sessionID: Schema.String,
  /** false: a new start of the session that did not ask force; its run is unforced from now (default true). */
  force: Schema.optionalKey(Schema.Boolean),
})
export type ForceRunInput = typeof ForceRunInput.Type
/** The forceRun method's answer: the pool the run is forced on, none when no pool here paces the provider. */
export interface ForceRunAnswer {
  readonly pool?: string
}

/** The limits method's answer: the tally and its line, when the pool keeps one. */
export interface LimitsAnswer {
  readonly tally?: Tally
  readonly line?: string
  /** Where each account with kept tokens stands in each window, beside `line` (status.ts `worthLine`); nothing decides by it yet. */
  readonly worth?: string
  /** Why the launch forecast prices starts by the tally, when it does: Worth prices them wherever this host's kept spends can be read. */
  readonly forecast?: string
}

/** One live hold, as the owner's lift command lists it: the pool, the login as the log names it (`acct:…`), the model when the hold is of one model alone. */
export interface HeldRow {
  readonly pool: string
  readonly account: string
  readonly model?: string
  /** "region": the provider refuses the model from this host's region, on every login (`account` "every login"). */
  readonly kind: Hold["kind"] | "region"
  readonly until: number
  /** A region mark's: when the pool learned it. */
  readonly learned?: number
  /** Why the hold holds, in the words the hold recorded; the row shows it. */
  readonly cause?: string
  /** True when no provider refusal recorded the kind: the row shows the cause alone. */
  readonly causeOnly?: boolean
}

/** The account a region mark's row names: it is on no login alone. */
export const EVERY_LOGIN = "every login"

/** What the owner asks lifted: a pool, a login as the log names it (`acct:…`), a model; no account: the model on every login. */
export const LiftRequest = Schema.Struct({ pool: Schema.String, account: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) })
export type LiftRequest = typeof LiftRequest.Type

/** What a lift did: the holds lifted, and each one not lifted with why. */
export interface LiftAnswer {
  readonly lifted: ReadonlyArray<HeldRow>
  readonly refused: ReadonlyArray<{ readonly pool: string; readonly account: string; readonly model?: string; readonly reason: string }>
}

/** The pools a config names: each integration once, in the order the providers name them, then the paced ones. */
export const poolsOf = (config: Config): ReadonlyArray<PoolId> => [
  ...new Set([...Object.values(config.providers), ...Object.values(config.paced ?? {})]),
]

export interface PlaceInput {
  readonly priority?: boolean
  readonly providerID: string
  readonly sessionID: string
  readonly kind: RequestKind
  readonly model?: string
  readonly cacheLifeMs?: number
  /** The longer lifetime the session earns once its prompt has grown (lifetimes.ts `grownLifetime`). */
  readonly grown?: Grown
  /** The session's prompt size as the host's session store keeps it, read when it may earn `grown`. */
  readonly promptTokens?: number
  readonly cacheOf?: string
  /** An already signed ping cannot move to a different login. */
  readonly keepalive?: boolean
}

/** The placement `input` asks of the pool for a request of `kind`, among the logins its admission names (none named: none). */
const placeRequest = (input: PlaceInput, kind: RequestKind, admitted: { readonly eligible?: ReadonlyArray<string>; readonly paced?: ReadonlyArray<string> }) => {
  const { priority: _priority, providerID: _providerID, keepalive: _keepalive, kind: _kind, ...placement } = input
  return PlaceRequest.make({
    ...placement,
    kind,
    eligible: Option.getOrElse(Option.fromUndefinedOr(admitted.eligible), () => []),
    ...Option.match(Option.fromUndefinedOr(admitted.paced), { onNone: () => ({}), onSome: (paced) => ({ paced }) }),
  })
}

export class Pool extends Context.Service<
  Pool,
  {
    /**
     * A model request goes out: the login it goes out on, and the lifetime its
     * cache is written for when its agent keeps its own (the provider's once
     * the session has outlived it); none when the provider is not pooled or
     * lists no login. Every account held refuses it: `AccountsHeld`, with when the first opens. A request the
     * pace holds for its model (the one rule a start's pace answers, at this dispatch, every retry, follow-up,
     * continued run and auxiliary request alike) goes out on none: `RequestHeld`, with why and when to ask again.
     * Admitted, it goes out on an account eligible for its model, the run's pin and its cache's only when eligible.
     */
    readonly place: (input: {
      readonly priority?: boolean
      readonly providerID: string
      readonly sessionID: string
      readonly kind: RequestKind
      /** The model the request asks for: a window of its own (`7d:<model>`) holds it too. */
      readonly model?: string
      /** How long its agent keeps the request's cache when it keeps its own lifetime (ms); else the provider's. */
      readonly cacheLifeMs?: number
      /** The session whose cache the request reads when the session has none of its own: a fork's source. */
      readonly cacheOf?: string
    }) => Effect.Effect<Placed | undefined, AccountsHeld | RequestHeld | ModelUnavailable>
    /**
     * The admission `place` would give this request now, asked and not taken: the same evidence step and the same
     * decision, failing with the same `AccountsHeld` or `RequestHeld`, but it records nothing a decision records (no
     * newest asker, no wait noted for the reset review, no review, no claim, no reservation, no placement). An
     * unpooled provider is admitted. The interim hold wake asks it for a held request on a host with no Step.
     */
    readonly admissionQuote: (input: PlaceInput) => Effect.Effect<void, AccountsHeld | RequestHeld | ModelUnavailable>
    /**
     * Whether the session's next primary request would move off the login its cache lives on, asked and not taken
     * (recording nothing, as `admissionQuote`); none when it stays, has no live cache, or would not go out at all.
     */
    readonly moving: (input: PlaceInput) => Effect.Effect<Option.Option<Move>>
    /** Confirm a prepared login from this activation against the current hold store. */
    readonly confirmed: (input: PlaceInput, candidate: string, onAdmission?: Effect.Effect<void>) => Effect.Effect<boolean, RequestHeld>
    /** Admit the actual login of a provider whose credential the host selects. */
    readonly admitActive: (input: PlaceInput, candidate: string, phase: "known-hold" | "send" | "signed-out", onAdmission?: Effect.Effect<void>) => Effect.Effect<void, RequestHeld>
    /** Re-reads the pool's logins immediately (bypassing the short list cache) and drops any removed login. */
    readonly refreshLogins: (pool: PoolId) => Effect.Effect<void>
    /**
     * A response came back. A refusal (401 or 429) holds the login it went out on; when every account of the pool is
     * held then, the pool's refusal of the request, which the response answers in place of the provider's: the host
     * may have no retry left to ask the pool (`retry`) and end the turn on its words.
     */
    /**
     * A request was refused, as its provider classified the answer (`refusal`): the hold it makes, and the pool's own
     * refusal of the request when every login is now held for it (`AccountsHeld`) or its model is unavailable from
     * this host's region (`ModelUnavailable`: refused at once, never held to wait).
     */
    readonly responded: (input: RespondedInput) => Effect.Effect<Option.Option<AccountsHeld | ModelUnavailable>>
    /**
     * A request of `kind` (a primary's when unnamed) failed: whether it should go again at once, on another login: the
     * one it went out on is now held for its model. `error` is the failure's type as OpenCode names it
     * (`Authentication`, `RateLimit`, `QuotaExceeded`, ...); `model`, the request's model.
     */
    readonly retry: (input: { readonly providerID: string; readonly sessionID: string; readonly error?: string; readonly model?: string; readonly kind?: RequestKind }) => Effect.Effect<boolean>
    /**
     * A session went idle: its run ends in every pool. `goesOn`: its turn ended on the pool's own hold, or with
     * background work of its own still running; either resumes it by itself, the same run, so a forced run keeps its force.
     */
    readonly release: (sessionID: string, goesOn?: boolean) => Effect.Effect<void>
    /** The session's run is no longer forced: it was removed, or started again without force. */
    readonly endForce: (sessionID: string) => Effect.Effect<void>
    /**
     * A step of a session ended with its price, in USD as the host reported it,
     * writing the assistant message `messageID`; with `usage`, its tokens count
     * in the limit tally on the account the step went out on.
     */
    readonly stepEnded: (sessionID: string, cost: number, messageID?: string, usage?: StepUsage) => Effect.Effect<void>
    /**
     * A keep-warm ping of a session's cache (the cache mod's) cost `cost` USD: recorded as a keep-warm step on the
     * login its cache is on (`login`, else the one the session's newest request went out on), never as a turn's, and
     * the session's cache mark renewed.
     */
    readonly keepWarmSpent: (sessionID: string, cost: number, login: Option.Option<string>) => Effect.Effect<void>
    /** The limit tally (limits.ts) and its line; none when the pool keeps no tally. */
    readonly limits: Effect.Effect<LimitsAnswer>
    /** Take in the readings each pool's auth plugin publishes, as they come, until interrupted. */
    readonly follow: Effect.Effect<void>
    /** Read every login's usage, and forget what has expired. */
    readonly sweep: Effect.Effect<void>
    /**
     * Whether a new agent on the provider may start now; of `model`, when
     * named, so a window of that model's own (`7d:<model>`) can hold it too. With `dispatch`, the pace of a
     * request about to go out (`place`): the fleet's unsettled starts are not counted again.
     */
    readonly pace: (providerID: string, model?: string, sessionID?: string, dispatch?: boolean, policy?: Pick<DispatchPolicy, "forced">) => Effect.Effect<Pace, LoginsUnavailable>
    /** Each pool's accounts, holds and readings, and its outside stores. */
    readonly status: Effect.Effect<PoolsStatus, LoginsUnavailable>
    /** The account a session is on, with its label, hold and reading; nothing when the pool has none to name. */
    readonly session: (query: SessionQuery) => Effect.Effect<SessionAnswer>
    /** Every pool's logins that need a sign-in again, and its outside stores whose refreshes are out. */
    readonly alerts: Effect.Effect<Alerts>
    /** The login each recorded step of a session went out on, oldest first. */
    readonly logins: (query: LoginsQuery) => Effect.Effect<SessionLogins>
    /** A new agent was admitted on the provider: it counts on the pace, here and on the peers, until it settles. */
    readonly started: (providerID: string, model?: string, launchID?: string, sessionID?: string) => Effect.Effect<void>
    /**
     * Each pool's room and what a start of each model would get now: the launch's own decision asked on the evidence
     * held, nothing read or recorded (available.ts). `skip`: providers the host runs unpaced (no pool login here).
     */
    readonly available: (
      asked: ReadonlyArray<{ readonly providerID: string; readonly model?: string }>, skip: ReadonlySet<string>, sessionID: string,
    ) => Effect.Effect<ReadonlyArray<Available.PoolAvailable>, LoginsUnavailable>
    /** How many times the pool's holds, readings or starts changed: an answer built before a change is not reused. */
    readonly changes: Effect.Effect<number>
    /** Every live hold of every pool, for the owner's lift command (cmd/pool/lift.ts): the login as the pool log names it, never a label. */
    readonly holds: Effect.Effect<ReadonlyArray<HeldRow>>
    /**
     * Lift holds by hand (cmd/pool/lift.ts, never a tool): the login's own hold, or `model`'s on it; with no account,
     * `model`'s on every login of the pool. Each lift is recorded (the ledger forgets the hold) and folded here, and one
     * pool log line says it was by hand and which hold went. `quiet`: another copy of the plugin lifted it and logged it;
     * this copy only folds the same lift. A lifted login is not trusted: the next refusal or reading holds it again.
     */
    readonly lift: (request: LiftRequest, quiet?: boolean) => Effect.Effect<LiftAnswer>
    /** Negotiate and durably reserve one new worker before its tool executes. */
    readonly reserveLaunch: (input: LaunchRequest) => Effect.Effect<Pace>
    readonly bindLaunch: (launchID: string, sessionID: string) => Effect.Effect<void>
    /** The login an admitted launch is reserved on until its first request or its launch timeout, if any. */
    readonly reservedLogin: (launchID: string) => Effect.Effect<Option.Option<string>>
    /**
     * An orchestrator's forced start ran as `sessionID` on the provider (orchestrate decides who may force): that run's
     * requests pass the spend-evenly lines of the pool that paces the provider until the run ends (`release`), and the
     * day's forced starts there count one more. A provider no pool paces forces nothing.
     */
    readonly forceRun: (input: ForceRunInput) => Effect.Effect<ForceRunAnswer>
    /**
     * A step of a session started on the provider: the session is busy, an agent running, until it goes idle (`release`).
     * `from` "session" when a session's own step did (not a gated provider's start): one on a provider no pool paces is named in a push's status.
     */
    readonly stepStarted: (sessionID: string, providerID: string, from?: "session") => Effect.Effect<void>
    /** Providers of sessions currently busy on this host (used by fleet reports and a gated provider's concurrency gate). */
    readonly busy: Effect.Effect<ReadonlyArray<string>>
    /** What this host tells a peer: its starts that still count, its busy sessions' providers and its readings. */
    readonly report: Effect.Effect<Report>
    /**
     * Read every peer not read in the last half `pollMs` by any instance on
     * the host. One that cannot be read is logged when it stops answering, and
     * the pace goes on without it.
     */
    readonly poll: Effect.Effect<void>
    /** This host's starts and each peer, for the pane. */
    readonly fleet: Effect.Effect<FleetStatus>
    /**
     * Work the resets: clear the notices the owner read (and any older
     * question under the pool), then have the Resets aggregate review every
     * pool, and carry out what it decides: it claims a due reset by itself
     * (unless `autoClaims` is false), asking nothing, and notes or withdraws
     * its notices. The sweep and a held pace run it.
     */
    readonly reviewResets: Effect.Effect<void>
    /** Read the owner's answers each time the questions change, until interrupted. */
    readonly followAnswers: Effect.Effect<void>
    /** The resets being worked and the claims made, for the pane. */
    readonly resets: Effect.Effect<ResetsStatus>
    /** Answer a peer's lease message (lease.ts): grant or refuse an account's claim lease, or take its release. */
    readonly lease: (message: LeaseMessage) => Effect.Effect<LeaseAnswer>
    /**
     * The owner's session starts, ends, reads or plans a push (push.ts
     * `PushRequest`); one for a peer goes to that peer. The answer says what
     * it did, with the plan measured from the pool. `untracked`: the pools no login on this host tracks, as the host
     * judges it (the status's `untrackedRoutes`); a pool named there is told as not tracked, no other is.
     */
    readonly push: (request: PushRequest, untracked?: ReadonlySet<string>) => Effect.Effect<PushAnswer>
    /**
     * Work the pushes: end those past their end or whose run closed. It asks
     * nothing; a push starts only when the owner's session asks for one
     * (`push`). The sweep runs it.
     */
    readonly reviewPushes: Effect.Effect<void>
  }
>()("dotfiles-opencode/pool/Pool") {}

/** The pushes in this process alone, for a pool built without a PushStore. */
const processPushes = Effect.gen(function* () {
  const ref = yield* Ref.make(PushModel.empty)
  return { read: Ref.get(ref), record: (_events: ReadonlyArray<PushModel.Event>, state: PushModel.PushState) => Ref.set(ref, state) }
})

/** How long after a start held for lack of quota in a push's scope the pace asks to be asked again: the push's claim takes seconds. */
export const PUSH_RETRY_MS = 60_000

/** A busy session not heard of (no step started) for this long lost its idle event: it no longer counts as running. */
export const BUSY_MS = 60 * 60_000
/** The whole provider evidence round, not a timeout paid once per stale login. */
const DISPATCH_EVIDENCE_MS = 20_000
const QUOTE_EVIDENCE_MS = 2_000

export const layer = (config: Config) =>
  Layer.effect(
    Pool,
    Effect.gen(function* () {
      const logins = yield* Logins
      const quota = yield* Quota
      const ledger = yield* Ledger
      const peers = yield* Peers
      const fleetStore = yield* FleetStore
      const rules: Rules = { cacheLifeMs: config.cacheLifeMs }
      // A provider that keeps its prompt cache by its own rule (its data's `cacheLifeMs`) keeps a session on its login
      // that long, whatever lifetime the agent keeps on another provider (the daily riff of 2026-12-15: sessions held
      // only an agent's five minutes on such a provider moved between two logins mid-cache).
      const ownLife = (id: PoolId) => Option.flatMap(Arr.findFirst(PROVIDERS, (provider) => provider.integrations.includes(id)), (provider) => Option.fromUndefinedOr(provider.cacheLifeMs))
      const rulesOf = (id: PoolId): Rules => Option.match(ownLife(id), { onNone: () => rules, onSome: (cacheLifeMs) => ({ cacheLifeMs }) })
      const deciders = new Map<PoolId, ReturnType<typeof AccountPool>>()
      const deciderOf = (id: PoolId) =>
        Option.getOrElse(Option.fromUndefinedOr(deciders.get(id)), () => {
          const made = AccountPool(rulesOf(id))
          deciders.set(id, made)
          return made
        })
      /** A request's placement on pool `id`: an agent's own lifetime names nothing on a provider that keeps its own. */
      const ownLifetime = (id: PoolId, input: PlaceInput): PlaceInput => {
        if (Option.isNone(ownLife(id))) return input
        const { cacheLifeMs: _agents, grown: _grown, ...placed } = input
        return placed
      }
      const fleetConfig = config.fleet ?? DEFAULT_FLEET
      const resetsStore = yield* ResetsStore
      const owner = yield* Owner
      // The bound providers, when the host has built them: their reports and outside stores.
      const providers = Option.getOrUndefined(yield* Effect.serviceOption(Providers))
      const providerServices = Option.match(Option.fromUndefinedOr(providers), { onNone: () => [], onSome: (built) => built.all })
      // The limit tally is optional: a pool built without it tallies nothing.
      const limits = Option.getOrUndefined(yield* Effect.serviceOption(Limits))
      // The kept tokens and what they are worth, beside the tally: kept and shown, and nothing decides by them yet.
      const spends = yield* Effect.serviceOption(SpendStore)
      const worth = yield* Effect.serviceOption(Worth)
      // Where the host shows a login that needs a sign-in, told by the pool's own reads; a pool built without it tells nobody.
      const teller = yield* Option.match(yield* Effect.serviceOption(SignInStatus), {
        onNone: () => Effect.succeed(Option.none<Effect.Success<typeof signInTeller>>()),
        onSome: (status) => Effect.map(Effect.provideService(signInTeller, SignInStatus, status), Option.some),
      })
      /** Tell the host what one read of a login said of its sign-in, at the time it was read. */
      const tellSignIn = (id: PoolId, credentialID: string, said: Said, at: number) =>
        Effect.forEach(Option.toArray(Option.all({ tell: teller, account: Option.liftPredicate(credentialID, (each) => each !== "") })), ({ tell, account }) => tell(id, AccountId.make(account), said, at), { discard: true })
      /** Tell the host what a usage read that came back unread says of the login's sign-in, now. */
      const tellUnread = (id: PoolId, credentialID: string, unread: UsageUnread) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => tellSignIn(id, credentialID, saidOfUnread(unread.cause), now))
      /** `tellUnread` of a read that came back with no reading; a read with one is told where it is taken. */
      const tellRead = (id: PoolId, credentialID: string, read: UsageRead) =>
        Result.match(read, { onSuccess: () => Effect.void, onFailure: (unread) => tellUnread(id, credentialID, unread) })
      const scope = yield* Scope.Scope
      // The host's leases and locks are shared by all its directory instances.
      const leases = Option.getOrElse(yield* Effect.serviceOption(Lease.Leases), () => Lease.HOST)
      // One request of this instance at a time is admitted and placed, so two never read the same room before either reserves it.
      const dispatchLock = yield* Semaphore.make(1)
      /** Each pool's launch queue (launch-queue.ts): held starts' slots, the last admission, and the logins admitted starts hold. */
      const launchQueues = new Map<PoolId, LaunchQueue.LaunchQueue>()
      const queueOf = (id: PoolId) => launchQueues.get(id) ?? LaunchQueue.EMPTY
      const pendingOf = (id: PoolId, now: number) => LaunchQueue.pendingOn(queueOf(id), now, fleetConfig.settleMs)
      /** The pool's state as placement and status read it: admitted starts count on their reserved logins until their first request. */
      const withReservations = (id: PoolId, state: AccountPoolState, now: number, skipSession?: string) =>
        withPendingLaunches(state, pendingOf(id, now), now, rulesOf(id), skipSession)
      /**
       * Whether a reserved start's first request keeps its reserved login: a live run pin or a
       * warm cache on another usable login is kept instead, else placement with the reserved login
       * preferred must choose it.
       */
      const reservationAdmitted = (
        raw: AccountPoolState,
        view: AccountPoolState,
        input: PlaceInput,
        answer: { readonly eligible?: ReadonlyArray<string>; readonly paced?: ReadonlyArray<string> },
        reserved: string,
        now: number,
        rules: Rules,
      ): boolean => {
        const eligible = Option.fromUndefinedOr(answer.eligible)
        const normal = rank(view, input.sessionID, now, rules, input.cacheOf, answer.eligible, answer.paced)[0]
        const pinned = Option.filter(Option.fromUndefinedOr(raw.runs[input.sessionID]), (mark) =>
          now - mark.at < PIN_IDLE_MS && !held(raw, mark.credentialID, now) &&
          Option.match(eligible, { onNone: () => true, onSome: (ids) => ids.includes(mark.credentialID) }))
        if (Option.exists(pinned, (mark) => mark.credentialID !== reserved)) return false
        const cache = cachedOn(raw, input.sessionID, now, rules, Option.fromUndefinedOr(input.cacheOf))
        if (Option.exists(cache, (login) => login !== reserved && normal === login)) return false
        const preferred = { ...view, recent: { ...view.recent, [input.sessionID]: { credentialID: reserved, at: now } } }
        return rank(preferred, input.sessionID, now, rules, input.cacheOf, answer.eligible, answer.paced)[0] === reserved
      }
      let spendSeq = 0
      // One review at a time: a review carries out claims, which take seconds.
      const reviewing = yield* Semaphore.make(1)
      // The pushes are the host's when it keeps them (every instance reads the same), else this process's.
      const pushStore = Option.getOrUndefined(yield* Effect.serviceOption(PushStore)) ?? (yield* processPushes)
      const pushLock = yield* Semaphore.make(1)
      // What the host is doing: optional, a plan goes without its load and runs.
      const workload = Option.getOrUndefined(yield* Effect.serviceOption(Workload))
      // Each change to a pool's holds or readings, or to the fleet's starts: `available` reuses no answer built before one.
      const changeCount = yield* Ref.make(0)
      const changed = Ref.update(changeCount, (count) => count + 1)
      // What sets or lifts a hold (a refusal, a sign-in, a reading's hold, a hold cleared): a verdict may flip on it.
      const flipsHold = (event: { readonly _tag: string; readonly hold?: unknown }) =>
        ["RequestRefused", "ModelRefused", "HoldCleared", "RecoveryScheduled", "HoldLifted", "RegionRefused", "RegionLifted"].includes(event._tag) ||
        (event._tag === "ReadingTaken" && Option.isSome(Option.fromUndefinedOr(event.hold)))

      /**
       * Have the aggregate decide a command against the pool's state, fold
       * what it records in, and write that to the ledger. Commands on one pool
       * are decided one at a time.
       */
      const send = (pool: SynchronizedRef.SynchronizedRef<AccountPoolState>, id: PoolId, command: Command) => {
        const changesHolds = Predicate.isTagged(command, "TakeReading") || Predicate.isTagged(command, "RefuseRequest") ||
          Predicate.isTagged(command, "PruneLedger") || Predicate.isTagged(command, "ClearHold") || Predicate.isTagged(command, "ReserveRecovery") ||
          Predicate.isTagged(command, "LiftHold")
        const applyCommand = SynchronizedRef.modifyEffect(pool, (state) =>
          Effect.gen(function* () {
            let current = state
            let shared = Option.none<"unknown">()
            if (changesHolds) {
              const known = yield* Effect.option(ledger.holds(id))
              if (Option.isSome(known)) current = { ...state, holds: known.value }
              else {
                if (Predicate.isTagged(command, "ReserveRecovery")) return [{ events: [], shared, firstRead: false }, state] as const
                shared = Option.some("unknown")
              }
            }
            const now = yield* Clock.currentTimeMillis
            // Placement sees admitted starts that have not made their first request; the child's own request
            // weighs its reservation directly in `place`, so its view leaves that one out.
            let decision = current
            if (Predicate.isTagged(command, "PlaceRequest")) decision = withReservations(id, current, now, command.sessionID)
            const events = yield* deciderOf(id).decide(decision, command, now)
            const firstRead = events.some((event) => event._tag === "ReadingTaken" && Option.isNone(Option.fromUndefinedOr(current.readings[event.credentialID])))
            return [{ events, shared, firstRead }, fold(deciderOf(id), events, current)] as const
          }),
        ).pipe(
          Effect.tap(({ events, shared }) => Option.match(shared, {
            onNone: () => events.length === 0 ? Effect.void : ledger.record(id, events),
            onSome: (unread) => ledger.record(id, events, unread),
          })),
          Effect.tap(({ events, firstRead }) => Effect.when(changed, Effect.succeed(firstRead || events.some(flipsHold)))),
          Effect.map(({ events }) => events),
        )
        if (changesHolds) return ledger.withHolds(applyCommand)
        return applyCommand
      }

      /** `send`, for a command that declares no rejection: only PlaceRequest can be refused. */
      const apply = (pool: SynchronizedRef.SynchronizedRef<AccountPoolState>, id: PoolId, command: Exclude<Command, PlaceRequest | LiftHold>) =>
        send(pool, id, command).pipe(Effect.catchTags({ NoAccount: Effect.die, AccountsHeld: Effect.die, NotLifted: Effect.die, ModelUnavailable: Effect.die }))

      const pools = new Map<PoolId, SynchronizedRef.SynchronizedRef<AccountPoolState>>()
      for (const id of poolsOf(config)) {
        const pool = yield* SynchronizedRef.make(restored(yield* ledger.restore(id)))
        yield* apply(pool, id, PruneLedger.make({}))
        pools.set(id, pool)
      }

      const poolOf = (id: PoolId | undefined) => {
        const pool = id === undefined ? undefined : pools.get(id)
        return id === undefined || pool === undefined ? undefined : { id, pool }
      }
      /** What a pace decides on: the evidence it reads first (`read`), or only what the pool holds now (`held`: `available`). */
      type Evidence = "read" | "held"
      /** The pool a provider's requests are placed through, if it has one. */
      const placedPacedOf = (providerID: string) =>
        Option.getOrUndefined(
          Option.flatMap(Option.fromUndefinedOr(config.placedPaced), (placed) =>
            Option.filter(Option.fromUndefinedOr(placed[providerID]), () => Object.hasOwn(placed, providerID)),
          ),
        )
      const pooled = (providerID: string) => poolOf(Object.hasOwn(config.providers, providerID) ? config.providers[providerID] : placedPacedOf(providerID))
      type Pooled = NonNullable<ReturnType<typeof poolOf>>
      const every = [...pools].map(([id, pool]): Pooled => ({ id, pool }))
      const inventoried = new Set<PoolId>()

      /** The provider's logins, read again when the list is old (or `force`d). */
      const refresh = ({ id, pool }: Pooled, force: boolean) =>
        logins.list(id, force).pipe(Effect.flatMap((credentials) => Effect.gen(function* () {
          const previous = yield* SynchronizedRef.get(pool)
          yield* apply(pool, id, ListLogins.make({ credentials }))
          const firstInventory = !inventoried.has(id)
          if (firstInventory || previous.credentials.length !== credentials.length || previous.credentials.some((known) => !credentials.includes(known))) {
            yield* apply(pool, id, PruneLedger.make({ listed: credentials }))
            inventoried.add(id)
            if (firstInventory) yield* changed
          }
        })))

      /** Take a reading in, and tell the host what it says of the login's sign-in, at its time; a hold it makes is logged with `cause`. */
      const take = ({ id, pool }: Pooled, credentialID: string, reading: QuotaReading | undefined, freshUsage = false, more: { readonly recovery?: RecoveryAttempt; readonly cause?: string } = {}) =>
        reading === undefined
          ? Effect.void
          : Effect.gen(function* () {
              const refusedCause = Option.flatMap(Option.fromUndefinedOr(reading.refusal), (refusal) => Option.fromUndefinedOr(refusal.cause))
              const cause = Option.getOrElse(Option.orElse(refusedCause, () => Option.fromUndefinedOr(more.cause)), () => "its reading")
              const events = yield* apply(pool, id, TakeReading.make({ credentialID, reading, freshUsage, cause,
                ...Option.match(Option.fromUndefinedOr(more.recovery), { onNone: () => ({}), onSome: (recovery) => ({ recovery }) }),
              }))
              yield* logHolds({ id, pool }, events, Option.match(Option.fromUndefinedOr(reading.refusal), {
                onNone: () => cause, onSome: (refusal) => Match.value(refusal.causeOnly === true).pipe(Match.when(true, () => cause), Match.orElse(() => `${cause}; the reading refuses the login (${refusal.kind})`)),
              }))
            }).pipe(
              Effect.andThen(tellSignIn(id, credentialID, saidOf(Option.fromUndefinedOr(reading.refusal?.kind)), reading.at)),
              Effect.andThen(limits?.observe(id, credentialID, reading) ?? Effect.void),
              Effect.andThen(observeClaim(id, credentialID, reading)),
            )

      /** A usage read that came back with no reading, logged with its cause by the login's hashed id (never a label, email, or token). */
      const unreadWarning = (where: Pooled, credentialID: string, unread: UsageUnread) =>
        Effect.logWarning(`pool: the usage read of ${logAccount(credentialID)} on ${where.id} came back unread: ${ResetsModel.unreadText(unread)}`)
      const unreadLogged = (where: Pooled, credentialID: string, unread: UsageUnread) =>
        unreadWarning(where, credentialID, unread).pipe(Effect.andThen(tellUnread(where.id, credentialID, unread)))

      const readUsage = (where: Pooled, credentialID: string, recovery: boolean, signIn = Option.none<true>()) => {
        if (!recovery)
          return Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const current = yield* SynchronizedRef.get(where.pool)
            if (Option.exists(Option.fromUndefinedOr(current.usageReadFailures[credentialID]), (failure) => Option.isSome(Option.fromUndefinedOr(failure.tries)) && failure.nextTryAt > now)) return
            const read = yield* quota.usage(where.id, credentialID)
            yield* Result.match(read, {
              // The read's cause is kept: a rate limit is tried again once the wait it asked for has passed.
              onFailure: (unread) =>
                Effect.gen(function* () {
                  const events = yield* apply(where.pool, where.id, Match.value(unread.cause).pipe(
                    Match.when("rate-limited", () => FailUsageRead.make({
                      credentialID,
                      rateLimited: true,
                      ...Option.match(Option.fromUndefinedOr(unread.retryAfterMs), { onNone: () => ({}), onSome: (retryAfterMs) => ({ retryAfterMs }) }),
                    })),
                    Match.orElse(() => FailUsageRead.make({
                      credentialID,
                      ...Option.match(Option.fromUndefinedOr(unread.retryAfterMs), { onNone: () => ({}), onSome: (retryAfterMs) => ({ retryAfterMs }) }),
                    })),
                  ))
                  // A failed read inside a back-off step already recorded logs nothing until the next step.
                  if (events.some((event) => event._tag === "UsageReadFailed")) yield* unreadWarning(where, credentialID, unread)
                  yield* tellUnread(where.id, credentialID, unread)
                }),
              onSuccess: (value) => take(where, credentialID, value, true),
            })
          })
        return Effect.gen(function* () {
          // Reserve the appointment in the shared ledger before leaving its lock for provider I/O.
          const input = Option.match(signIn, { onNone: () => ({ credentialID }), onSome: (signIn) => ({ credentialID, signIn }) })
          const events = yield* apply(where.pool, where.id, ReserveRecovery.make(input))
          const reserved = Arr.findFirst(events, (event) => Predicate.isTagged(event, "RecoveryScheduled"))
          if (Option.isNone(reserved)) return
          const at = yield* Clock.currentTimeMillis
          const usage = yield* quota.usage(where.id, credentialID).pipe(Effect.timeoutOption(UNREADABLE_HOLD_MS))
          if (Option.isSome(usage)) {
            yield* tellRead(where.id, credentialID, usage.value)
            yield* take(where, credentialID, Result.getOrUndefined(usage.value), true, { recovery: { at, until: holdRecheckAt(reserved.value.hold) } })
          }
        })
      }

      const placedPools = new Set(Object.values(config.providers))
      /**
       * Whether a send's admission (`dispatch`) reads a login by its first measure: one of a pool the pool only paces,
       * with no reading yet. A quote reads it as it always did, and keeps nothing of a failed read.
       */
      const firstMeasure = (where: Pooled, state: AccountPoolState, credentialID: string, dispatch: boolean) =>
        dispatch && !placedPools.has(where.id) && !Object.hasOwn(state.readings, credentialID)
      const measureFirst = (where: Pooled, credentialID: string) => Effect.gen(function* () {
        const current = yield* SynchronizedRef.get(where.pool)
        if (Object.hasOwn(current.readings, credentialID)) return
        const measure = Effect.gen(function* () {
          const sampled = yield* quota.usage(where.id, credentialID).pipe(Effect.timeoutOption(USAGE_TIMEOUT_MS))
          yield* Effect.forEach(Option.toArray(sampled), (read) => tellRead(where.id, credentialID, read), { discard: true })
          const fresh = Option.flatMap(sampled, Result.getSuccess)
          if (Option.isSome(fresh)) yield* take(where, credentialID, fresh.value, true)
          return fresh
        })
        const reading = yield* ledger.firstReading(where.id, credentialID, measure)
        if (Option.isSome(reading)) yield* SynchronizedRef.update(where.pool, (state) => {
          if (Object.hasOwn(state.readings, credentialID)) return state
          return { ...state, readings: { ...state.readings, [credentialID]: reading.value } }
        })
      })

      /** Any directory can offer a reading to the pending claim on the shared host ledger. */
      const resetProvider = (pool: string) =>
        Option.flatMap(Option.fromUndefinedOr(config.resets), (pools) => Option.fromUndefinedOr(pools[pool]))

      /** The key an integration's resets are stored under, from the catalog: none for an integration with no policy. */
      const resetKeyOf = (integration: string): Option.Option<ResetKey> =>
        Option.flatMap(Option.fromUndefinedOr(PROVIDERS.find((provider) => provider.integrations.includes(integration))), (provider) => Option.map(Option.fromUndefinedOr(provider.reset), (policy) => policy.key))

      /** A pool's outside stores as they list themselves now. */
      const sourcesOf = (pool: PoolId) => logins.sources(pool)
      /** What each outside store of a pool reports of its refreshes. */
      const refreshesOf = (pool: PoolId) => logins.refreshes(pool)
      const observeClaim = (pool: PoolId, credentialID: string, reading: QuotaReading) =>
        Option.match(resetProvider(pool), {
          onNone: () => Effect.void,
          onSome: (provider) => {
            // A carried week or a week still at its maximum cannot show a refund.
            if (!reading.windows.some((window) => window.name === "7d" && window.utilization < 1 && Option.isNone(Option.fromUndefinedOr(window.at)))) return Effect.void
            return sendResets(ResetsModel.ObserveClaim.make({ pool, provider, credentialID, windows: reading.windows, at: reading.at })).pipe(Effect.asVoid)
          },
        })

      /** The provider's newest reading of one login, as its auth plugin holds it now. */
      const pull = (where: Pooled, credentialID: string, cause = "its reading") =>
        quota.reading(where.id, credentialID).pipe(Effect.flatMap((reading) => take(where, credentialID, reading, false, { cause })))

      // The request's admission, at its dispatch: the pace a request of its model gets on the readings now
      // (`dispatchPace`). Held, it goes out on no login; asked through `pace`, the review has heard of the held work,
      // asked through `quotePace` (`admissionQuote`), nothing is recorded. One body, so the two cannot answer apart.
      const admissionBy = (ask: typeof pace) => Effect.fnUntraced(function* (input: PlaceInput) {
        // A model the provider refuses from this host's region is refused at once, on no login: no wait opens it.
        const region = yield* regionHere(input.providerID, Option.fromUndefinedOr(input.model))
        if (Option.isSome(region))
          return yield* new ModelUnavailable({ sessionID: input.sessionID, kind: input.kind, model: region.value.model, learnedAt: region.value.mark.at, until: region.value.mark.until })
        const auxiliary = Option.filter(Option.some(input.kind), (kind) => kind !== "primary" && kind !== "compaction")
        const policy = Option.match(auxiliary, {
          onNone: () => ({ priority: input.priority === true }), onSome: (kind) => ({ auxiliary: kind }),
        })
        const asked = yield* Effect.option(ask(input.providerID, input.model, input.sessionID, true, policy, "existing-request"))
        const now = yield* Clock.currentTimeMillis
        if (Option.isNone(asked))
          return yield* new RequestHeld({
            sessionID: input.sessionID,
            reason: "the pool's logins could not be listed",
            reasonCode: "logins-unavailable",
            retryAt: now + UNREAD_RETRY_MS,
          })
        const answer = asked.value
        if (!answer.ok) {
          const retryAt = Option.getOrElse(Option.filter(Option.some(answer.retryAt), () => answer.reasonCode === "record-unreadable"),
            () => nextRetryAt(now, [answer.retryAt]))
          const signIn = Option.fromUndefinedOr(answer.signIn)
          if (Option.isSome(signIn)) return yield* new AccountsHeld({
            sessionID: input.sessionID, kind: input.kind, retryAt, signIn: signIn.value,
            // A pool the pool only paces names its meter's sign-in and how to renew it; a placed pool's logins are its own.
            ...Option.match(Option.filter(Option.fromUndefinedOr(pooled(input.providerID)), (where) => signIn.value.length > 0 && !placedPools.has(where.id)), {
              onNone: () => ({}), onSome: (where) => ({ renew: renewOf(where.id) }),
            }),
          })
          return yield* new RequestHeld({ sessionID: input.sessionID, reason: answer.reason, reasonCode: answer.reasonCode, retryAt })
        }
        return answer
      })
      const admission = (input: PlaceInput) => admissionBy(pace)(input).pipe(Effect.withSpan("Pool.admission"))
      const admissionQuote = Effect.fn("Pool.admissionQuote")(function* (input: PlaceInput) {
        if (Option.isNone(Option.fromUndefinedOr(pooled(input.providerID)))) return
        yield* admissionBy(quotePace)(input)
      }, (effect) => dispatchLock.withPermits(1)(effect))

      const place = Effect.fn("Pool.place")(function* (input: PlaceInput) {
        const where = pooled(input.providerID)
        if (where === undefined) return undefined
        const answer = yield* admission(input)
        const now = yield* Clock.currentTimeMillis
        const rules = rulesOf(where.id)
        const reservation = LaunchQueue.reservedFor(queueOf(where.id), input.sessionID, now, fleetConfig.settleMs)
        const admitted = yield* Option.match(reservation, {
          onNone: () => Effect.succeed(answer),
          onSome: (held) => Effect.gen(function* () {
            const raw = yield* SynchronizedRef.get(where.pool)
            const view = withReservations(where.id, raw, now, input.sessionID)
            if (reservationAdmitted(raw, view, input, answer, held.credentialID, now, rules)) return { ...answer, eligible: [held.credentialID] }
            return answer
          }),
        })
        const command = placeRequest(ownLifetime(where.id, input), input.kind, admitted)
        const events = yield* send(where.pool, where.id, command).pipe(
          Effect.catchTags({ NoAccount: () => Effect.succeed([]), NotLifted: Effect.die }),
        )
        const placed = Arr.findFirst(
          events.flatMap((event): ReadonlyArray<Placed> =>
            event._tag === "RequestPlaced"
              ? [{ credentialID: event.credentialID, ...(event.cacheLifeMs === undefined ? {} : { cacheLifeMs: event.cacheLifeMs }) }]
              : [],
          ),
          () => true,
        )
        // On a claim's room, the request reserves its share on the account it goes out on before it goes.
        if (Option.isNone(placed)) return yield* new RequestHeld({
          sessionID: input.sessionID,
          reason: "no login that passed the dispatch check is still available",
          reasonCode: "placement-changed",
          retryAt: now + UNREAD_RETRY_MS,
        })
        yield* Option.match(reservation, {
          onNone: () => Effect.void,
          onSome: (held) => Effect.gen(function* () {
            const releasedAt = yield* Clock.currentTimeMillis
            launchQueues.set(where.id, LaunchQueue.release(queueOf(where.id), input.sessionID, releasedAt, fleetConfig.settleMs))
            if (held.credentialID !== placed.value.credentialID)
              yield* Effect.logWarning(`pool: the login reserved for a start's first request on ${where.id} was unusable; placed on another`)
          }),
        })
        if (answer.admission === "backed") yield* reserve(where, placed.value.credentialID, input.sessionID)
        return Option.getOrUndefined(placed)
      }, (effect) => dispatchLock.withPermits(1)(effect))

      // Where the session's next primary request would go now, asked and not taken: the admission `admissionQuote`
      // gives, and the placement decided on the pool as it stands, nothing recorded. A move when its cache lives on
      // one login and the request would go to another.
      const moving = Effect.fn("Pool.moving")(function* (input: PlaceInput) {
        const where = Option.fromUndefinedOr(pooled(input.providerID))
        if (Option.isNone(where)) return Option.none<Move>()
        const answer = yield* Effect.option(admissionBy(quotePace)(input))
        if (Option.isNone(answer)) return Option.none<Move>()
        const state = yield* SynchronizedRef.get(where.value.pool)
        const now = yield* Clock.currentTimeMillis
        const view = withReservations(where.value.id, state, now)
        const from = cachedOn(view, input.sessionID, now, rulesOf(where.value.id), Option.fromUndefinedOr(input.cacheOf))
        if (Option.isNone(from)) return Option.none<Move>()
        const events = yield* Effect.option(deciderOf(where.value.id).decide(view, placeRequest(ownLifetime(where.value.id, input), "primary", answer.value), now))
        const to = Option.flatMap(events, (placed) => Arr.findFirst(placed, (event): event is RequestPlaced => event._tag === "RequestPlaced")).pipe(
          Option.map((event) => event.credentialID),
        )
        return Option.filter(to, (id) => id !== from.value).pipe(
          Option.map((id): Move => ({ from: from.value, to: id, fromServes: !heldFor(state, from.value, now, Option.fromUndefinedOr(input.model)) })),
        )
      }, (effect) => dispatchLock.withPermits(1)(effect))

      const currentHolds = ({ id, pool }: Pooled) =>
        ledger.holds(id).pipe(Effect.flatMap((holds) => SynchronizedRef.updateAndGet(pool, (state) => ({ ...state, holds }))))

      const checkSend = <A>(input: PlaceInput, view: ReturnType<typeof currentHolds>, decide: (state: AccountPoolState, now: number) => Effect.Effect<A>) =>
        ledger.withHolds(Effect.gen(function* () {
          const current = yield* view.pipe(Effect.catch((failure) => Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            return yield* new RequestHeld({ sessionID: input.sessionID, ...storeHeld(failure.retryAt, now) })
          })))
          return yield* decide(current, yield* Clock.currentTimeMillis)
        }).pipe(Effect.withSpan("Pool.checkSend.read"))).pipe(Effect.withSpan("Pool.checkSend"))

      const confirmed = Effect.fn("Pool.confirmed")(function* (input: PlaceInput, candidate: string, onAdmission: Effect.Effect<void> = Effect.void) {
        const where = Option.fromUndefinedOr(pooled(input.providerID))
        if (Option.isNone(where)) return false
        return yield* checkSend(input, currentHolds(where.value), (current, now) => {
          const allowed = (input.keepalive === true || placedOn(current, input.sessionID, input.kind) === candidate) &&
            !held(current, candidate, now) &&
            status(current, now, rulesOf(where.value.id)).some((account) => account.credentialID === candidate && !needsSignIn(account))
          if (!allowed) return Effect.succeed(false)
          return Effect.as(onAdmission, true)
        })
      })

      /** The name of the provider of the catalog's default integration: whose sign-in renews every placed pool. */
      const placedName: SignInProvider = Option.getOrElse(
        Option.map(Option.fromUndefinedOr(PROVIDERS.find((provider) => provider.integrations.includes(DEFAULTS.integration))), (provider) => provider.name),
        () => DEFAULTS.integration,
      )

      /** The renew line of a pool on this host: the default provider's sign-in for a placed pool, its meter's for one it only paces. */
      const renewOf = (pool: PoolId) => renewLine(
        Option.match(Option.liftPredicate(pool, (id) => placedPools.has(id)), { onSome: (): SignInProvider => placedName, onNone: (): SignInProvider => Option.getOrElse(Option.map(Option.fromUndefinedOr(config.signInOf), (named) => named(pool)), () => pool) }),
        fleetConfig.host,
      )

      const rejectActive = (input: PlaceInput, hold: Option.Option<Hold>, now: number, ends: ReadonlyArray<number>) =>
        RequestHeld.make({
          sessionID: input.sessionID,
          reason: Option.match(hold, {
            onNone: () => "the active login has a spent window",
            // A sign-in only the owner can renew: the request says how, in the one line a latched start says too.
            onSome: (hold) => Option.match(Option.filter(Option.fromUndefinedOr(measuredBy(config, input.providerID)), () => hold.kind === "signin"), {
              onNone: () => activeHeldReason(hold),
              onSome: renewOf,
            }),
          }),
          reasonCode: Option.getOrElse(Option.map(Option.filter(hold, ({ kind }) => kind === "record-unreadable"), () => "record-unreadable" as const), () => "account-held"),
          retryAt: nextRetryAt(now, ends),
        })

      // The wire gate uses durable holds and recorded readings, not a new
      // launch/placement quote. Provider I/O is only for a due appointment,
      // outside the shared hold lock. Admission retires the previous send
      // record inside that lock, never before the final decision.
      const admitActive = Effect.fn("Pool.admitActive")(function* (input: PlaceInput, candidate: string, phase: "known-hold" | "send" | "signed-out", onAdmission: Effect.Effect<void> = Effect.void) {
        const binding = Option.fromUndefinedOr(poolOf(measuredBy(config, input.providerID)))
        if (Option.isNone(binding)) return yield* ledger.withHolds(onAdmission)
        const where = binding.value
        if (phase === "send" && !placedPools.has(where.id)) yield* measureFirst(where, candidate)
        const exact = ledger.holds(where.id, candidate).pipe(
          Effect.flatMap((holds) => SynchronizedRef.get(where.pool).pipe(Effect.map((state) => ({ ...state, holds })))),
        )
        const check = (allowRefresh: boolean) => checkSend(input, exact, (current, now) => {
          const hold = Option.filter(Option.fromUndefinedOr(current.holds[candidate]), () => held(current, candidate, now))
          const reading = Option.filter(Option.fromUndefinedOr(current.readings[candidate]), () => phase === "send")
          const spent = Option.match(reading, { onNone: () => [], onSome: ({ windows }) => windows.flatMap((window) => {
            if (window.utilization < 1 || (window.name !== "5h" && window.name !== "7d" && window.name !== `7d:${input.model}`)) return []
            return Option.toArray(Option.filter(Option.fromUndefinedOr(window.resetAt), (at) => at > now))
          }) })
          const due = Option.filter(hold, (row) => allowRefresh && phase === "send" && row.until <= now)
          const blocking = Option.filter(hold, (row) => {
            if (phase === "signed-out") return row.kind === "signin"
            return phase === "send" || row.until > now
          })
          const decision = { now, due, blocking, spent }
          if (Option.isSome(due) || Option.isSome(blocking) || spent.length > 0) return Effect.succeed(decision)
          return Effect.as(onAdmission, decision)
        })
        const view = yield* Effect.result(check(true))
        if (view._tag === "Failure") {
          if (phase === "send") return yield* view.failure
          return yield* ledger.withHolds(onAdmission)
        }
        let checked = view.success
        // Ordinary refusals expire. Sign-in and damaged rows instead make
        // appointments; reserve them durably before provider I/O.
        if (Option.isSome(checked.due)) {
          const forceSignIn = Option.filter(Option.some(true as const), () => Option.exists(checked.due, ({ kind }) => kind === "signin"))
          yield* readUsage(where, candidate, true, forceSignIn)
          checked = yield* check(false)
        }
        const hold = checked.blocking
        if (Option.isSome(hold) || checked.spent.length > 0) {
          const ends = [...Option.toArray(Option.map(hold, holdRecheckAt)), ...checked.spent]
          return yield* rejectActive(input, hold, checked.now, ends)
        }
      })

      /**
       * Reserve one request's share (`fleet.startCost`) of the room the account's claim gave back (resets.ts `Spend`),
       * then read every reservation on it back: a share that does not fit beside the others, this instance's or another's
       * on the host, is taken back and the request held. Written first and read after, so of two instances that race, a
       * share either sees the other's or is seen by it; a write that failed is not read back, and holds.
       */
      /**
       * The records every login's line is built from, as the fleet holds them (fleet-plans.ts): this host's resets
       * store (`own`), each peer's last report's records and whether that report is current, the two merged, and
       * which line is in force.
       */
      /** What this host sends its peers of its line records: its own claims, with their observations, and its own reservations. */
      const ownPlanRecords = Effect.map(resetsStore.read, (state): PlanRecords => FleetPlans.recordsOf(state))

      const lineRecords = (now: number, liveFleet: Option.Option<FleetModel.FleetState> = Option.none()) =>
        Effect.gen(function* () {
          const own = yield* resetsStore.read
          const fleet = yield* Option.match(liveFleet, { onNone: () => fleetStore.read, onSome: Effect.succeed })
          const known = peers.names.map((name): FleetPlans.PeerPlans => {
            const peer = Option.fromUndefinedOr(fleet.peers[name])
            return {
              name,
              records: Option.flatMap(peer, (held) => Option.flatMap(Option.fromUndefinedOr(held.report), (report) => Option.fromUndefinedOr(report.plans))),
              current: Option.exists(peer, (held) =>
                Option.isNone(Option.fromUndefinedOr(held.missed)) && Option.exists(Option.fromUndefinedOr(held.seenAt), (at) => now - at <= FleetPlans.PLANS_FRESH_MS)),
            }
          })
          return { own, peers: known, ...FleetPlans.fleetRecords(FleetPlans.recordsOf(own), known) }
        })

      const reserve = (where: Pooled, credentialID: string, sessionID: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          // The fleet's records: a claim's room is shared, its reservations on every host count (fleet-plans.ts).
          const line = yield* lineRecords(now)
          const before = { ...line.own, ...line.records }
          const refuse = (reason: string) => new RequestHeld({ sessionID, reason, reasonCode: "reset-room", retryAt: now + UNREAD_RETRY_MS })
          // The login's account and its pool's reset provider, and the claim whose room the request is admitted on.
          const found = Option.all([
            Option.fromUndefinedOr(config.resets?.[where.id]),
            Arr.findFirst(status(yield* SynchronizedRef.get(where.pool), now, rulesOf(where.id)), (item) => item.credentialID === credentialID),
          ]).pipe(
            Option.flatMap(([provider, account]) =>
              Option.fromUndefinedOr(ResetsModel.pacePlans(provider, [account], before.claims, now, before.spends, false, before.resets)[credentialID]).pipe(
                Option.flatMap((plan) => Option.fromUndefinedOr(plan.rebase)),
                Option.flatMap((rebase) => Option.fromUndefinedOr(rebase.key)),
                Option.map((claim) => ({ provider, account, claim })),
              ),
            ),
          )
          if (Option.isNone(found)) return yield* refuse("the room a claimed reset gave back on the chosen login could not be found to reserve on")
          const { provider, account, claim } = found.value
          spendSeq += 1
          const spend: ResetsModel.Spend = { id: `${fleetConfig.host}:${sessionID}:${now}:${spendSeq}`, claim, credentialID, at: now, cost: fleetConfig.startCost }
          yield* sendResets(ResetsModel.ReserveSpend.make({ spend }))
          const after = yield* lineRecords(now)
          if (ResetsModel.reservationHolds({ ...after.own, ...after.records }, provider, account, now, spend.id)) return
          yield* sendResets(ResetsModel.WithdrawSpend.make({ id: spend.id }))
          return yield* refuse("the room a claimed reset gave back on the chosen login is reserved by requests admitted meanwhile")
        })

      /**
       * The login a session's request of `kind` went out on: as this copy placed it, else as the ledger has it now. A
       * copy a restart closed may still place a request it was asked for before (its turn waited on a login's read) and
       * record its mark after this copy restored the ledger; its answer comes back here, and the mark still names it.
       */
      const answeredHere = (where: Pooled, sessionID: string, kind: RequestKind) =>
        Effect.gen(function* () {
          const own = answeredOn(yield* SynchronizedRef.get(where.pool), sessionID, kind)
          if (Option.isSome(own)) return own
          return answeredOn(restored(yield* ledger.restore(where.id)), sessionID, kind)
        })

      /** The unrecognised answers already logged, by pool and answer: each is logged once. */
      const unrecognised = new Set<string>()

      /**
       * The login refused the request's model (`Forbidden`): that model is held on that login alone, for
       * `MODEL_REFUSAL_MS`: the request fails over to another login, and with none left for the model the pool answers
       * in its own words, held until the first opens. An answer its provider does not recognise (`Unrecognised`) holds
       * nothing and is logged once, with its status and error type, the login by its hashed id: never its body, label
       * or token.
       */
      const refusedOther = Effect.fn("Pool.refusedOther")(function* (where: Pooled, input: RespondedInput, credentialID: string, forbidden: boolean) {
        const model = Option.fromUndefinedOr(input.model)
        const said = `a messages request of ${Option.getOrElse(model, () => "an unnamed model")} answered ${input.answered}`
        if (Option.isNone(model) || !forbidden) {
          const key = `${where.id}:${input.answered}`
          if (!unrecognised.has(key)) yield* Effect.logWarning(`pool: ${logAccount(credentialID)} on ${where.id}: ${said}, no refusal the pool knows: nothing held`)
          unrecognised.add(key)
          return Option.none<AccountsHeld>()
        }
        const refused = yield* apply(where.pool, where.id, RefuseRequest.make({
          credentialID, kind: "unauthorized", model: model.value, scope: "model", retryAfterMs: MODEL_REFUSAL_MS,
          cause: `${said}: the account refuses the model`,
        }))
        yield* logHolds(where, refused, `${said}: the account refuses the model`)
        return everyHeld(yield* SynchronizedRef.get(where.pool), input.sessionID, input.kind, yield* Clock.currentTimeMillis, model)
      })

      /**
       * The provider refuses the request's model from this host's region: one refusal marks the model for every login of
       * the pool (`RefuseRegion`), no login is held, and the request is refused at once in the pool's words, never held
       * to wait: no login or wait changes it. The mark lapses after a model hold's length; a lift by hand clears it.
       */
      const refusedRegion = Effect.fn("Pool.refusedRegion")(function* (where: Pooled, input: RespondedInput) {
        const model = Option.fromUndefinedOr(input.model)
        if (Option.isNone(model)) return Option.none<ModelUnavailable>()
        const marked = yield* apply(where.pool, where.id, RefuseRegion.make({ model: model.value, lastsMs: MODEL_REFUSAL_MS }))
        yield* Effect.forEach(marked.filter((event): event is RegionRefused => event._tag === "RegionRefused"), (event) =>
          Effect.logWarning(`pool: ${event.model} is unavailable from this host on ${where.id} (region), learned ${DateTime.formatIso(DateTime.makeUnsafe(event.mark.at))}, until ${DateTime.formatIso(DateTime.makeUnsafe(event.mark.until))}: a messages request answered ${input.answered}; ${regionWords(where.id, event.model)}`), { discard: true })
        const now = yield* Clock.currentTimeMillis
        return Option.map(regionOf(yield* SynchronizedRef.get(where.pool), model.value, now), (mark) =>
          new ModelUnavailable({ sessionID: input.sessionID, kind: input.kind, model: model.value, learnedAt: mark.at, until: mark.until }))
      })

      const responded = Effect.fn("Pool.responded")(function* (input: RespondedInput) {
        const where = pooled(input.providerID)
        if (where === undefined) return Option.none<AccountsHeld | ModelUnavailable>()
        if (Refusal.guards.Region(input.refusal)) return yield* refusedRegion(where, input)
        const answered = yield* Option.match(Option.fromUndefinedOr(input.credentialID), {
          onNone: () => answeredHere(where, input.sessionID, input.kind),
          onSome: (id) => Effect.succeed(Option.some(id)),
        })
        if (Option.isNone(answered)) return Option.none<AccountsHeld>()
        const credentialID = answered.value
        const limit = Refusal.match(input.refusal, {
          Limit: ({ scope }) => Option.some({ kind: "rate-limit" as const, scope }),
          SignIn: () => Option.some({ kind: "unauthorized" as const, scope: "account" as const }),
          Forbidden: () => Option.none(),
          Region: () => Option.none(),
          Unrecognised: () => Option.none(),
        })
        if (Option.isNone(limit)) return yield* refusedOther(where, input, credentialID, Refusal.guards.Forbidden(input.refusal))
        // The reading says for how long; without one (or with one that holds
        // nothing) the refusal holds the login for the default time.
        // What the line says of the refusal: the request, its model, the answer, the scope decided, the headers' names.
        const cause = [
          `a messages request of ${Option.getOrElse(Option.fromUndefinedOr(input.model), () => "an unnamed model")} answered ${input.answered}`,
          `scope ${limit.value.scope}`,
          `rate-limit headers [${Option.getOrElse(Option.fromUndefinedOr(input.rateLimitHeaders), () => []).join(", ")}]`,
        ].join(", ")
        yield* pull(where, credentialID, cause)
        const lasts = retryAfterMs(Option.fromUndefinedOr(input.retryAfter), yield* Clock.currentTimeMillis)
        const refused = yield* apply(where.pool, where.id, RefuseRequest.make({
          credentialID, kind: limit.value.kind, scope: limit.value.scope,
          ...Option.match(Option.fromUndefinedOr(input.model), { onNone: () => ({}), onSome: (model) => ({ model }) }),
          ...Option.match(lasts, { onNone: () => ({}), onSome: (retryAfterMs) => ({ retryAfterMs }) }),
          cause,
        }))
        yield* logHolds(where, refused, cause)
        return everyHeld(yield* SynchronizedRef.get(where.pool), input.sessionID, input.kind, yield* Clock.currentTimeMillis, Option.fromUndefinedOr(input.model))
      })

      const retry = Effect.fn("Pool.retry")(function* (input: { readonly providerID: string; readonly sessionID: string; readonly error?: string; readonly model?: string; readonly kind?: RequestKind }) {
        const where = pooled(input.providerID)
        if (where === undefined) return false
        // The login the failed request went out on: a compaction's own, which need not be where the session's last
        // turn went (fleet host, 2026-12-04: asked of the turn's login, a refused summary slept its retry-after). A
        // request placed before a restart is answered after it: the ledger's mark names its account.
        const answered = yield* answeredHere(where, input.sessionID, Option.getOrElse(Option.fromUndefinedOr(input.kind), (): RequestKind => "primary"))
        // A refused sign-in (401) on a login this copy cannot name (placed before a restart, its mark since pruned)
        // goes again, placed afresh: on a login not held, or else the pool refuses it in its own words (a sign-in to
        // make, when the first opens), never the provider's. Another refusal (429) stays the host's to retry: placed
        // afresh it could go out again on the login that just refused it.
        if (Option.isNone(answered)) return input.error === "Authentication"
        const credentialID = answered.value
        // Held for the request's model: the login's own hold, or one the provider put on that model there alone.
        const model = Option.fromUndefinedOr(input.model)
        const heldNow = Effect.gen(function* () {
          return heldFor(yield* SynchronizedRef.get(where.pool), credentialID, yield* Clock.currentTimeMillis, model)
        })
        // A refusal that never reached a response (a sign-in that failed before
        // the request went out) is only in the provider's reading.
        if (!(yield* heldNow)) yield* pull(where, credentialID)
        // A refusal whose response this copy never saw (it came back to the copy a restart closed) holds the login
        // here, as `responded` would have with no headers to scope it: the login. One `responded` saw is held
        // already, for its model or the login.
        const refusedKind = Option.fromNullishOr(REFUSED_KIND.get(input.error ?? ""))
        // A plain rate limit (`RateLimit`) with no headers marks no account window rejected: it holds nothing here.
        if (Option.isSome(refusedKind) && input.error !== "RateLimit" && !(yield* heldNow)) {
          const refused = yield* apply(where.pool, where.id, RefuseRequest.make({ credentialID, kind: refusedKind.value, cause: `the host reported ${input.error}` }))
          yield* logHolds(where, refused, `the host reported ${input.error}`)
        }
        return yield* heldNow
      })

      /**
       * One log line per hold a refusal set: the pool, the login by its hashed id (never a label, email, or token),
       * the model it holds (or every model), the kind, until when, and what the provider answered.
       */
      /** Every live hold of every pool, as the lift command lists them. */
      const heldRows = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const rows: Array<HeldRow> = []
        for (const where of every) {
          const state = yield* SynchronizedRef.get(where.pool)
          const shared = Option.getOrElse(yield* Effect.option(ledger.holds(where.id)), () => state.holds)
          for (const [credentialID, hold] of Object.entries(shared))
            if (liveHold(hold, now)) rows.push({ pool: where.id, account: logAccount(credentialID), kind: hold.kind, until: hold.until, ...Option.match(Option.fromUndefinedOr(hold.cause), { onNone: () => ({}), onSome: (cause) => ({ cause }) }), ...causeOnlyMark(hold.causeOnly) })
          for (const [credentialID, byModel] of Object.entries(state.modelHolds))
            for (const [model, hold] of Object.entries(byModel))
              if (hold.until > now) rows.push({ pool: where.id, account: logAccount(credentialID), model, kind: hold.kind, until: hold.until, ...Option.match(Option.fromUndefinedOr(hold.cause), { onNone: () => ({}), onSome: (cause) => ({ cause }) }), ...causeOnlyMark(hold.causeOnly) })
          for (const [model, mark] of Object.entries(state.regions))
            if (mark.until > now) rows.push({ pool: where.id, account: EVERY_LOGIN, model, kind: "region", until: mark.until, learned: mark.at, cause: "unavailable from this host's region" })
        }
        return rows
      })

      /**
       * Lift by hand: each named hold through the aggregate (`LiftHold`), so the ledger forgets it and this copy folds it,
       * one log line each unless `quiet` (another copy said it). A hold the aggregate will not lift is refused with why.
       */
      const lift = Effect.fn("Pool.lift")(function* (request: LiftRequest, quiet = false) {
        const lifted: Array<HeldRow> = []
        const refused: Array<LiftAnswer["refused"][number]> = []
        const found = Option.fromUndefinedOr(poolOf(PoolId.make(request.pool)))
        const asked = Option.getOrElse(Option.fromUndefinedOr(request.account), () => "every login")
        const modelField = Option.match(Option.fromUndefinedOr(request.model), { onNone: () => ({}), onSome: (model) => ({ model }) })
        if (Option.isNone(found)) return { lifted, refused: [{ pool: request.pool, account: asked, reason: "no such pool on this server" }] }
        const where = found.value
        const state = yield* SynchronizedRef.get(where.pool)
        const shared = Option.getOrElse(yield* Effect.option(ledger.holds(where.id)), () => state.holds)
        const known = Arr.dedupe([...state.credentials, ...Object.keys(shared), ...Object.keys(state.modelHolds)])
        const model = Option.fromUndefinedOr(request.model)
        const targets = Option.match(Option.fromUndefinedOr(request.account), {
          // No account: the model's hold on every login that has one.
          onNone: () => known.filter((credentialID) => Option.exists(model, (id) => Object.hasOwn(Option.getOrElse(Option.fromUndefinedOr(state.modelHolds[credentialID]), () => ({})), id))),
          onSome: (account) => known.filter((credentialID) => logAccount(credentialID) === account),
        })
        // No account and a model: its region mark too, which is on every login at once.
        const region = Option.filter(model, (id) => Option.isNone(Option.fromUndefinedOr(request.account)) && Object.hasOwn(state.regions, id))
        for (const id of Option.toArray(region)) {
          const outcome = yield* send(where.pool, where.id, LiftRegion.make({ model: id })).pipe(
            Effect.map((events) => events.filter((event): event is RegionLifted => event._tag === "RegionLifted")),
            Effect.catchTags({ NoAccount: Effect.die, AccountsHeld: Effect.die, ModelUnavailable: Effect.die }),
            Effect.result,
          )
          if (outcome._tag === "Failure") {
            refused.push({ pool: where.id, account: EVERY_LOGIN, model: id, reason: outcome.failure.reason })
            continue
          }
          for (const event of outcome.success) {
            lifted.push({ pool: where.id, account: EVERY_LOGIN, model: event.model, kind: "region", until: event.mark.until, learned: event.mark.at })
            if (!quiet)
              yield* Effect.logWarning(`pool: by hand: lifted the region mark on ${event.model} on ${where.id} (learned ${DateTime.formatIso(DateTime.makeUnsafe(event.mark.at))}, until ${DateTime.formatIso(DateTime.makeUnsafe(event.mark.until))}); the next request of it asks the provider again`)
          }
        }
        if (targets.length === 0 && Option.isSome(region)) return { lifted, refused }
        if (targets.length === 0)
          return { lifted, refused: [{ pool: request.pool, account: asked, ...modelField, reason: Option.match(Option.fromUndefinedOr(request.account), { onNone: () => "no login of the pool holds that model", onSome: () => "no login of the pool is that account" }) }] }
        for (const credentialID of targets) {
          const command = LiftHold.make({ credentialID, ...modelField })
          const account = logAccount(credentialID)
          const outcome = yield* send(where.pool, where.id, command).pipe(
            Effect.map((events) => events.filter((event): event is HoldLifted => event._tag === "HoldLifted")),
            Effect.catchTags({ NoAccount: Effect.die, AccountsHeld: Effect.die, ModelUnavailable: Effect.die }),
            Effect.result,
          )
          if (outcome._tag === "Failure") {
            const notLifted: NotLifted = outcome.failure
            refused.push({ pool: where.id, account, ...modelField, reason: notLifted.reason })
            continue
          }
          for (const event of outcome.success) {
            const row: HeldRow = { pool: where.id, account, ...Option.match(Option.fromUndefinedOr(event.model), { onNone: () => ({}), onSome: (id) => ({ model: id }) }), kind: event.hold.kind, until: event.hold.until, ...Option.match(Option.fromUndefinedOr(event.hold.cause), { onNone: () => ({}), onSome: (cause) => ({ cause }) }), ...causeOnlyMark(event.hold.causeOnly) }
            lifted.push(row)
            const whose = Option.getOrElse(Option.fromUndefinedOr(row.model), () => "own")
            if (!quiet)
              yield* Effect.logWarning(`pool: by hand: lifted ${account}'s ${whose} hold on ${where.id} (${shownKind(row)}, until ${DateTime.formatIso(DateTime.makeUnsafe(row.until))}); the login is not trusted: the next refusal or reading holds it again`)
          }
        }
        return { lifted, refused }
      })

      const logHolds = (where: Pooled, events: ReadonlyArray<PoolEvent>, cause: string) =>
        Effect.forEach(events, (event) => {
          const held = Match.value(event).pipe(
            Match.tag("RequestRefused", ({ credentialID, hold }) => Option.some({ credentialID, hold, what: "every model" })),
            Match.tag("ModelRefused", ({ credentialID, hold, model }) => Option.some({ credentialID, hold, what: `${model} alone` })),
            Match.tag("ReadingTaken", ({ credentialID, hold }) =>
              Option.map(Option.fromUndefinedOr(hold), (hold) => ({ credentialID, hold, what: "every model" }))),
            Match.orElse(() => Option.none()),
          )
          return Option.match(held, {
            onNone: () => Effect.void,
            onSome: ({ credentialID, hold, what }) =>
              Effect.logWarning(`pool: held ${logAccount(credentialID)} on ${where.id} for ${what} (${shownKind(hold)}) until ${DateTime.formatIso(DateTime.makeUnsafe(hold.until))}: ${cause}`),
          })
        }, { discard: true })

      /**
       * The sessions busy on this host, by id: the provider of the newest step
       * each started and when. A session is busy from a step's start until it
       * goes idle; one not heard of for BUSY_MS lost its idle event and runs
       * no more. Kept in memory: after a restart a session counts again at its
       * next step. Every copy of the plugin on the host hears every session's
       * events, so each holds the host's whole.
       */
      const busySessions = new Map<string, { readonly providerID: string; readonly at: number }>()

      /**
       * The sessions whose newest step in the last BUSY_MS went out on a provider no pool here paces (neither `providers`
       * nor `paced` names it; only a session's own step counts, a gated provider's start is its own row's), by id: a push's status names each such provider, so
       * a model in use with no pool to hold it at its limits is said in words, not left out.
       */
      const unpacedSteps = new Map<string, { readonly providerID: string; readonly at: number }>()

      const stepStarted = (sessionID: string, providerID: string, from?: "session") =>
        Effect.map(Clock.currentTimeMillis, (at) => {
          busySessions.set(sessionID, { providerID, at })
          if (from === "session" && Option.isNone(Option.fromUndefinedOr(measuredBy(config, providerID)))) unpacedSteps.set(sessionID, { providerID, at })
          else unpacedSteps.delete(sessionID)
        })

      /** Each provider no pool here paces, with the sessions that ran on it in the last BUSY_MS. */
      const unpacedNow = (now: number): ReadonlyArray<PushModel.UnpacedProvider> => {
        const sessions = new Map<string, number>()
        for (const [sessionID, entry] of unpacedSteps) {
          if (entry.at <= now - BUSY_MS) unpacedSteps.delete(sessionID)
          else sessions.set(entry.providerID, Option.getOrElse(Option.fromUndefinedOr(sessions.get(entry.providerID)), () => 0) + 1)
        }
        return Arr.sortWith([...sessions], ([providerID]) => providerID, Order.String).map(([providerID, count]) => ({ providerID, sessions: count }))
      }

      /** The provider of each session busy on this host now. */
      const busyNow = (now: number): ReadonlyArray<string> => {
        for (const [sessionID, entry] of busySessions) if (entry.at <= now - BUSY_MS) busySessions.delete(sessionID)
        return [...busySessions.values()].map((entry) => entry.providerID)
      }

      const endForce = (sessionID: string) => sendFleet(FleetModel.EndForce.make({ sessionID })).pipe(Effect.asVoid)
      const release = (sessionID: string, goesOn = false) =>
        Effect.gen(function* () {
          busySessions.delete(sessionID)
          const messages = new Set<string>()
          for (const { id } of every) for (const step of yield* ledger.steps(id)) {
            if (step.sessionID === sessionID) Option.match(Option.fromUndefinedOr(step.messageID), { onNone: () => {}, onSome: (id) => { messages.add(id) } })
          }
          if (messages.size > 0) yield* sendFleet(FleetModel.CompleteWork.make({ sessionID, messageIDs: [...messages] }))
          // A forced run ends with its run: a later round is forced only when its own start is. A turn the pool's own
          // hold ended, or that waits on its own background work, is the same run when it resumes: its force stays.
          if (!goesOn) yield* endForce(sessionID)
          yield* Effect.forEach(every, ({ id, pool }) => apply(pool, id, ReleaseRun.make({ sessionID })), { discard: true })
        })

      /** The pool that placed the session's newest request, if any did. */
      const newest = Effect.fn("Pool.newest")(function* (sessionID: string) {
        let latest: { readonly where: Pooled; readonly at: number } | undefined
        for (const where of every) {
          const at = lastPlacedAt(yield* SynchronizedRef.get(where.pool), sessionID) ?? -1
          if (latest === undefined || at > latest.at) latest = { where, at }
        }
        return latest === undefined || latest.at < 0 ? undefined : latest.where
      })

      /**
       * A step's tokens in the limit tally, on the account it went out on: the
       * session's primary placement in a placed pool, the login the host named
       * in a pool only paced. Nothing without a message to key it by.
       */
      const tallyStep = Effect.fn("Pool.tallyStep")(function* (sessionID: string, messageID: string, usage: StepUsage) {
        const at = yield* Clock.currentTimeMillis
        const placed = pooled(usage.providerID)
        const id = placed?.id ?? measuredBy(config, usage.providerID)
        const credentialID =
          placed === undefined ? usage.credentialID : placedOn(yield* SynchronizedRef.get(placed.pool), sessionID, "primary")
        if (id === undefined || credentialID === undefined) return
        yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(limits)), (tally) => tally.use(messageID, { at, pool: id, credentialID, model: usage.model, tokens: usage.tokens }), { discard: true })
        yield* keepSpend(messageID, id, credentialID, at, usage)
      })

      /**
       * The same step as a spend in the kept tokens, under the same message, on
       * the same login, with the tokens its provider reports (a kind it does not
       * report is 0): the same request kept again, by a retry, a replay or
       * another copy, is one. A pool whose integration no provider answers keeps
       * none, and the store failing loses the spend, never the step.
       */
      const keepSpend = (messageID: string, pool: PoolId, credentialID: string, at: number, usage: StepUsage) =>
        Effect.forEach(
          Option.toArray(Option.all({
            store: spends,
            provider: Arr.findFirst(PROVIDERS, (provider) => provider.integrations.includes(pool)),
            id: Option.liftPredicate(messageID, (each) => each !== ""),
            account: Option.liftPredicate(credentialID, (each) => each !== ""),
          })),
          ({ store, provider, id, account }) =>
            Effect.ignore(store.record([{ id, provider: provider.id, account: AccountId.make(account), family: familyOf(PROVIDERS, usage.model), at, tokens: reported(provider, usage.tokens) }])),
          { discard: true },
        )

      const stepEnded = Effect.fn("Pool.stepEnded")(function* (sessionID: string, cost: number, messageID?: string, usage?: StepUsage) {
        if (messageID !== undefined && usage !== undefined) yield* tallyStep(sessionID, messageID, usage)
        // A forced run's step counts its tokens on its pool's day (fleet.ts `CountForced`; a step on another pool counts none).
        for (const spent of Option.toArray(Option.fromUndefinedOr(usage))) {
          const pool = Option.fromUndefinedOr(measuredBy(config, spent.providerID))
          const { input, output, cacheRead, cacheWrite } = spent.tokens
          if (Option.isSome(pool)) yield* sendFleet(FleetModel.CountForced.make({ sessionID, pool: pool.value, tokens: input + output + cacheRead + cacheWrite }))
        }
        // The prompt the step sent: what the session's size is judged by (accounts.ts `requestCache`).
        const prompt = Option.match(Option.fromUndefinedOr(usage), {
          onNone: () => ({}),
          onSome: ({ tokens }) => ({ promptTokens: promptSize(tokens) }),
        })
        // The step's event names no model: it belongs to the pool that placed the session's newest request.
        const where = yield* newest(sessionID)
        if (where === undefined) {
          const named = Option.fromUndefinedOr(usage).pipe(Option.flatMap((usage) => Option.map(Option.fromUndefinedOr(usage.credentialID), (credentialID) => ({ usage, credentialID }))))
          if (Option.isNone(named)) return
          const measured = Option.fromUndefinedOr(poolOf(measuredBy(config, named.value.usage.providerID)))
          if (Option.isNone(measured)) return
          const refreshed = yield* refresh(measured.value, false).pipe(Effect.option)
          if (Option.isNone(refreshed)) return
          yield* apply(measured.value.pool, measured.value.id, RecordStep.make({
            sessionID, cost, credentialID: named.value.credentialID, ...prompt,
            ...Option.match(Option.fromUndefinedOr(messageID), { onNone: () => ({}), onSome: (messageID) => ({ messageID }) }),
          }))
          return
        }
        yield* apply(where.pool, where.id, RecordStep.make({ sessionID, cost, ...prompt, ...(messageID === undefined ? {} : { messageID }) }))
      })

      const keepWarmSpent = Effect.fn("Pool.keepWarmSpent")(function* (sessionID: string, cost: number, login: Option.Option<string>) {
        // The run may have ended with its turn: the login is named, so the step is not lost with it.
        const step = RecordStep.make({ sessionID, cost, keepWarm: true, ...Option.match(login, { onNone: () => ({}), onSome: (credentialID) => ({ credentialID }) }) })
        for (const where of Option.toArray(Option.fromUndefinedOr(yield* newest(sessionID)))) yield* apply(where.pool, where.id, step)
      })

      /**
       * Where each account with kept tokens stands in each of its provider's
       * metered windows, as Worth answers it now: none without the stores, or
       * when they cannot be read.
       */
      const standings = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const ofProvider = (kept: SpendStore["Service"], rated: Worth["Service"], provider: ProviderId, windows: ReadonlyArray<WindowKey>) =>
          Effect.flatMap(kept.accounts(provider, now - USAGE_RETAIN_MS), (accounts) => {
            return Effect.map(rated.standings(provider, accounts, windows, now), (byAccount) =>
              accounts.map((account): AccountStanding => ({ provider, account, windows: Option.getOrElse(Option.fromUndefinedOr(byAccount[account]), () => []) })),
            )
          })
        return yield* Effect.forEach(Option.toArray(Option.all({ kept: spends, rated: worth })), ({ kept, rated }) =>
          Effect.map(Effect.forEach(PROVIDERS, (provider) => ofProvider(kept, rated, provider.id, provider.windows)), (each) => each.flat()),
        )
      }).pipe(
        Effect.map(Arr.head),
        Effect.orElseSucceed(() => Option.none<ReadonlyArray<AccountStanding>>()),
      )

      /**
       * Why the launch forecast prices starts by the limit tally, said once in the limits' answer: Worth prices them
       * over the kept spends (opencode/limits.ts), and the tally only where this host keeps none or they cannot be read.
       */
      const tallyPrices = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        return yield* Option.match(Option.all({ kept: spends, rated: worth }), {
          onNone: () => Effect.succeed(Option.some("this host keeps no spends for Worth to price them by")),
          onSome: ({ kept }) =>
            Effect.forEach(PROVIDERS, (provider) => kept.since(provider.id, now), { discard: true }).pipe(
              Effect.as(Option.none<string>()),
              Effect.catchTag("UsageStoreUnavailable", (error) => Effect.succeed(Option.some(`the kept spends cannot be read (${error.message})`))),
            ),
        })
      })

      const limitsAnswer = Effect.gen(function* () {
        const shown = Option.match(yield* standings, { onNone: () => ({}), onSome: (each) => ({ worth: worthLine(each) }) })
        if (limits === undefined) return shown
        const tally = yield* limits.tally
        const line = limitsLine(tally)
        const forecast = Option.match(yield* tallyPrices, { onNone: () => ({}), onSome: (why) => ({ forecast: `the launch forecast prices starts by this tally: ${why}` }) })
        return { tally, ...(line === undefined ? {} : { line }), ...shown, ...forecast } satisfies LimitsAnswer
      }).pipe(Effect.withSpan("Pool.limits"))

      const sessionLogins = Effect.fn("Pool.logins")(function* (query: LoginsQuery) {
        const steps: Array<StepLogin & { readonly at: number }> = []
        for (const { id, pool } of every)
          for (const step of (yield* SynchronizedRef.get(pool)).steps)
            if (step.sessionID === query.sessionID && step.messageID !== undefined)
              steps.push({ pool: id, messageID: step.messageID, credentialID: step.credentialID, at: step.at })
        return {
          steps: steps.sort((left, right) => left.at - right.at).map(({ at: _at, ...step }) => step),
        } satisfies SessionLogins
      })

      const session = Effect.fn("Pool.session")(function* (query: SessionQuery) {
        const where = query.providerID === undefined ? yield* newest(query.sessionID) : pooled(query.providerID)
        if (where === undefined) return {}
        const found = sessionAccount(yield* SynchronizedRef.get(where.pool), query.sessionID, yield* Clock.currentTimeMillis, rulesOf(where.id))
        if (found === undefined) return {}
        return { account: { pool: where.id, label: yield* logins.label(where.id, found.credentialID), ...found } }
      })

      const follow = Effect.forEach(
        every,
        (where) => quota.readings(where.id).pipe(Stream.runForEach(({ credentialID, reading }) => take(where, credentialID, reading))),
        { concurrency: "unbounded", discard: true },
      )

      const sweep = Effect.forEach(
        every,
        (where) =>
          Effect.gen(function* () {
            const listed = yield* Effect.option(refresh(where, true))
            // On a successful listing, the sweep's existing prune also
            // cleans up late retired rows; don't scan a second time in refresh.
            const state = yield* SynchronizedRef.get(where.pool)
            yield* apply(where.pool, where.id, PruneLedger.make(Option.match(listed, {
              onNone: () => ({}), onSome: () => ({ listed: [...state.credentials] }),
            })))
            const { credentials, holds } = yield* SynchronizedRef.get(where.pool)
            for (const credentialID of credentials) yield* readUsage(where, credentialID, holds[credentialID]?.kind === "record-unreadable")
          }),
        { discard: true },
      ).pipe(
        // The fresh readings close and count the tally's rows.
        Effect.andThen(limits?.flush ?? Effect.void),
        // The fresh readings may lift a hold (a question withdrawn) or let a credit expire unused (a claim due).
        Effect.andThen(Effect.suspend(() => reviewResets)),
        // The pushes end by their time or their run, and the queued work may need one.
        Effect.andThen(Effect.suspend(() => reviewPushes)),
        Effect.withSpan("Pool.sweep"),
      )

      /** Have the Fleet aggregate decide a command against the host's fleet, and record what it decides. */
      const sendFleet = (command: FleetModel.Command) =>
        Effect.gen(function* () {
          const state = yield* fleetStore.read
          const events = yield* FleetModel.Fleet.decide(state, command, yield* Clock.currentTimeMillis)
          if (events.length > 0) yield* fleetStore.record(events, fold(FleetModel.Fleet, events, state))
          return events
        }).pipe(fleetStore.withState)

      // ── Resets ──

      /** Have the Resets aggregate decide a command against the host's state, and record what it decides. */
      const sendResets = (command: ResetsModel.Command) =>
        Effect.gen(function* () {
          const read = (command: ResetsModel.Command) => {
            if (command._tag === "ObserveClaim") return Effect.map(resetsStore.claims, (claims) => ({ ...ResetsModel.Resets.initial, claims }))
            return resetsStore.read
          }
          const state = yield* read(command)
          const events = yield* ResetsModel.Resets.decide(state, command, yield* Clock.currentTimeMillis)
          if (events.length > 0) yield* resetsStore.record(events, fold(ResetsModel.Resets, events, state))
          return events
        }).pipe(leases.resetLedgerLock.withPermits(1))

      /**
       * The session of the newest start that asked each pool's pace, held or
       * not, in this instance: where a notice is told when no
       * held start names one. Kept in memory: a restart forgets it, and the
       * next start names one again.
       */
      const askers = new Map<string, { readonly at: number; readonly sessionID: string }>()

      /**
       * Each account's readings of the last BURN_MS, oldest first, by pool and
       * credential: what its burn is measured over (burn.ts). Kept in memory:
       * a restart forgets them, and the burn is the period's average until
       * two readings far enough apart are in hand again.
       */
      const samples = new Map<string, ReadonlyArray<Burn.Sample>>()

      /** Every pool whose resets are worked, as the review reads it: its accounts now, each with its label and burn, and the agents running on it. */
      const resetViews = Effect.gen(function* () {
        const views: Array<ResetsModel.PoolView> = []
        const now = yield* Clock.currentTimeMillis
        const tally = limits === undefined ? undefined : yield* limits.tally
        const fleet = yield* fleetStore.read
        const running = FleetModel.running(fleet, busyNow(now), now)
        for (const [id, provider] of Object.entries(config.resets ?? {})) {
          const where = poolOf(PoolId.make(id))
          if (where === undefined) continue
          const accounts = status(yield* SynchronizedRef.get(where.pool), now, rulesOf(where.id))
          const labels: Record<string, string> = {}
          const burns: Record<string, Readonly<Record<string, number>>> = {}
          const averaged: Record<string, ReadonlyArray<string>> = {}
          for (const account of accounts) {
            labels[account.credentialID] = yield* logins.label(where.id, account.credentialID)
            const key = `${id}/${account.credentialID}`
            const kept = Burn.remember(samples.get(key) ?? [], Option.fromUndefinedOr(account.reading), now)
            samples.set(key, kept)
            burns[account.credentialID] = Burn.burnsOf(kept, now)
            averaged[account.credentialID] = Burn.averagedOf(kept)
          }
          views.push({
            id,
            provider,
            accounts,
            labels,
            ...(tally === undefined ? {} : { ratios: weeklyRatios(tally, id) }),
            burns,
            averaged,
            // The fleet's agents on the pool: every session busy now on a provider it paces, on any host.
            running: running.busy.filter((providerID) => measuredBy(config, providerID) === id).length,
            hosts: running.hosts,
          })
        }
        return views
      })

      /** The pools paced here that hold no reset, with their accounts' meters, for a push's plan. */
      const unresetViews = (untracked: ReadonlySet<string>) => Effect.gen(function* () {
        const views: Array<PushModel.UnresetPool> = []
        const now = yield* Clock.currentTimeMillis
        for (const id of new Set(Object.values(config.paced ?? {}))) {
          const where = Option.fromUndefinedOr(poolOf(id))
          if (Option.isNone(where) || Object.hasOwn(config.resets ?? {}, id) || placedPools.has(id)) continue
          const state = yield* SynchronizedRef.get(where.value.pool)
          // The month's burn, measured over the readings kept as the reset pools' are (burn.ts); none when they measure none.
          const burnOf = (credentialID: string) => {
            const key = `${id}/${credentialID}`
            const kept = Burn.remember(samples.get(key) ?? [], Option.fromUndefinedOr(state.readings[credentialID]), now)
            samples.set(key, kept)
            return Option.filter(Option.fromUndefinedOr(Burn.burnsOf(kept, now)[MONTH_WINDOW]), () => !Burn.averagedOf(kept).includes(MONTH_WINDOW))
          }
          views.push({
            id, credentials: state.credentials, signIn: Option.getOrElse(Option.map(Option.fromUndefinedOr(config.signInOf), (named) => named(id)), () => id), untracked: untracked.has(id),
            accounts: state.credentials.map((credentialID) => {
              const burn = burnOf(credentialID)
              return (state.readings[credentialID]?.windows ?? []).map(({ name, utilization, resetAt }) => ({
                name, utilization,
                ...Option.match(Option.fromUndefinedOr(resetAt), { onNone: () => ({}), onSome: (at) => ({ resetAt: at }) }),
                ...Option.match(Option.filter(burn, () => name === MONTH_WINDOW), { onNone: () => ({}), onSome: (each) => ({ burn: each }) }),
              }))
            }),
          })
        }
        return views
      })

      /** Each account's spend-evenly line moved by the resets it claimed and observed (resets.ts `pacePlans`), for a pool whose resets are worked. */
      const plansOf = Effect.fn("Pool.plansOf")(function* (
        id: string, accounts: ReadonlyArray<AccountStatus>, now: number, liveFleet: Option.Option<FleetModel.FleetState> = Option.none(),
      ) {
        const provider = resetProvider(id)
        if (Option.isNone(provider)) return {}
        const { own, peers: known } = yield* lineRecords(now, liveFleet)
        return FleetPlans.fleetPlans(provider.value, accounts, FleetPlans.recordsOf(own), known, now, config.autoClaims !== false, own.resets).plans
      })

      const windowsText = (windows: ReadonlyArray<{ readonly name: string; readonly utilization: number; readonly resetAt?: number }> | undefined) =>
        (windows ?? [])
          .filter((window) => window.name === "5h" || window.name === "7d")
          .map((window) => `${window.name} ${usedOf(window.utilization)}${window.resetAt === undefined ? "" : ` (resets ${new Date(window.resetAt).toISOString()})`}`)
          .join(", ")

      const leaseMs = fleetConfig.leaseMs ?? Lease.LEASE_MS
      const leaseWaitMs = fleetConfig.leaseWaitMs ?? Lease.LEASE_WAIT_MS

      /**
       * The account as read for the check before a claim, and whether the
       * claim is still worth sending on it (`staleReason`). With `reuse` (the
       * check before the fleet's lease) a reading the sweep took moments ago
       * stands for the read (`reusableReading`); else the account is read
       * now. A read with no reading fails with why (`UsageUnread`), and is logged.
       */
      const judge = (where: Pooled, reset: ResetsModel.Reset, reuse: boolean): Effect.Effect<Result.Result<{ readonly fresh: QuotaReading; readonly why: string | undefined }, UsageUnread>> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const state = yield* resetsStore.read
          const held = Arr.findFirst(status(yield* SynchronizedRef.get(where.pool), now, rulesOf(where.id)), (item) => item.credentialID === reset.credentialID)
          const kept = Option.flatMap(Option.filter(held, () => reuse), (account) => ResetsModel.reusableReading(state, reset, account, now))
          const read: UsageRead = yield* Option.match(kept, { onSome: (reading) => Effect.succeed(Result.succeed(reading)), onNone: () => quota.usage(where.id, reset.credentialID) })
          if (Result.isFailure(read)) {
            yield* unreadLogged(where, reset.credentialID, read.failure)
            return Result.fail(read.failure)
          }
          const fresh = read.success
          if (Option.isNone(kept)) yield* take(where, reset.credentialID, fresh)
          const at = yield* Clock.currentTimeMillis
          const view = (yield* resetViews).find((item) => item.id === reset.pool)
          const account = status(yield* SynchronizedRef.get(where.pool), at, rulesOf(where.id)).find((item) => item.credentialID === reset.credentialID)
          const why =
            view === undefined || account === undefined
              ? "the account is no longer in the pool"
              : ResetsModel.staleReason(view, { ...account, reading: fresh }, reset, at)
          return Result.succeed({ fresh, why })
        })

      const settles = (answer: ClaimAnswer, before: ReadonlyArray<QuotaWindow>, lease: Option.Option<string>): Sent =>
        SentClaim.make({ answer, before, ...Option.match(lease, { onNone: () => ({}), onSome: (lease) => ({ lease }) }) })
      const unsent = (why: ResetsModel.UnsentWhy, message: string, lease = Option.none<string>(), unread = Option.none<UsageUnread>()): Sent =>
        UnsentClaim.make({
          why,
          message: `${message}${Option.match(lease, { onNone: () => "", onSome: (lease) => `; ${lease}` })}`,
          ...Option.match(unread, { onNone: () => ({}), onSome: (unread) => ({ unread }) }),
        })
      const notRead = (unread: UsageUnread, lease = Option.none<string>()) =>
        unsent("unread", `not sent: the account could not be read just before the claim (${ResetsModel.unreadText(unread)})`, lease, Option.some(unread))

      /**
       * Send a claim under the provider's claim lock and the fleet's lease
       * for the provider (lease.ts): judge it on the account read now, ask
       * every peer for the lease (each for at most `leaseWaitMs`), and go on
       * only as `verdict` allows: every peer granted, or a push approved it
       * and no peer that answered refused. A claim the pool decided on its own
       * with a peer unreachable is not sent: `unreachable`.
       * Then hold the lease (held, it refuses every peer's ask until it is
       * finished here), read the account again right before the send, and
       * send only when that reading still finds the claim worth it: a reading
       * taken after every grant, so after each peer judged on its own clock
       * that the claims it knew of settled. The lease is released to the peers that
       * granted it, with the claim's time whenever one was sent.
       * Not sent (`unsent`): the account unread, backed off (a peer refused),
       * a peer unreachable, each to go again later by its cause; no longer
       * worth it (`stale`), settled.
       */
      const sendClaim = (where: Pooled, reset: ResetsModel.Reset): Effect.Effect<Sent> =>
        leases.lock(reset.provider).withPermits(1)(
          Effect.gen(function* () {
            const judged = yield* judge(where, reset, true)
            if (Result.isFailure(judged)) return notRead(judged.failure)
            const first = judged.success
            if (first.why !== undefined) return unsent("stale", `not sent: ${first.why}`)
            const host = fleetConfig.host
            const requestedAt = yield* Clock.currentTimeMillis
            const ask = {
              id: `${host}:${reset.requestID}:${requestedAt}`,
              provider: reset.provider,
              grants: ResetsModel.grantsOf({ reading: first.fresh }),
              readAt: first.fresh.at,
              requestedAt,
              holdMs: leaseMs,
            }
            // A claim this host sent on the account less than SETTLE_MS ago by its clock, a restart ago too: a reading may not show it yet.
            const out = ResetsModel.claimOut(yield* resetsStore.read, reset.provider, requestedAt, reset.credentialID)
            if (out !== undefined) return unsent("backed-off", `backed off: ${out}`)
            const busy = yield* leases.begin(host, ask)
            if (busy !== undefined) return unsent("backed-off", `backed off: ${busy}`)
            let claimedAt: number | undefined
            let granted: ReadonlyArray<string> = []
            // However this ends (an answer, a refusal, an interruption), the lease ends here and with every peer that granted it.
            const release = Effect.suspend(() =>
              Effect.andThen(
                leases.finish(ask.id),
                Effect.forEach(
                  granted,
                  (peer) =>
                    peers
                      .lease(peer, Lease.LeaseRelease.make({ host, id: ask.id, provider: ask.provider, grants: ask.grants, ...(claimedAt === undefined ? {} : { claimedAt }) }))
                      .pipe(Effect.timeout(leaseWaitMs), Effect.ignore),
                  { concurrency: "unbounded", discard: true },
                ),
              ),
            )
            return yield* Effect.gen(function* () {
              const answers = yield* Effect.forEach(
                peers.names,
                (peer) =>
                  peers.lease(peer, Lease.LeaseAsk.make({ host, ...ask })).pipe(
                    Effect.timeout(leaseWaitMs),
                    Effect.option,
                    Effect.map((answer) => ({ peer, answer: Option.getOrUndefined(answer) })),
                  ),
                { concurrency: "unbounded" },
              )
              granted = answers.flatMap((item) => (item.answer?.granted === true ? [item.peer] : []))
              const verdict = Lease.verdict(answers, reset.yes === true)
              if (verdict._tag === "refused") return unsent("backed-off", `backed off: ${verdict.reasons.join("; ")}`)
              // A peer that cannot be reached may be claiming too: the claim is not sent, and goes again later.
              if (verdict._tag === "unreachable") return unsent("unreachable", `not sent: no agreement, ${verdict.peers.join(", ")} unreachable`)
              const lease = Option.fromUndefinedOr(
                verdict.passedOver.length > 0
                  ? `the owner's yes; ${verdict.passedOver.join(", ")} unreachable${verdict.granted.length === 0 ? "" : `; granted by ${verdict.granted.join(", ")}`}`
                  : verdict.granted.length === 0
                    ? undefined
                    : `granted by ${verdict.granted.join(", ")}`,
              )
              if (!(yield* leases.hold(ask.id))) return unsent("backed-off", "backed off: the lease ended or went to a peer that asked first", lease)
              // Right before the send: a claim made meanwhile, from any pool or host, shows in the account read again, never a reading kept.
              const rejudged = yield* judge(where, reset, false)
              if (Result.isFailure(rejudged)) return notRead(rejudged.failure, lease)
              const second = rejudged.success
              if (second.why !== undefined) return unsent("stale", `not sent: ${second.why}`, lease)
              claimedAt = yield* Clock.currentTimeMillis
              yield* sendResets(ResetsModel.NoteSend.make({ key: reset.key }))
              const answer = yield* quota.claim(where.id, { credentialID: reset.credentialID, creditID: reset.creditID, requestID: reset.requestID })
              claimedAt = yield* Clock.currentTimeMillis
              return settles(answer, second.fresh.windows, lease)
            }).pipe(Effect.ensuring(release))
          }),
        )

      /**
       * Send a claim the aggregate decided (`sendClaim`), then read the account's
       * usage again, record the outcome with the windows before and after and
       * how the fleet agreed to it, and log what it did to them: whether the
       * weekly reset moved answers what a policy that keeps it does to the week. A
       * claim not sent (`unsent`) is recorded as what it was, not a claim:
       * no record among the claims, no attempt spent, no read after it; it
       * goes again by its cause (`SettleUnsent`), unless it no longer pays.
       */
      const claim = Effect.fn("Pool.claim")(function* (reset: ResetsModel.Reset) {
        const where = poolOf(PoolId.make(reset.pool))
        if (where === undefined) return
        const sent = yield* sendClaim(where, reset)
        if (sent._tag === "unsent") {
          const cause = Option.match(Option.fromUndefinedOr(sent.unread), { onNone: () => ({}), onSome: ({ _tag: _unread, ...unread }) => unread })
          const held = yield* sendResets(ResetsModel.SettleUnsent.make({ key: reset.key, why: sent.why, message: sent.message, ...cause }))
          const retryAt = Arr.findFirst(held, (event): event is ResetsModel.ClaimUnsent => event._tag === "ClaimUnsent").pipe(Option.flatMap((event) => Option.fromUndefinedOr(event.retryAt)))
          const again = Option.match(retryAt, { onNone: () => "", onSome: (at) => `; tries again after ${DateTime.formatIso(DateTime.makeUnsafe(at))}` })
          const scrubbed = yield* scrubPoolLog([where], sent.message, [{ credentialID: reset.credentialID, label: reset.label }])
          const line = `pool resets: did not send a ${reset.provider} reset claim on ${logAccount(reset.credentialID)} (${reset.why}): ${scrubbed}${again}`
          yield* Match.value(sent.why).pipe(Match.when("unread", () => Effect.logWarning(line)), Match.orElse(() => Effect.logInfo(line)))
          return
        }
        const { answer, before, lease } = sent
        // A claim that emptied the windows frees the account; the reading taken next holds it again if a window is still spent.
        if (answer.outcome === "reset")
          yield* apply(where.pool, where.id, ClearHold.make({ credentialID: reset.credentialID }))
        const afterRead = yield* quota.usage(where.id, reset.credentialID)
        yield* tellRead(where.id, reset.credentialID, afterRead)
        const after = Result.getOrUndefined(afterRead)
        yield* take(where, reset.credentialID, after)
        const settled = yield* sendResets(
          ResetsModel.SettleClaim.make({
            key: reset.key,
            outcome: answer.outcome,
            ...(answer.message === undefined ? {} : { message: answer.message }),
            before,
            ...(after === undefined ? {} : { after: after.windows }),
            ...(lease === undefined ? {} : { lease }),
          }),
        )
        const record = settled.flatMap((event) => (event._tag === "ClaimSettled" ? [event.claim] : []))[0]
        const settledLine = yield* scrubPoolLog(
          [where],
          `pool resets: claimed a ${reset.provider} reset on ${logAccount(reset.credentialID)} (${reset.why}): ${answer.outcome}${answer.message === undefined ? "" : ` (${answer.message})`}; ` +
            `before ${windowsText(before) || "unread"}; after ${windowsText(after?.windows) || "unread"}; the weekly reset ${record?.weekly ?? "unread"}${lease === undefined ? "" : `; ${lease}`}`,
          [{ credentialID: reset.credentialID, label: reset.label }],
        )
        yield* Effect.logInfo(settledLine)
        // What the settling decided beside the record (the owner told of a claim made on its own) is carried out too.
        yield* carry(settled.filter((event) => event._tag === "OwnerTold"))
      })

      /**
       * A peer's lease message: an ask is refused while a claim this host sent
       * (its store keeps it across a restart) is less than SETTLE_MS old by
       * this host's clock, else the table answers. The asker's times are
       * never compared with this host's: clocks differ.
       */
      const lease = (message: LeaseMessage): Effect.Effect<LeaseAnswer> =>
        message._tag === "Release"
          ? Effect.as(leases.release(message), { granted: true })
          : Effect.gen(function* () {
              const out = ResetsModel.claimOut(yield* resetsStore.read, message.provider, yield* Clock.currentTimeMillis)
              return out === undefined ? yield* leases.answer(fleetConfig.host, message) : { granted: false, reason: out }
            })

      /** Scrub known login labels, store slot ids, and emails out of a free-form string before logging it. */
      const scrubPoolLog = (
        pools: ReadonlyArray<Pooled>,
        text: string,
        extra: ReadonlyArray<LogAccountEntry> = [],
      ): Effect.Effect<string> =>
        Effect.gen(function* () {
          const entries = yield* Effect.forEach(pools, (where) =>
            SynchronizedRef.get(where.pool).pipe(
              Effect.flatMap((state) =>
                Effect.forEach(state.credentials, (credentialID) =>
                  Effect.map(logins.label(where.id, credentialID), (label): LogAccountEntry => ({ credentialID, label })),
                ),
              ),
            ),
          )
          return scrubLogText(text, [...entries.flat(), ...extra])
        })

      /** Each pool's last reasons for claiming nothing, logged when they change. */
      const weighed = new Map<string, string>()

      /** Carry out what the aggregate decided. */
      const carry = (events: ReadonlyArray<ResetsModel.Event>): Effect.Effect<void> =>
        Effect.forEach(
          events,
          (event) => {
            switch (event._tag) {
              case "ClaimDue":
                return Effect.sync(() => weighed.delete(event.reset.pool)).pipe(Effect.andThen(claim(event.reset)))
              case "ClaimWeighed": {
                const text = `${event.step === undefined ? "" : `${event.step}: `}${event.reasons.join("; ")}`
                if (weighed.get(event.pool) === text) return Effect.void
                weighed.set(event.pool, text)
                const where = Option.toArray(Option.fromUndefinedOr(poolOf(PoolId.make(event.pool))))
                return scrubPoolLog(where, text).pipe(
                  Effect.flatMap((scrubbed) => Effect.logInfo(`pool resets: no claim on ${event.pool}: ${scrubbed}`)),
                )
              }
              case "OwnerTold": {
                // The session that waited last, else the newest that asked any pool's pace.
                const sessionID =
                  event.sessionID ?? [...askers.values()].filter((asker) => event.at - asker.at < ResetsModel.WAIT_MS).toSorted((left, right) => right.at - left.at)[0]?.sessionID
                return scrubPoolLog(every, event.text).pipe(
                  Effect.flatMap((scrubbed) => Effect.logInfo(`pool resets: ${scrubbed}`)),
                  Effect.andThen(
                    sessionID === undefined
                      ? Effect.void
                      : owner.ask({
                          sessionID,
                          key: ResetsModel.toldKey(event.key),
                          question: event.text,
                          header: "Pool reset claimed",
                          options: [{ label: ResetsModel.SEEN }],
                          assume: ResetsModel.SEEN_ASSUME,
                        }),
                  ),
                  Effect.asVoid,
                )
              }
              case "ResetsForgotten":
                // A notice not yet read goes with its reset.
                return Effect.forEach(event.keys, (key) => owner.withdraw(ResetsModel.toldKey(key)), { discard: true })
              case "WaitNoted":
              case "ClaimSent":
              case "ClaimSettled":
              case "ClaimUnsent":
              case "ClaimObserved":
              case "SpendReserved":
              case "SpendWithdrawn":
                return Effect.void
            }
          },
          { discard: true },
        )

      /**
       * The pool asks the owner nothing: a notice read (its one choice taken)
       * leaves the tray, and any other question under the pool (an older
       * pool's, about a reset or a push) is withdrawn.
       */
      const clearNotices = Effect.gen(function* () {
        const answers = yield* owner.answers
        if (answers === undefined) return
        for (const row of answers) if (!row.key.startsWith(ResetsModel.toldKey("")) || row.answer !== undefined) yield* owner.withdraw(row.key)
      })

      const reviewResets = Effect.gen(function* () {
        if (Object.keys(config.resets ?? {}).length === 0) return
        yield* clearNotices
        const pushes = PushModel.activeOn(yield* pushStore.read, fleetConfig.host, yield* Clock.currentTimeMillis).map(PushModel.grantOf)
        yield* carry(
          yield* sendResets(
            ResetsModel.Review.make({ pools: yield* resetViews, auto: config.autoClaims !== false, ...(pushes.length === 0 ? {} : { pushes }) }),
          ),
        )
      }).pipe(
        reviewing.withPermits(1),
        Effect.catchCause((cause) => Effect.logWarning("pool resets: a review failed", cause)),
        Effect.withSpan("Pool.reviewResets"),
      )

      const followAnswers = owner.changes.pipe(Stream.runForEach(() => reviewResets))

      // ── Pushes ──

      /** Have the Pushes aggregate decide a command against the host's pushes, and record what it decides. */
      const sendPush = (command: PushModel.Command) =>
        Effect.gen(function* () {
          const state = yield* pushStore.read
          const events = yield* PushModel.Pushes.decide(state, command, yield* Clock.currentTimeMillis)
          if (events.length > 0) yield* pushStore.record(events, fold(PushModel.Pushes, events, state))
          return events
        }).pipe(pushLock.withPermits(1))

      /** Carry out what the Pushes aggregate decided: log it. */
      const carryPush = (events: ReadonlyArray<PushModel.Event>): Effect.Effect<void> =>
        Effect.forEach(
          events,
          (event) => {
            switch (event._tag) {
              case "PushStarted":
                return Effect.logInfo(`pool push: started "${event.push.goal}" (${event.push.by}) on ${event.push.scope.host}, up to ${event.push.allowance.max} resets, until ${new Date(event.push.endsAt).toISOString()}`)
              case "PushEnded":
                return Effect.logInfo(`pool push: ${event.id} ended: ${event.why}`)
            }
          },
          { discard: true },
        )

      const hostLoad = workload === undefined ? Effect.succeed(undefined) : workload.load

      /** A request's resets as a push's allowance: `resets` approved (none named: none), of the kinds and accounts named. */
      const allowanceOf = (request: PushRequest): PushModel.Allowance => ({
        max: Math.max(0, Math.floor(request.resets ?? 0)),
        asNeeded: request.asNeeded === true,
        ...(request.kinds === undefined || request.kinds.length === 0 ? {} : { kinds: request.kinds }),
        ...(request.accounts === undefined || request.accounts.length === 0 ? {} : { accounts: request.accounts }),
      })

      /** Every reset in hand, for a plan that measures what the work would need. */
      const ALL = 99

      /** Time passed: pushes past their end go, and so do those whose run closed (the status plugin's runs). */
      const reviewPushes = Effect.gen(function* () {
        const runs = workload === undefined ? [] : yield* workload.runs
        const closedRuns = runs.filter((run) => run.units.length > 0 && run.units.every((unit) => PushModel.closedState(unit.state))).map((run) => run.name)
        yield* carryPush(yield* sendPush(PushModel.Tick.make({ closedRuns })))
      }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("pool push: a review failed", cause)),
        Effect.withSpan("Pool.reviewPushes"),
      )

      /** What one push request did, with the host's pushes after it. */
      const answered = (ok: boolean, text: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          return { ok, text, pushes: PushModel.activeOn(yield* pushStore.read, fleetConfig.host, now) } satisfies PushAnswer
        })

      /** A push's text and its plan now. */
      const describe = Effect.fn("Pool.describe")(function* (push: PushModel.Push, untracked: ReadonlySet<string>) {
        const now = yield* Clock.currentTimeMillis
        const used = ResetsModel.pushUsed(yield* resetsStore.read, push.id).length
        const load = yield* hostLoad
        const plan = PushModel.planOf({
          views: yield* resetViews,
          unreset: yield* unresetViews(untracked),
          grant: { ...push.allowance, max: Math.max(0, push.allowance.max - used) },
          now,
          ...(load === undefined ? {} : { load }),
        })
        return `${PushModel.pushText(push, used, now)}\n${PushModel.planText(plan)}`
      })

      const push: (request: PushRequest, untracked?: ReadonlySet<string>) => Effect.Effect<PushAnswer> = Effect.fn("Pool.push")(
        function* (request: PushRequest, untracked: ReadonlySet<string> = new Set()) {
          const host = request.host ?? fleetConfig.host
          if (host !== fleetConfig.host) {
            if (!peers.names.includes(host)) return yield* answered(false, `No host ${host}: this is ${fleetConfig.host}, and its peers are ${peers.names.join(", ") || "none"}.`)
            // The caller's session is this host's, not the peer's: a push for a peer covers that whole host, so it names no session, nor a run (a run is a session's).
            if (request.action === "start" && (request.session === true || request.run !== undefined))
              return yield* answered(false, `A push for ${host} covers that whole host: this session's tree and runs are ${fleetConfig.host}'s. Start it without session or run, or from a session on ${host}.`)
            // Nor does it name the host: the peer knows itself by its own name (the Mac's "workbox" is "bite-cristian" there), and a request with none is for itself.
            const { sessionID: _caller, session: _session, host: _host, ...forwarded } = request
            return yield* peers.push(host, forwarded).pipe(
              Effect.catchTag("PeerUnreachable", (error) => answered(false, `${host} cannot be reached: ${error.message}. Nothing changed.`)),
            )
          }
          const now = yield* Clock.currentTimeMillis
          const state = yield* pushStore.read
          const active = PushModel.activeOn(state, host, now)
          switch (request.action) {
            case "status": {
              // The pools with no reset are named all the same: their meters, and what a push would do there.
              // So is a provider in use that no pool paces: nothing here holds it at its limits.
              const unpaced = unpacedNow(now).map((provider) => PushModel.unpacedText(provider, host))
              // What orchestrators forced today on each pool that paces only, with its accounts' run-out past their month line.
              const views = yield* unresetViews(untracked)
              const today = FleetModel.dayOf(now)
              const forced = Object.entries((yield* fleetStore.read).forcedDays?.[today] ?? {}).map(([pool, tally]) =>
                PushModel.forcedText({ pool, day: today, tally, view: Option.fromUndefinedOr(views.find((view) => view.id === pool)) }, now))
              if (active.length === 0) return yield* answered(true, [`No push is active on ${host}.`, ...views.map(PushModel.unresetText), ...forced, ...unpaced].join("\n"))
              const texts = yield* Effect.forEach(active, (item) => describe(item, untracked))
              return yield* answered(true, [texts.join("\n\n"), ...forced, ...unpaced].join("\n"))
            }
            case "end": {
              const ending = request.id === undefined ? active : active.filter((item) => item.id === request.id)
              if (ending.length === 0) return yield* answered(false, request.id === undefined ? `No push is active on ${host}.` : `No push ${request.id} is active on ${host}.`)
              for (const item of ending) yield* carryPush(yield* sendPush(PushModel.EndPush.make({ id: item.id, why: "ended by the owner" })))
              return yield* answered(true, `Ended ${ending.map((item) => `"${item.goal}"`).join(", ")}: the pace holds starts as usual again.`)
            }
            case "plan": {
              const load = yield* hostLoad
              const plan = PushModel.planOf({
                views: yield* resetViews,
          unreset: yield* unresetViews(untracked),
                grant: { ...allowanceOf(request), max: request.resets === undefined ? ALL : allowanceOf(request).max },
                now,
                ...(request.units === undefined ? {} : { need: { units: request.units, cost: request.units * (config.unitCost ?? PushModel.UNIT_COST) } }),
                ...(load === undefined ? {} : { load }),
              })
              return yield* answered(true, PushModel.planText(plan))
            }
            case "start": {
              const goal = request.goal?.trim() ?? ""
              if (goal === "") return yield* answered(false, "A push needs a goal: say what the work is.")
              // Resets asked on pools that hold none, and nowhere else, have nothing to claim: the push is refused.
              const unresetAsked = Option.filter(PushModel.unresetOnly(request.accounts ?? [], yield* unresetViews(untracked)), () => allowanceOf(request).max > 0)
              if (Option.isSome(unresetAsked))
                return yield* answered(false, [...unresetAsked.value.map(PushModel.unresetText), "Nothing started: ask the push without resets there."].join("\n"))
              const until = request.until === undefined || request.until === "done" ? undefined : Date.parse(request.until)
              if (until !== undefined && Number.isNaN(until)) return yield* answered(false, `"${request.until}" is not a time: give an ISO time, or "done".`)
              const endsAt = request.hours !== undefined ? now + request.hours * 3_600_000 : until
              if (endsAt !== undefined && endsAt <= now) return yield* answered(false, "That end time has passed already.")
              // A run is the calling session's: its push covers the caller's tree, as `session` does, and nothing outside it.
              const tree = request.session === true || request.run !== undefined
              if (tree && request.sessionID === undefined)
                return yield* answered(false, "A push for a session's tree or a run needs the calling session: start it from that session, or for the whole host.")
              const root = tree && request.sessionID !== undefined ? yield* owner.root(request.sessionID) : undefined
              const scope: PushModel.PushScope =
                root === undefined ? { host } : request.run === undefined ? { host, sessionID: root } : { host, sessionID: root, run: request.run }
              const events = yield* sendPush(
                PushModel.StartPush.make({
                  goal,
                  scope,
                  ...(endsAt === undefined ? {} : { endsAt }),
                  allowance: allowanceOf(request),
                  by: "asked",
                  ...(request.sessionID === undefined ? {} : { sessionID: request.sessionID }),
                }),
              )
              yield* carryPush(events)
              const started = events.flatMap((event) => (event._tag === "PushStarted" ? [event.push] : []))[0]
              if (started === undefined) return yield* answered(false, "The push did not start.")
              return yield* answered(true, yield* describe(started, untracked))
            }
          }
        },
        Effect.catchCause((cause) =>
          Effect.logWarning("pool push: a request failed", cause).pipe(Effect.andThen(Effect.succeed({ ok: false, text: "The push request failed; nothing changed.", pushes: [] }))),
        ),
      )

      const resetsStatus = Effect.gen(function* () {
        const state = yield* resetsStore.read
        const now = yield* Clock.currentTimeMillis
        const forecast = (yield* resetViews).flatMap((view) => {
          const text = PushModel.forecastText(PushModel.forecastOf(view, now))
          return text === undefined ? [] : [text]
        })
        const pushes = PushModel.activeOn(yield* pushStore.read, fleetConfig.host, now).map((item) =>
          PushModel.pushText(item, ResetsModel.pushUsed(state, item.id).length, now),
        )
        return {
          resets: Object.values(state.resets).toSorted((left, right) => right.at - left.at),
          claims: [...state.claims].reverse(),
          ...(forecast.length === 0 ? {} : { forecast }),
          ...(pushes.length === 0 ? {} : { pushes }),
        } satisfies ResetsStatus
      }).pipe(Effect.withSpan("Pool.resets"))

      /**
       * A held answer of the pool `id` with, when a claim that went through still waits for a reading to show its
       * recovery, that claim pending in its words (`pendingWords`) and its ask again by the next sweep.
       */
      const withPending = (paced: Pace, pool: Option.Option<PoolId>, now: number): Effect.Effect<Pace> => {
        if (paced.ok || Option.isNone(pool) || Option.exists(Option.fromUndefinedOr(paced.signIn), (ids) => ids.length > 0)) return Effect.succeed(paced)
        return Effect.map(resetsStore.read, (state) =>
          Option.match(ResetsModel.pendingWords(state.claims, pool.value, now), {
            onNone: () => paced,
            onSome: (words) => ({
              ...paced,
              reason: `${paced.reason}; ${words}`,
              retryAt: nextRetryAt(now, [paced.retryAt, now + UNREAD_RETRY_MS]),
            }),
          }),
        )
      }

      interface StandingsEntry {
        readonly standings?: Standings
      }
      /** Precomputed per-pool snapshot shared across every model in one `available` call so stores are scanned once per pool. */
      interface PoolSnapshot {
        readonly plans: Readonly<Record<string, PacePlan>>
        readonly history: Effect.Effect<ReadonlyArray<{ readonly model: string; readonly at: number; readonly cost: number }>>
        readonly standingsOf: (accounts: ReadonlyArray<AccountStatus>, scopes: ReadonlyArray<string>, now: number) => Effect.Effect<StandingsEntry>
      }

      const liftPace = Effect.fn("Pool.liftPace")(function* (
        providerID: string, model: string | undefined, dispatch: boolean | undefined, policy: DispatchPolicy, push: PushModel.Push,
        answer: Pace, work: "new-work" | "existing-request", authority: Option.Option<FleetModel.FleetState>, evidence: Evidence = "read",
        shared?: PoolSnapshot,
      ) {
        const reason = `the push "${push.goal}" lifts the spend-evenly hold until ${formatNotificationTime(push.endsAt)} (${answer.reason})`
        if (dispatch !== true && Option.isNone(Option.fromUndefinedOr(model))) return { ok: true, measured: true, reason } satisfies Pace
        const lifted = yield* paceOf(providerID, model, true, { ...policy, liftEvenLine: true }, work, authority, evidence, shared)
        if (!lifted.ok) return lifted
        return { ...lifted, reason } satisfies Pace
      })

      /** A forced start's or run's pace past the week's even line (`liftEvenLine`), as a push's (`liftPace`): its words say the force. */
      const forcedPace = Effect.fn("Pool.forcedPace")(function* (question: PaceQuestion, answer: Pace) {
        const { providerID, model, dispatch, policy, work, authority, evidence = "read", shared } = question
        const reason = `${FORCED_WEEK} (${answer.reason})`
        if (dispatch !== true && Option.isNone(Option.fromUndefinedOr(model))) return { ok: true, measured: true, reason } satisfies Pace
        const lifted = yield* paceOf(providerID, model, true, { ...policy, liftEvenLine: true }, work, authority, evidence, shared)
        if (!lifted.ok) return lifted
        return { ...lifted, reason: `${reason}; ${lifted.reason}` } satisfies Pace
      })

      type CostHistory = ReadonlyArray<{ readonly model: string; readonly at: number; readonly cost: number }>
      const EMPTY_HISTORY: CostHistory = []

      const forecastHistory = Effect.fnUntraced(function* (
        id: PoolId, now: number, liveFleet: Option.Option<FleetModel.FleetState> = Option.none(),
      ): Effect.fn.Return<CostHistory> {
        const measured = Option.fromUndefinedOr(limits)
        if (Option.isNone(measured)) return EMPTY_HISTORY
        const fleet = yield* Option.match(liveFleet, { onNone: () => fleetStore.read, onSome: Effect.succeed })
        const completions: Readonly<Record<string, typeof FleetModel.Completion.Type>> = Option.getOrElse(Option.fromUndefinedOr(fleet.completions), () => ({}))
        const jobs = fleet.starts.flatMap((start) => Option.toArray(Option.all({
          sessionID: Option.fromUndefinedOr(start.sessionID), model: Option.fromUndefinedOr(start.model),
        }).pipe(Option.flatMap((job) => Option.fromUndefinedOr(completions[job.sessionID]).pipe(
          Option.filter((completion) => completion.at > now - LaunchCost.DAY && completion.at <= now),
          Option.map((completion) => ({ ...job, ...completion })),
        )))))
        if (jobs.length === 0) return EMPTY_HISTORY
        const costs = yield* measured.value.workCosts(id, jobs)
        return jobs.flatMap((job) => Option.toArray(Option.map(Option.fromUndefinedOr(costs[job.sessionID]), (cost) => ({ model: job.model, at: job.at, cost }))))
      })

      const forecast = Effect.fn("Pool.launchForecast")(function* (
        providerID: string, model: Option.Option<string>, now: number,
        liveFleet: Option.Option<FleetModel.FleetState> = Option.none(),
        precomputed?: Effect.Effect<ReadonlyArray<{ readonly model: string; readonly at: number; readonly cost: number }>>,
      ) {
        const baseline = () => LaunchCost.estimate([], model, now, fleetConfig.startCost)
        const id = Option.fromUndefinedOr(measuredBy(config, providerID))
        if (Option.isNone(id)) return baseline()
        const history = yield* Option.match(Option.fromUndefinedOr(precomputed), {
          onNone: () => forecastHistory(id.value, now, liveFleet),
          onSome: (read) => read,
        })
        return LaunchCost.estimate(history, model, now, fleetConfig.startCost)
      })

      /**
       * Work held unmeasured for want of a login it may go out on (`LACKS_LOGIN`: a damaged record, every login
       * refused) is work waiting, as a measured hold's is: a start, or a running agent's request at its dispatch
       * (`admission`). The review hears of it as of a held start: the wait `pace` notes (`quotePace` notes none).
       */
      const unmeasuredWait = (
        resetting: Option.Option<ResetsModel.NoteWait["pool"]>, reasonCode: HoldReason, session: Option.Option<string>, model: Option.Option<string>,
      ) =>
        Option.map(Option.filter(resetting, () => LACKS_LOGIN.includes(reasonCode)), (pool) =>
          ResetsModel.NoteWait.make({
            pool, hard: true,
            ...Option.match(session, { onNone: () => ({}), onSome: (sessionID) => ({ sessionID }) }),
            ...Option.match(model, { onNone: () => ({}), onSome: (id) => ({ model: id }) }),
          }))

      /**
       * The pace in two steps, so that a question can be asked without being recorded (`quotePace`): `paceAsked` takes
       * the evidence and reads the pace on it, and names the newest asker it would record; `paceAnswered` decides the
       * answer and names the wait it would note for the reset review. Neither records anything.
       */
      interface PaceQuestion {
        readonly providerID: string
        readonly model?: string
        readonly sessionID?: string
        readonly dispatch?: boolean
        readonly policy: DispatchPolicy
        readonly work: "new-work" | "existing-request"
        readonly authority: Option.Option<FleetModel.FleetState>
        readonly evidence?: Evidence
        readonly shared?: PoolSnapshot
      }
      const paceAsked = Effect.fnUntraced(function* (question: PaceQuestion) {
        const { providerID, model, sessionID, dispatch, work, authority, evidence, shared } = question
        // The spend-evenly lines hold unless an orchestrator forced this: a start asked with its force (`policy.forced`,
        // which orchestrate sends only for an orchestrator's start), or a request of a run forced on this pool (fleet.ts
        // `forcedOn`). A start is never forced by its asker's own run, nor a request by a run on another pool.
        const pool = Option.fromUndefinedOr(measuredBy(config, providerID))
        const run = yield* Option.match(Option.filter(Option.all({ pool, session: Option.fromUndefinedOr(sessionID) }), () => work === "existing-request" && question.policy.forced !== true), {
          onNone: () => Effect.succeedNone,
          onSome: ({ pool, session }) => Effect.map(fleetStore.read, (fleet) => FleetModel.forcedOn(fleet, session, pool)),
        })
        const { forced: asked, ...unforced } = question.policy
        const forced = Option.isSome(run) || (asked === true && Option.isSome(pool))
        const policy: DispatchPolicy = Option.match(Option.liftPredicate(forced, Boolean), { onNone: () => unforced, onSome: () => ({ ...unforced, forced }) })
        const paced = yield* paceOf(providerID, model, dispatch, policy, work, authority, evidence, shared)
        const id = Option.fromUndefinedOr(measuredBy(config, providerID))
        const session = Option.fromUndefinedOr(sessionID)
        // A title or other auxiliary request waits for ordinary room; it does not ask for another reset.
        const resetting = Option.filter(id, (pool) => Option.isNone(Option.fromUndefinedOr(policy.auxiliary)) && Option.isSome(resetProvider(pool)))
        const now = yield* Clock.currentTimeMillis
        const asker = Option.map(Option.all({ pool: resetting, sessionID: session }), (named) => ({ ...named, at: now }))
        return { paced, id, session, resetting, now, asker, policy }
      })
      type Asked = Effect.Success<ReturnType<typeof paceAsked>>
      const paceAnswered = Effect.fnUntraced(function* (asked: Asked, question: PaceQuestion) {
        const { providerID, model, sessionID, dispatch, work, authority, evidence } = question
        // The policy the pace was asked on: with an orchestrator's force (`paceAsked`), the weekly lift keeps it.
        const { paced, id, session, resetting, now, policy } = asked
        const noWait = (answer: Pace) => ({ answer, wait: Option.none<typeof ResetsModel.NoteWait.Type>() })
        const answer = yield* withPending(paced, id, now)
        if (answer.ok) return noWait(answer)
        if (!answer.measured) return { answer, wait: unmeasuredWait(resetting, answer.reasonCode, session, Option.fromUndefinedOr(model)) }
        // An orchestrator's force passes the week's spend-evenly line too (a soft hold): nothing harder, and no reset is asked.
        if (answer.soft === true && policy.forced === true) return noWait(yield* forcedPace({ ...question, policy }, answer))
        // A push active on this host covers the start when its scope names no session, or the root of the start's.
        const active = PushModel.activeOn(yield* pushStore.read, fleetConfig.host, now)
        const root = yield* Option.match(Option.filter(session, () => active.length > 0), {
          onNone: () => Effect.succeed(undefined), onSome: owner.root,
        })
        const push = Arr.findFirst(active, (item) => PushModel.covers(item, root))
        const used = yield* Option.match(push, {
          onNone: () => Effect.succeed(0),
          onSome: (activePush) => Effect.map(resetsStore.read, (state) => ResetsModel.pushUsed(state, activePush.id).length),
        })
        // The spend-evenly target alone does not hold a start a push covers: the accounts have quota, and the push spends
        // them to 100% and claims its resets. Once its approved resets are spent, the pace holds again from the last claim's line.
        const approved = Option.filter(push, (activePush) => activePush.allowance.max === 0 || used < activePush.allowance.max)
        if (answer.soft === true && Option.isSome(approved)) return noWait(yield* liftPace(providerID, model, dispatch, policy, approved.value, answer, work, authority, evidence, question.shared))
        // A start held by a measured pace waits: the resets are reviewed for it, without holding up the answer.
        if (Option.isNone(resetting)) return noWait(answer)
        const hard = answer.soft !== true
        const wait = Option.some(ResetsModel.NoteWait.make({
          pool: resetting.value,
          ...(sessionID === undefined ? {} : { sessionID }),
          ...(hard ? { hard: true } : {}),
          ...(root === undefined ? {} : { root }),
          ...(model === undefined ? {} : { model }),
        }))
        if (!hard || Option.isNone(push)) return { answer, wait }
        // Held for lack of quota in a push's scope: the review claims one of its resets, and the start asks again soon.
        const { allowance, goal } = push.value
        const left = allowance.max - used
        if (left <= 0) return { answer: { ...answer, reason: `${answer.reason}; the push "${goal}" has spent its ${allowance.max} approved resets` }, wait }
        return {
          answer: {
            ...answer,
            reason: `${answer.reason}; the push "${goal}" claims one of its ${left} approved reset${left === 1 ? "" : "s"}`,
            retryAt: nextRetryAt(now, [answer.retryAt, now + PUSH_RETRY_MS]),
          },
          wait,
        }
      })

      /** The live region mark on a model of the provider's pool (its `#variant` read as the model), if any. */
      const regionHere = (providerID: string, model: Option.Option<string>) => Effect.gen(function* () {
        const where = Option.fromUndefinedOr(poolOf(measuredBy(config, providerID)))
        const bare = Option.map(model, (id) => id.replace(/#.*$/u, ""))
        if (Option.isNone(where) || Option.isNone(bare)) return Option.none<{ readonly pool: PoolId; readonly model: string; readonly mark: RegionMark }>()
        const now = yield* Clock.currentTimeMillis
        return Option.map(regionOf(yield* SynchronizedRef.get(where.value.pool), bare.value, now), (mark) => ({ pool: where.value.id, model: bare.value, mark }))
      })
      /** A pace of a model the provider refuses from this host's region: refused, never a wait (`model-unavailable`). */
      const regionPaceOf = (providerID: string, model: Option.Option<string>) => Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        return Option.map(yield* regionHere(providerID, model), (found): Pace => regionPace(found.pool, found.model, found.mark, now))
      })

      /** The pace `pace` answers, asked and not taken: the same evidence and decision, and nothing recorded. */
      const quotePace = Effect.fn("Pool.quotePace")(function* (
        providerID: string, model?: string, sessionID?: string, dispatch?: boolean, policy: DispatchPolicy = {},
        work: "new-work" | "existing-request" = "new-work",
        authority: Option.Option<FleetModel.FleetState> = Option.none(),
        evidence: Evidence = "read",
        shared?: PoolSnapshot,
      ) {
        const region = yield* regionPaceOf(providerID, Option.fromUndefinedOr(model))
        if (Option.isSome(region)) return region.value
        const question = { providerID, model, sessionID, dispatch, policy, work, authority, evidence, shared }
        return (yield* paceAnswered(yield* paceAsked(question), question)).answer
      })

      /**
       * A start's pace (a new agent's, asked with its model and not as a dispatch: orchestrate's question before it
       * reserves the launch) held on a pool notes its reopening in that pool's launch queue, so the launches at that
       * reopening go one by one (launch-queue.ts). The answer is as the pace gave it.
       */
      const noteHold = (providerID: string, answer: Pace, start: boolean) =>
        Effect.gen(function* () {
          const where = Option.filter(Option.fromUndefinedOr(poolOf(measuredBy(config, providerID))), () => start && !answer.ok)
          if (Option.isNone(where)) return
          const now = yield* Clock.currentTimeMillis
          launchQueues.set(where.value.id, LaunchQueue.hold(launchQueues.get(where.value.id) ?? LaunchQueue.EMPTY, answer, now))
        })

      // The verdict each pool's own decisions last gave a model, runs or held. A decision that turns it (a start held on
      // readings it took, a month line passed) is a change: `available` reuses no answer built before it, so the tool
      // never says "runs", or "unknown", in the minute after a start was held.
      const lastVerdicts = new Map<string, boolean>()
      const noteVerdict = (providerID: string, model: Option.Option<string>, ok: boolean) =>
        Effect.suspend(() => {
          const key = `${Option.getOrElse(Option.fromUndefinedOr(measuredBy(config, providerID)), () => providerID)}/${Option.getOrElse(model, () => "*")}`
          const before = lastVerdicts.get(key)
          lastVerdicts.set(key, ok)
          return Effect.when(changed, Effect.succeed(before !== ok))
        })

      const pace = Effect.fn("Pool.pace")(function* (
        providerID: string, model?: string, sessionID?: string, dispatch?: boolean, policy: DispatchPolicy = {},
        work: "new-work" | "existing-request" = "new-work",
        authority: Option.Option<FleetModel.FleetState> = Option.none(),
        evidence: Evidence = "read",
      ) {
        const region = yield* regionPaceOf(providerID, Option.fromUndefinedOr(model))
        if (Option.isSome(region)) return region.value
        const question = { providerID, model, sessionID, dispatch, policy, work, authority, evidence }
        const asked = yield* paceAsked(question)
        if (Option.isSome(asked.asker)) askers.set(asked.asker.value.pool, { at: asked.asker.value.at, sessionID: asked.asker.value.sessionID })
        const start = work === "new-work" && dispatch !== true && Option.isSome(Option.fromUndefinedOr(model))
        const { answer, wait } = yield* paceAnswered(asked, question)
        yield* noteHold(providerID, answer, start)
        yield* noteVerdict(providerID, Option.fromUndefinedOr(model), answer.ok)
        if (Option.isNone(wait)) return answer
        yield* sendResets(wait.value)
        yield* Effect.forkIn(reviewResets, scope)
        return answer
      })

      /**
       * Of the logins held for a new sign-in, those a login store lists and no longer holds as refused: its file holds
       * another login now (the pool's sign-in command, or another process, signed it in again). Each is read at once
       * rather than at its hold's recheck, so a fresh sign-in is used within the held request's next ask. A login no
       * store lists (an integration's) waits for its recheck: reading it would trade its refused token again.
       */
      const signedInAgain = (where: Pooled, held: ReadonlyArray<string>): Effect.Effect<ReadonlySet<string>> =>
        Arr.match(held, {
          onEmpty: () => Effect.succeed(new Set<string>()),
          onNonEmpty: (some) =>
            Effect.all({ sources: sourcesOf(where.id), refreshes: refreshesOf(where.id) }).pipe(
              Effect.map(({ sources, refreshes }) => {
                const stored = new Set(sources.flatMap((source) => source.accounts))
                const lost = new Set(refreshes.flatMap((store) => store.lost.map((login) => login.credentialID)))
                return new Set(some.filter((credentialID) => stored.has(credentialID) && !lost.has(credentialID)))
              }),
              Effect.orElseSucceed((): ReadonlySet<string> => new Set<string>()),
            ),
        })

      const recordTimedOutReads = (paced: Pooled, unread: ReadonlyArray<AccountStatus>, before: number) =>
        Effect.gen(function* () {
          const after = yield* SynchronizedRef.get(paced.pool)
          for (const account of unread) {
            if (account.hold?.kind === "record-unreadable" || account.hold?.kind === "signin") continue
            const refreshed = Option.exists(
              Option.flatMap(Option.fromUndefinedOr(after.readings[account.credentialID]), (r) => Option.fromUndefinedOr(r.usage)),
              (sample) => sample.at >= before,
            )
            if (!refreshed) yield* apply(paced.pool, paced.id, FailUsageRead.make({ credentialID: account.credentialID }))
          }
        })

      /**
       * The logins a pace of `model` reads before it decides (`paceOf`): a damaged record or a sign-in hold due its
       * recheck, and, for a dispatch or a start of a model, a login whose evidence is missing or old. `available` asks the
       * same, to say "unknown" where a start would read a meter first.
       */
      const dueReads = (paced: Pooled, current: AccountPoolState, before: number, model?: string, dispatch?: boolean) => Effect.gen(function* () {
        const dispatches = dispatch === true || Option.isSome(Option.fromUndefinedOr(model))
        if (!dispatches && !Object.values(current.holds).some((hold) => hold.kind === "record-unreadable")) return []
        const listed = status(current, before, rulesOf(paced.id))
        const required = requiredScopes(listed, model)
        const again = yield* signedInAgain(paced, listed.filter((account) => dispatches && account.hold?.kind === "signin").map((account) => account.credentialID))
        return listed.filter((account) => Option.match(Option.fromUndefinedOr(account.hold), {
          onSome: (hold) => (hold.kind === "record-unreadable" || (dispatches && hold.kind === "signin")) && (holdRecheckAt(hold) <= before || again.has(account.credentialID)),
          onNone: () => dispatches && needsUsageRefresh(account, before, required),
        }))
      })

      /**
       * The pace on the readings now. Both ways of quoting new work count the same fleet starts not yet in the readings.
       * Placement of an existing request does not charge its launch again: it was charged when it was admitted.
       */
      const paceOf = Effect.fn("Pool.paceOf")(function* (
        providerID: string, model?: string, dispatch?: boolean, policy: DispatchPolicy = {},
        work: "new-work" | "existing-request" = "new-work",
        liveFleet: Option.Option<FleetModel.FleetState> = Option.none(),
        evidence: Evidence = "read",
        shared?: PoolSnapshot,
      ) {
        const paced = poolOf(measuredBy(config, providerID))
        if (paced === undefined) return UNPOOLED
        const authority = yield* Effect.result(ledger.withHolds(currentHolds(paced)))
        if (authority._tag === "Failure") return storeHeld(authority.failure.retryAt, yield* Clock.currentTimeMillis)
        const fleet = yield* Option.match(liveFleet, { onNone: () => fleetStore.read, onSome: Effect.succeed })
        // Asked on the evidence held (`available`): no login list, peer reading, auth plugin's reading or usage read is taken.
        if (evidence === "read") {
          yield* refresh(paced, false)
          // A peer's newer readings of the same logins count here too, whichever instance on the host read the peer.
          yield* mergeReports(fleet)
          // A login of a pool the pool only paces is measured first, once for the host, before anything goes out on it
          // (`measureFirst`, as the active login's gate measures it); every later read is the pool's own.
          const current = yield* SynchronizedRef.get(paced.pool)
          for (const credentialID of current.credentials) yield* Match.value(firstMeasure(paced, current, credentialID, dispatch === true)).pipe(
            Match.when(true, () => measureFirst(paced, credentialID)),
            Match.orElse(() => pull(paced, credentialID)),
          )
        }
        const before = yield* Clock.currentTimeMillis
        const unread = yield* Effect.map(Effect.when(Effect.suspend(() => SynchronizedRef.get(paced.pool).pipe(Effect.flatMap((current) => dueReads(paced, current, before, model, dispatch)))), Effect.succeed(evidence === "read")),
          (due) => Option.getOrElse(due, (): ReadonlyArray<AccountStatus> => []))
        {
          const unmeasured = yield* SynchronizedRef.get(paced.pool)
          const read = Effect.forEach(unread, (account) => Match.value(firstMeasure(paced, unmeasured, account.credentialID, dispatch === true)).pipe(
            Match.when(true, () => measureFirst(paced, account.credentialID)),
            Match.orElse(() => readUsage(paced, account.credentialID, account.hold?.kind === "record-unreadable")),
          ), { discard: true, concurrency: unread.length })
          // A quote leaves time for the caller's RPC. Dispatch has its own
          // overall deadline; it decides on all the outcomes in by that time.
          const deadline = Option.getOrElse(Option.filter(Option.some(DISPATCH_EVIDENCE_MS), () => work === "existing-request"), () => QUOTE_EVIDENCE_MS)
          if (unread.length > 0) {
            const completed = yield* read.pipe(Effect.timeoutOption(deadline))
            if (Option.isNone(completed)) yield* recordTimedOutReads(paced, unread, before)
          }
        }
        const now = yield* Clock.currentTimeMillis
        // At a send's admission, a login of a pool the pool only paces that its first measure could not read is
        // "unmeasured", with that failure (as the pool's status says it): it sends on no reading until a measure answers.
        const accounts = yield* Effect.forEach(status(withReservations(paced.id, yield* SynchronizedRef.get(paced.pool), now), now, rulesOf(paced.id)), (account) =>
          Match.value(dispatch === true && !placedPools.has(paced.id) && Option.isNone(Option.fromUndefinedOr(account.reading))).pipe(
            Match.when(true, () => Effect.map(ledger.firstReadingFailure(paced.id, account.credentialID), Option.match({
              onNone: () => account,
              onSome: (usageReadFailure): AccountStatus => ({ ...account, measurement: "unmeasured", usageReadFailure }),
            }))),
            Match.orElse(() => Effect.succeed(account)),
          ))
        const plans = yield* Option.match(Option.fromUndefinedOr(shared), {
          onNone: () => plansOf(paced.id, accounts, now, Option.some(fleet)),
          onSome: (snap) => Effect.succeed(snap.plans),
        })
        // Every start in the fleet on a provider this pool paces counts, whichever host admitted it.
        const pending = FleetModel.inflight(fleet, now, fleetConfig.settleMs)
          .filter((start) => work === "new-work" && measuredBy(config, start.providerID) === paced.id)
        const sharedHistory = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(shared), (snap) => snap.history))
        // Only pass `fleet` to `forecast` when it came from a full `fleetStore.read` (`shared` present):
        // `reserveLaunch` supplies a `liveFleet` with starts & peers only (no `completions`).
        const forecastFleet = Option.filter(Option.some(fleet), () => Option.isSome(Option.fromUndefinedOr(shared)))
        const quote = yield* Effect.suspend(() => {
          if (work === "new-work") return forecast(providerID, Option.fromUndefinedOr(model), now, forecastFleet, sharedHistory)
          return Effect.succeed(LaunchCost.estimate([], Option.none(), now, fleetConfig.startCost))
        })
        // A start keeps the price its launcher froze. One its launcher does not pace has none: it counts at this host's own
        // launch estimate for its model, once per model in this quote. A start from an older host counts at the floor.
        const estimates = new Map<string, number>()
        const costs = yield* Effect.forEach(pending, (start) => Option.match(Option.fromUndefinedOr(start.cost), {
          onSome: Effect.succeed,
          onNone: () => {
            if (start.unpaced !== true) return Effect.succeed(fleetConfig.startCost)
            const key = `${start.providerID}/${Option.getOrElse(Option.fromUndefinedOr(start.model), () => "")}`
            const known = Option.fromUndefinedOr(estimates.get(key))
            if (Option.isSome(known)) return Effect.succeed(known.value)
            const precomputed = Option.getOrUndefined(Option.filter(Option.fromUndefinedOr(sharedHistory), () => measuredBy(config, start.providerID) === paced.id))
            return forecast(start.providerID, Option.fromUndefinedOr(start.model), now, forecastFleet, precomputed).pipe(Effect.map((estimate) => {
              estimates.set(key, estimate.cost)
              return estimate.cost
            }))
          },
        }))
        const inflight = {
          starts: pending.map((start) => start.at),
          costs,
          cost: fleetConfig.startCost, settleMs: fleetConfig.settleMs,
          nextCost: Option.match(Option.filter(Option.some(quote.cost), () => work === "new-work"), { onNone: () => 0, onSome: (cost) => cost }),
        }
        const renew = renewOf(paced.id)
        // Where no account has a fresh reading, where each stands by the kept usage and tokens (Worth): the pace holds with
        // each one's way out rather than send unpaced. Asked then alone; none without Worth, or when its stores cannot be read.
        const scopes = requiredScopes(accounts, model)
        const computeStandings = () =>
          Option.match(
            Option.all({
              rated: Option.filter(worth, () => noFreshEvidence(accounts, now, scopes)),
              provider: Arr.findFirst(PROVIDERS, (provider) => provider.integrations.includes(paced.id)),
            }),
            {
              onNone: () => Effect.succeed({}),
              onSome: ({ rated, provider }) => {
                const accountIDs = accounts.flatMap((account) => Option.toArray(Option.map(Option.liftPredicate(account.credentialID, (id) => id !== ""), AccountId.make)))
                const activeWindows = provider.windows.filter((window) => !window.includes(":") || scopes.includes(window))
                return rated.standings(provider.id, accountIDs, activeWindows, now).pipe(
                  Effect.map((byAccount) => ({ standings: byAccount })),
                  Effect.orElseSucceed(() => ({})),
                )
              },
            },
          )
        const standings = yield* Option.match(Option.fromUndefinedOr(shared), {
          onNone: computeStandings,
          onSome: (snap) => snap.standingsOf(accounts, scopes, now),
        })
        if (dispatch === true && Option.isNone(Option.fromUndefinedOr(model))) return dispatchPace(accounts, now, plans, fleetConfig.startCost, model, { ...policy, inflight, renew, ...standings })
        const answer = poolPace(accounts, now, inflight, model, plans, { ...policy, renew, ...standings })
        if (work === "new-work") return { ...answer, forecast: quote }
        return answer
      })

      const launchKey = (id: string) => `${fleetConfig.host}:${id}`
      const started = Effect.fn("Pool.started")(function* (providerID: string, model?: string, launchID?: string, sessionID?: string) {
        const identity = Option.map(Option.fromUndefinedOr(launchID), launchKey)
        const quote = yield* forecast(providerID, Option.fromUndefinedOr(model), yield* Clock.currentTimeMillis)
        yield* sendFleet(FleetModel.RecordStart.make({
          providerID, cost: quote.cost,
          ...Option.match(identity, { onNone: () => ({}), onSome: (id) => ({ id }) }),
          ...Option.match(Option.fromUndefinedOr(model), { onNone: () => ({}), onSome: (model) => ({ model }) }),
        }))
        const binding = Option.all({ id: identity, sessionID: Option.fromUndefinedOr(sessionID) })
        if (Option.isSome(binding)) yield* sendFleet(FleetModel.BindStart.make(binding.value))
        yield* changed
      })

      /** A launch asking before its turn in a reopening's queue (launch-queue.ts `turnAt`): held until that turn. */
      const turnHeld = (turn: number, now: number) => ({
        ok: false as const, measured: true, reasonCode: "fleet-busy" as const, admission: "held" as const, eligible: [],
        reason: `launches reopen one every ${LaunchQueue.LAUNCH_SPACING_MS / 1000} s after a hold; this one's turn is ${formatNotificationTime(turn)}`,
        retryAt: nextRetryAt(now, [turn]),
      }) satisfies Pace

      /** Why a verdict waits on a read: how many meters a start reads first, and how old the oldest reading is. */
      const unreadWhy = (due: ReadonlyArray<AccountStatus>, now: number) => {
        const read = due.flatMap((account) => Option.toArray(Option.map(Option.fromUndefinedOr(account.reading), (reading) => reading.at)))
        const oldest = Arr.match(read, { onEmpty: () => "never read", onNonEmpty: (some) => `oldest reading ${Math.round((now - Math.min(...some)) / 60_000)} min old` })
        return `a start reads ${due.length} login meter${Match.value(due.length).pipe(Match.when(1, () => ""), Match.orElse(() => "s"))} first (${oldest})`
      }

      /**
       * What a launch of `model` on the provider would get now, asked and not taken: `reserveLaunch`'s queue turn and
       * pace on the fleet as stored (no peer is asked), on the evidence the pool holds (nothing read, nothing recorded).
       * Unknown where the start would list the logins or read a login's meter first: the verdict waits on that.
       */
      /** Per-pool time bound inside `available`: one slow or dead pool degrades to unread instead of dropping every other provider. */
      const POOL_AVAILABLE_BOUND = "750 millis"

      /** One peer's standing for `available`, on what the last asks and polls found (no peer is asked). */
      const peerStanding = (peer: string, fleet: FleetModel.FleetState): PeerStanding => {
        const noted = Option.fromUndefinedOr(fleetOf.unusable.get(peer))
        if (Option.isSome(noted)) return PeerStanding.Lacks({ reason: `${peer}: ${noted.value}` })
        const known = Option.fromUndefinedOr(fleet.peers[peer])
        const missed = Option.flatMap(known, (each) => Option.fromUndefinedOr(each.missed))
        const answered = Option.filter(missed, (each) => each.answered === true)
        if (Option.isSome(answered)) return PeerStanding.Lacks({ reason: `${peer}: ${answered.value.message}` })
        const silence = Option.orElse(
          Option.map(wasSilent(peer), (silent) => silent.why),
          () => Option.map(missed, (each) => each.message),
        )
        if (Option.isSome(silence)) return PeerStanding.Skipped({ reason: `${peer}: ${silence.value}` })
        const bad = known.pipe(
          Option.flatMap(({ report, seenAt }) => Option.map(Option.fromUndefinedOr(report), (report) => ({ report, seenAt }))),
          Option.flatMap(({ report, seenAt = report.at }) => unusable(report, seenAt)),
        )
        return Option.match(bad, { onNone: () => PeerStanding.Ok(), onSome: (why) => PeerStanding.Lacks({ reason: `${peer}: ${why}` }) })
      }

      /**
       * What the fleet's agreement would do for a paced start now, on what the last asks and polls of each peer found
       * (no peer is asked): `lacks` holds the start (a peer that answered incompatibly, is legacy, or has a skewed
       * clock), and `skipped` names any silent peer the start would go on past. The round itself (`seek`) still decides
       * each start.
       */
      const agreementOf = (fleet: FleetModel.FleetState) => {
        const each = peers.names.map((peer) => peerStanding(peer, fleet))
        const lacks = each.flatMap(PeerStanding.$match({ Ok: () => [], Lacks: ({ reason }) => [reason], Skipped: () => [] }))
        const skipped = each.flatMap(PeerStanding.$match({ Ok: () => [], Lacks: () => [], Skipped: ({ reason }) => [reason] }))
        return {
          lacks: Option.map(Option.liftPredicate(lacks, Arr.isReadonlyArrayNonEmpty), (some) => `${AGREEMENT_UNAVAILABLE}${some.join("; ")}`),
          skipped: Option.map(Option.liftPredicate(skipped, Arr.isReadonlyArrayNonEmpty), (some) => some.join("; ")),
        }
      }

      const launchQuote = Effect.fnUntraced(function* (
        where: Pooled, providerID: string, model: Option.Option<string>, names: ReadonlyArray<string>, sessionID: string,
        liveFleet: Option.Option<FleetModel.FleetState>, shared: PoolSnapshot,
      ) {
        const now = yield* Clock.currentTimeMillis
        const marks = yield* SynchronizedRef.get(where.pool)
        const region = Option.flatMap(model, (id) => regionOf(marks, id, now))
        if (Option.isSome(region)) return Available.Verdict.cases.Unavailable.make({ learned: region.value.at, until: region.value.until })
        // A provider this host does not pace asks no peer for agreement (`reserveLaunch`).
        const agreeing = Option.filter(liveFleet, () => Option.isSome(Option.fromUndefinedOr(measuredBy(config, providerID))))
        const agreement = Option.map(agreeing, agreementOf)
        const lacks = Option.flatMap(agreement, (each) => each.lacks)
        if (Option.isSome(lacks)) return Available.Verdict.cases.NoAgreement.make({ reason: Available.scrub(lacks.value, names) })
        if (!inventoried.has(where.id)) return Available.Verdict.cases.Unknown.make({ why: "its logins are not listed yet: a start lists them first" })
        const asked = Option.getOrUndefined(model)
        const due = yield* dueReads(where, yield* SynchronizedRef.get(where.pool), now, asked, Option.isSome(model))
        if (due.length > 0) return Available.Verdict.cases.Unknown.make({ why: unreadWhy(due, now) })
        const queue = Option.getOrElse(Option.fromUndefinedOr(launchQueues.get(where.id)), () => LaunchQueue.EMPTY)
        const paced = yield* Option.match(LaunchQueue.turnAt(queue, now), {
          onSome: (turn) => Effect.succeed<Pace>(turnHeld(turn, now)),
          onNone: () => Effect.map(
            quotePace(providerID, asked, sessionID, Option.getOrUndefined(Option.as(model, true)), {}, "new-work", liveFleet, "held", shared),
            (answer) => LaunchQueue.settle(queue, answer, now)[0],
          ),
        })
        const skipped = Option.match(Option.flatMap(agreement, (each) => each.skipped), {
          onNone: () => ({}),
          onSome: (passed) => ({ skipped: Available.scrub(passed, names) }),
        })
        if (paced.ok) return Available.Verdict.cases.Open.make({ unpaced: Option.isSome(Option.fromUndefinedOr(paced.tracking)), ...skipped })
        return Available.Verdict.cases.Held.make({ reason: Available.scrub(paced.reason, names), until: nextRetryAt(now, [paced.retryAt]) })
      })

      /** The mean of some numbers; none of none. */
      const meanOf = (values: ReadonlyArray<number>) =>
        Arr.match(values, { onEmpty: () => Option.none<number>(), onNonEmpty: (some) => Option.some(some.reduce((sum, value) => sum + value, 0) / some.length) })

      /**
       * Each pool's room and what a start of each model would get now (`launchQuote`), in counts and shares. The models
       * are those `asked` names and those the fleet started on it lately; with none, the provider's without a model.
       * Providers in `skip` (no pool login here: the host's own answer) are left out. `sessionID` is the asker's, as a
       * start from it names its parent (a push's scope is its tree). Pools run concurrently and each is isolated by its
       * own time and error bound so one slow or dead provider never loses the others.
       */
      const available = Effect.fn("Pool.available")(function* (
        asked: ReadonlyArray<{ readonly providerID: string; readonly model?: string }>, skip: ReadonlySet<string>, sessionID: string,
      ) {
        const now = yield* Clock.currentTimeMillis
        const fleet = yield* fleetStore.read.pipe(
          Effect.timeoutOption("350 millis"),
          Effect.map(Option.getOrElse((): FleetModel.FleetState => ({ starts: [], peers: {} }))),
          Effect.catchCause(() => Effect.succeed<FleetModel.FleetState>({ starts: [], peers: {} })),
        )
        const busy = FleetModel.running(fleet, busyNow(now), now).busy
        const providers = Arr.dedupe([...Object.keys(config.providers), ...Object.keys(Option.getOrElse(Option.fromUndefinedOr(config.paced), () => ({})))]).filter((id) => !skip.has(id))
        const ownerOf = (id: string) => Option.fromUndefinedOr(measuredBy(config, id))
        const targetPools = every.filter((where) => providers.some((id) => Option.contains(ownerOf(id), where.id)))
        return yield* Effect.forEach(
          targetPools,
          (where) => {
            const mine = providers.filter((id) => Option.contains(ownerOf(id), where.id))
            const poolLabel = mine.join(", ")
            return Effect.gen(function* () {
              const accounts = status(yield* SynchronizedRef.get(where.pool), now, rulesOf(where.id))
              const names = yield* Effect.forEach(accounts, (account) => Effect.map(logins.label(where.id, account.credentialID), (label) => [account.credentialID, label]))
              const started = fleet.starts.flatMap((start) => Option.toArray(Option.map(Option.fromUndefinedOr(start.model), (model) => ({ providerID: start.providerID, model }))))
              const keys = Arr.dedupe([...asked, ...started].flatMap((each) =>
                Option.toArray(Option.liftPredicate(`${each.providerID}/${Option.getOrElse(Option.fromUndefinedOr(each.model), () => "*")}`, () => mine.includes(each.providerID)))))
              const models = Arr.match(keys, { onEmpty: () => mine.slice(0, 1).map((providerID) => `${providerID}/*`), onNonEmpty: (some) => some })
              const plans = yield* plansOf(where.id, accounts, now, Option.some(fleet))
              // Lazy once-per-pool completed-job cost history and per-scope standings, shared across all models of this pool.
              const cachedHistory = yield* Ref.make(Option.none<ReadonlyArray<{ readonly model: string; readonly at: number; readonly cost: number }>>())
              const history = Effect.flatMap(Ref.get(cachedHistory), Option.match({
                onSome: Effect.succeed,
                onNone: () => forecastHistory(where.id, now, Option.some(fleet)).pipe(Effect.tap((rows) => Ref.set(cachedHistory, Option.some(rows)))),
              }))
              const EMPTY_STANDINGS: StandingsEntry = {}
              const cachedStandings = new Map<string, StandingsEntry>()
              const standingsOf = (poolAccounts: ReadonlyArray<AccountStatus>, scopes: ReadonlyArray<string>, at: number) =>
                Effect.gen(function* () {
                  const scopeKey = scopes.join(",")
                  const prior = Option.fromUndefinedOr(cachedStandings.get(scopeKey))
                  if (Option.isSome(prior)) return prior.value
                  const computed = yield* Option.match(
                    Option.all({
                      rated: Option.filter(worth, () => noFreshEvidence(poolAccounts, at, scopes)),
                      provider: Arr.findFirst(PROVIDERS, (provider) => provider.integrations.includes(where.id)),
                    }),
                    {
                      onNone: () => Effect.succeed(EMPTY_STANDINGS),
                      onSome: ({ rated, provider }) => {
                        const accountIDs = poolAccounts.flatMap((account) => Option.toArray(Option.map(Option.liftPredicate(account.credentialID, (id) => id !== ""), AccountId.make)))
                        const activeWindows = provider.windows.filter((window) => !window.includes(":") || scopes.includes(window))
                        return rated.standings(provider.id, accountIDs, activeWindows, at).pipe(
                          Effect.map((byAccount): StandingsEntry => ({ standings: byAccount })),
                          Effect.orElseSucceed(() => EMPTY_STANDINGS),
                        )
                      },
                    },
                  )
                  cachedStandings.set(scopeKey, computed)
                  return computed
                })
              const shared: PoolSnapshot = { plans, history, standingsOf }
              const verdicts = yield* Effect.forEach(models, (name) => {
                const at = name.indexOf("/")
                // A variant (`#high`) is its model's: the model's holds and windows are the variant's too.
                const model = Option.liftPredicate(name.slice(at + 1).replace(/#.*$/u, ""), (id) => id !== "*")
                return Effect.map(launchQuote(where, name.slice(0, at), model, names.flat(), sessionID, Option.some(fleet), shared), (verdict) => ({ name, verdict }))
              })
              const read = accounts.flatMap((account) => Option.toArray(Option.fromUndefinedOr(account.reading)))
              const windows = Arr.dedupe(read.flatMap((reading) => reading.windows.map((window) => window.name))).map((name) => {
                const each = read.flatMap((reading) => reading.windows.filter((window) => window.name === name))
                return { name, left: Option.getOrElse(meanOf(each.map((window) => 1 - window.utilization)), () => 0), read: each.length }
              })
              const gaps = accounts.flatMap((account) => Option.toArray(Option.flatMap(
                Option.flatMap(Option.fromUndefinedOr(account.reading), (reading) => Option.fromUndefinedOr(reading.windows.find((window) => window.name === "7d"))),
                (week) => Option.map(Option.fromUndefinedOr(week.resetAt), (resetAt) => week.utilization - lineOf(resetAt, now, plans[account.credentialID])),
              )))
              const usable = accounts.filter((account) => !needsSignIn(account) && !Option.exists(Option.fromUndefinedOr(account.hold), (hold) => hold.kind === "record-unreadable" || hold.until > now))
              return {
                pool: poolLabel,
                logins: accounts.length,
                usable: usable.length,
                windows,
                readAt: Arr.match(read, { onEmpty: () => Option.none<number>(), onNonEmpty: (some) => Option.some(Math.min(...some.map((reading) => reading.at))) }),
                running: busy.filter((providerID) => mine.includes(providerID)).length,
                weekly: meanOf(gaps),
                models: verdicts,
              } satisfies Available.PoolAvailable
            }).pipe(
              Effect.timeoutOption(POOL_AVAILABLE_BOUND),
              Effect.map(Option.getOrElse(() => Available.unreadPool(poolLabel, "no answer within 750 ms"))),
              Effect.catchCause(() => Effect.succeed(Available.unreadPool(poolLabel, "the pool could not be read"))),
            )
          },
          { concurrency: 8 },
        )
      })

      const reserveLaunch = Effect.fn("Pool.reserveLaunch")(function* (input: LaunchRequest) {
        const id = launchKey(input.launchID)
        // A silent peer this start goes on past, with why: said in the admitted answer and the log.
        const skipped = new Map<string, string>()
        const held = (reason: string, reasonCode: "fleet-busy" | "fleet-unavailable" = "fleet-busy") =>
          Clock.currentTimeMillis.pipe(Effect.map((now): Pace => ({
            ok: false, measured: true, reason, reasonCode, retryAt: nextRetryAt(now, [now + UNREAD_RETRY_MS]), admission: "held", eligible: [],
          })))
        const poolID = Option.fromUndefinedOr(measuredBy(config, input.providerID))
        // A provider this host does not pace can spend accounts a peer paces (the peer's `paced`): the launch is still
        // reserved here, unpriced, so every host that paces it counts it once at its own estimate. This host does not hold
        // it; a reservation it cannot write holds it, as any launch's (launch-admission.md).
        if (Option.isNone(poolID)) {
          return yield* fleetStore.reserve({ id, providerID: input.providerID, model: input.model, unpaced: true, at: yield* Clock.currentTimeMillis }).pipe(
            Effect.as(UNPOOLED),
            Effect.catchTag("LaunchStoreUnavailable", (error) => held(error.message, "fleet-unavailable")),
          )
        }
        // The lease a launch round takes is its own provider's: its reset key, else its pool's own id (a provider with no
        // reset policy, Go's), never the default integration's, whose lease another host's claim or launch holds.
        const provider = Option.getOrElse(resetProvider(poolID.value), () => Option.getOrElse(resetKeyOf(input.providerID), (): ResetKey => poolID.value))
        // The pace's evidence is read first, outside the provider's lock (usage reads go out); under it the start is
        // decided on what the pool then holds, its reservation written, and nothing goes out.
        const admission = (round: AgreedRound) => Effect.gen(function* () {
          const warm = { starts: yield* fleetStore.starts, peers: Object.fromEntries(round.replies) } satisfies FleetModel.FleetState
          yield* paceOf(input.providerID, input.model, true, {}, "new-work", Option.some(warm), "read").pipe(Effect.ignoreCause)
          return yield* leases.lock(provider).withPermits(1)(decide(round))
        })
        /** Reserve the login admission picks for this start until its first request or the launch timeout. */
        const reserveStartLogin = (launchID: string, answer: Pace, at: number) =>
          Effect.gen(function* () {
            if (Option.isNone(Option.fromUndefinedOr(pooled(input.providerID)))) return
            const where = Option.fromUndefinedOr(poolOf(poolID.value))
            if (Option.isNone(where)) return
            const state = yield* SynchronizedRef.get(where.value.pool)
            const view = withReservations(poolID.value, state, at)
            const eligible = Option.fromUndefinedOr(answer.eligible)
            // A new launch has no source session cache to follow: an empty cache key matches no live entry.
            const choice = Option.fromUndefinedOr(
              rank(view, `\u0000new-launch:${launchID}`, at, rulesOf(poolID.value), "", answer.eligible, answer.paced ?? [])[0],
            )
            const login = Option.filter(choice, (each) =>
              !accountHeld(state, each, at) && Option.match(eligible, { onNone: () => true, onSome: (ids) => ids.includes(each) }))
            if (Option.isNone(login)) return
            const queue = queueOf(poolID.value)
            launchQueues.set(poolID.value, LaunchQueue.reserve(queue, { launchID, credentialID: login.value, at }, at, fleetConfig.settleMs))
          })
        const decide = (round: AgreedRound) => Effect.gen(function* () {
          const prior = Option.fromUndefinedOr((yield* fleetStore.starts).find((start) => start.id === id))
          const now = yield* Clock.currentTimeMillis
          if (Option.isSome(prior)) {
            if (prior.value.providerID !== input.providerID || prior.value.model !== input.model || prior.value.at + fleetConfig.settleMs <= now)
              return yield* held("the launch identity is already used or its reservation expired; decide the launch again")
            return { ok: true as const, measured: true, reason: "this launch already has its fleet reservation", admission: "ordinary" as const }
          }
          // Launches that reopen together go one at a time (launch-queue.ts): one asking before its turn waits for it.
          const queue = launchQueues.get(poolID.value) ?? LaunchQueue.EMPTY
          const turn = LaunchQueue.turnAt(queue, now)
          if (Option.isSome(turn)) {
            launchQueues.set(poolID.value, LaunchQueue.take(queue, turn.value, now))
            return turnHeld(turn.value, now)
          }
          for (const [peer, why] of round.skipped) skipped.set(peer, why)
          const live = { starts: yield* fleetStore.starts, peers: Object.fromEntries(round.replies) } satisfies FleetModel.FleetState
          // An orchestrator's forced start (`LaunchRequest.force`) is decided past the pool's spend-evenly lines, nothing else.
          const paced = yield* pace(input.providerID, input.model, input.sessionID, true, { forced: input.force === true }, "new-work", Option.some(live), "held")
          const [answer, queued] = LaunchQueue.settle(launchQueues.get(poolID.value) ?? LaunchQueue.EMPTY, paced, yield* Clock.currentTimeMillis)
          launchQueues.set(poolID.value, queued)
          if (!answer.ok) return { ...answer, retryAt: nextRetryAt(yield* Clock.currentTimeMillis, [answer.retryAt]) }
          const cost = Option.getOrElse(Option.map(Option.fromUndefinedOr(answer.forecast), (forecast) => forecast.cost), () => fleetConfig.startCost)
          const events = yield* FleetModel.Fleet.decide(live, FleetModel.RecordStart.make({ id, providerID: input.providerID, model: input.model, cost }), yield* Clock.currentTimeMillis)
          for (const event of events) {
            if (event._tag === "StartRecorded") yield* fleetStore.reserve(event.start)
          }
          yield* changed
          yield* fleetStore.record(events.filter((event) => event._tag !== "StartRecorded"), live)
          // A start placed by this pool keeps the login admission reserves for it until its first request or
          // its launch timeout (launch-queue.ts); the choice counts the starts admitted just before it.
          yield* reserveStartLogin(id, answer, yield* Clock.currentTimeMillis)
          if (skipped.size === 0) return answer
          const passed = `launch agreement skipped ${[...skipped].map(([peer, why]) => `${peer}: ${why}`).join("; ")}`
          yield* Effect.logWarning(`dotfiles-opencode.pool: ${input.providerID} ${input.model}: ${passed}`)
          return { ...answer, reason: `${answer.reason}; ${passed}` }
        })
        const decided = (outcome: RoundOutcome) => Match.value(outcome).pipe(
          Match.tag("Held", (refusal) => held(refusal.reason, refusal.reasonCode)),
          Match.tag("Agreed", (round) => Effect.gen(function* () {
            const left = round.expiresAt - (yield* Clock.currentTimeMillis)
            return yield* admission(round).pipe(Effect.timeoutOption(Math.max(1, left)), Effect.flatMap(Option.match({ onNone: () => held("launch agreement expired; decide again"), onSome: Effect.succeed })))
          })),
          Match.exhaustive,
        )
        // The fleet's agreement for the provider: every start that asks while one is sought or held shares it (one lease
        // ask and one report read of each peer for the lot), so no start waits on another's network calls.
        const agreed = Arr.match(peers.names, {
          onEmpty: () => decided(RoundOutcome.Agreed({ replies: [], skipped: new Map(), expiresAt: Number.POSITIVE_INFINITY })),
          onNonEmpty: () => Effect.acquireUseRelease(joinRound(provider, id, input.retry === true), (round) => Effect.flatMap(Deferred.await(round.outcome), decided), leaveRound),
        })
        return yield* agreed.pipe(
          Effect.catchTags({
            LaunchStoreUnavailable: (error) => held(error.message, "fleet-unavailable"),
            LoginsUnavailable: () => held("launch agreement has no readable quota accounts", "fleet-unavailable"),
          }),
        )
      })

      /** The host's launch rounds and the peers its launches found silent, shared by every instance on its leases. */
      const fleetOf = hostLaunches(leases)
      const isSilent = (peer: string, now: number) => Option.filter(Option.fromUndefinedOr(fleetOf.silent.get(peer)), (silence) => silence.until > now)
      /** A peer found silent and not heard since, however long ago: a retry's round passes it (`LaunchRound.retry`). */
      const wasSilent = (peer: string) => Option.fromUndefinedOr(fleetOf.silent.get(peer))
      /** The silence a round passes a peer by: any the peer was found in on a retry, else one still in its memory. */
      const silenceOf = (round: { readonly retry: boolean }, peer: string, now: number) =>
        Match.value(round.retry).pipe(Match.when(true, () => wasSilent(peer)), Match.orElse(() => isSilent(peer, now)))
      /** A peer that answered anything (a grant, a refusal, a report) is no longer remembered as silent. */
      const heard = (peer: string) => Effect.sync(() => { if (fleetOf.silent.delete(peer)) fleetOf.turns += 1 })
      /** A peer that gave no answer is remembered as silent for SILENT_PEER_MS from when it was found so, with why. */
      const fellSilent = (peer: string, why: string) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => {
        const dropped = fleetOf.unusable.delete(peer)
        if (dropped || Option.isNone(wasSilent(peer))) fleetOf.turns += 1
        if (Option.isNone(isSilent(peer, now))) fleetOf.silent.set(peer, { until: now + SILENT_PEER_MS, why })
      }))
      /** A peer that answered with something no launch can use (incompatible, legacy, or clock-skewed). */
      const noteUnusable = (peer: string, why: string) => Effect.sync(() => {
        const dropped = fleetOf.silent.delete(peer)
        const prior = fleetOf.unusable.get(peer)
        fleetOf.unusable.set(peer, why)
        if (dropped || prior !== why) fleetOf.turns += 1
      })
      /** A peer whose report is usable again is no longer remembered as unusable. */
      const clearUnusable = (peer: string) => Effect.sync(() => { if (fleetOf.unusable.delete(peer)) fleetOf.turns += 1 })

      /**
       * A start's share of the provider's round: the round sought or held now, unless it is closing (its lease ends
       * within a lease wait), after which a new one begins; else a new round, begun here and sought on its own fiber.
       */
      const joinRound = (provider: ResetKey, id: string, retry: boolean): Effect.Effect<LaunchRound> => Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const current = Option.fromUndefinedOr(fleetOf.rounds.get(provider))
        if (Option.isSome(current) && !current.value.closed && current.value.expiresAt - now > leaseWaitMs) {
          current.value.users += 1
          return current.value
        }
        if (Option.isSome(current)) {
          current.value.closed = true
          yield* Deferred.await(current.value.ended)
          return yield* joinRound(provider, id, retry)
        }
        const round: LaunchRound = {
          id, provider, requestedAt: now, expiresAt: now + leaseMs, users: 1, settled: false, closed: false, granted: [], retry,
          outcome: Deferred.makeUnsafe<RoundOutcome>(), ended: Deferred.makeUnsafe<void>(),
        }
        fleetOf.rounds.set(provider, round)
        yield* Effect.forkIn(seek(round).pipe(
          Effect.exit,
          Effect.flatMap((exit) => Effect.gen(function* () {
            const outcome = Exit.match(exit, {
              onSuccess: (found): RoundOutcome => found,
              onFailure: (cause): RoundOutcome => RoundOutcome.Held({ reason: `${AGREEMENT_UNAVAILABLE}${Cause.pretty(cause).split("\n")[0] ?? "it failed"}`, reasonCode: "fleet-unavailable" }),
            })
            round.settled = true
            yield* Deferred.succeed(round.outcome, outcome)
            // A held round holds no lease: it ends now, and a start after it seeks again.
            if (outcome._tag === "Held" || round.users === 0) yield* endRound(round)
          })),
        ), scope)
        return round
      })
      const leaveRound = (round: LaunchRound) => Effect.suspend(() => {
        round.users -= 1
        if (round.users === 0 && round.settled) return endRound(round)
        return Effect.void
      })
      /** The round ends: its lease is finished here at once, and released to the peers that granted it off the start's path. */
      const endRound = (round: LaunchRound) => Effect.suspend(() => {
        if (Deferred.isDoneUnsafe(round.ended)) return Effect.void
        if (fleetOf.rounds.get(round.provider) === round) fleetOf.rounds.delete(round.provider)
        return Effect.gen(function* () {
          yield* leases.finish(round.id)
          yield* Deferred.done(round.ended, Exit.void)
          yield* Effect.forkIn(Effect.forEach(round.granted, (peer) => peers.lease(peer, Lease.LeaseRelease.make({
            host: fleetConfig.host, id: round.id, provider: round.provider, grants: [],
          })).pipe(Effect.timeout(leaseWaitMs), Effect.ignore), { concurrency: Math.max(1, round.granted.length), discard: true }), scope)
        })
      })

      /**
       * Seek the fleet's agreement for a round: begin the lease here (under the provider's lock, in memory), ask each
       * peer for it, hold it, then read each peer's report. A peer remembered as silent is not asked, and one that
       * gives no answer is passed over and remembered; a refusal or an incompatible, legacy or skewed peer still holds.
       */
      const seek = (round: LaunchRound): Effect.Effect<RoundOutcome> => Effect.gen(function* () {
        const ask = { host: fleetConfig.host, id: round.id, provider: round.provider, grants: [], readAt: round.requestedAt, requestedAt: round.requestedAt, holdMs: leaseMs }
        const refusal = Option.fromUndefinedOr(yield* leases.lock(round.provider).withPermits(1)(leases.begin(fleetConfig.host, ask)))
        if (Option.isSome(refusal)) return RoundOutcome.Held({ reason: refusal.value, reasonCode: "fleet-busy" })
        const now = yield* Clock.currentTimeMillis
        const skipped = new Map<string, string>()
        const remembered = peers.names.flatMap((peer) => Option.toArray(Option.map(silenceOf(round, peer, now), (silence) => ({ peer, silence }))))
        for (const { peer, silence } of remembered) skipped.set(peer, silence.why)
        const answers = yield* Effect.forEach(peers.names.filter((peer) => !skipped.has(peer)), (peer) => peers.lease(peer, Lease.LeaseAsk.make(ask)).pipe(
          Effect.timeout(leaseWaitMs),
          Effect.tap(() => heard(peer)),
          Effect.map((answer) => {
            if (answer.granted) round.granted.push(peer)
            return { peer, answer: Option.some(answer), silence: "", answered: true }
          }),
          Effect.catchTags({
            PeerUnreachable: (error) => Effect.as(Match.value(error.answered === true).pipe(Match.when(true, () => noteUnusable(peer, error.message)), Match.orElse(() => fellSilent(peer, error.message))), { peer, answer: Option.none<Lease.LeaseAnswer>(), silence: error.message, answered: error.answered === true }),
            TimeoutError: () => Effect.as(fellSilent(peer, `no answer in ${leaseWaitMs / 1000}s`), { peer, answer: Option.none<Lease.LeaseAnswer>(), silence: `no answer in ${leaseWaitMs / 1000}s`, answered: false }),
          }),
        ), { concurrency: Math.max(1, peers.names.length) })
        // A peer that answered with no lease answer it can read is not silent: it holds as an incompatible one does.
        const passes = answers.every((item) => Option.isSome(item.answer) || !item.answered)
        // A peer remembered as silent counts as one that did not answer.
        const counted = [...answers, ...remembered.map(({ peer, silence }) => ({ peer, answer: Option.none<Lease.LeaseAnswer>(), silence: silence.why, answered: false }))]
        const decision = Lease.verdict(counted.map((item) => ({ peer: item.peer, answer: Option.getOrUndefined(item.answer) })), passes)
        if (decision._tag === "send") for (const item of counted) if (decision.passedOver.includes(item.peer)) skipped.set(item.peer, item.silence)
        if (decision._tag === "unreachable") return RoundOutcome.Held({ reason: `${AGREEMENT_UNAVAILABLE}${decision.peers.join(", ")}`, reasonCode: "fleet-unavailable" })
        if (decision._tag === "refused") return RoundOutcome.Held({ reason: `launch agreement held: ${decision.reasons.join("; ")}`, reasonCode: "fleet-busy" })
        if (!(yield* leases.hold(round.id))) return RoundOutcome.Held({ reason: "another host won the launch agreement; decide again", reasonCode: "fleet-busy" })
        // A peer the lease ask already skipped as silent is not waited on again: its silence spends one wait, not two.
        const replies = (yield* Effect.forEach(peers.names, (peer) => Effect.gen(function* () {
          if (skipped.has(peer)) return Option.none()
          const answered = yield* peers.report(peer).pipe(
            Effect.tap(() => heard(peer)),
            Effect.map(Option.some),
            Effect.catchTag("PeerUnreachable", (error) => Effect.gen(function* () {
              if (error.answered === true) {
                yield* noteUnusable(peer, error.message)
                return yield* error
              }
              yield* fellSilent(peer, error.message)
              skipped.set(peer, error.message)
              return Option.none<Report>()
            })),
          )
          if (Option.isNone(answered)) return Option.none()
          const report = answered.value
          const received = yield* Clock.currentTimeMillis
          const why = unusable(report, received)
          if (Option.isSome(why)) {
            yield* noteUnusable(peer, why.value)
            return yield* new PeerUnreachable({ peer, message: why.value })
          }
          yield* clearUnusable(peer)
          yield* sendFleet(FleetModel.TakeReport.make({ peer, report }))
          return Option.some([peer, { report, seenAt: received }] as const)
        }), { concurrency: Math.max(1, peers.names.length) })).flatMap(Option.toArray)
        return RoundOutcome.Agreed({ replies, skipped, expiresAt: round.expiresAt })
      }).pipe(
        Effect.catchTag("PeerUnreachable", (error) => Effect.succeed(RoundOutcome.Held({ reason: `${AGREEMENT_UNAVAILABLE}${error.peer}: ${error.message}`, reasonCode: "fleet-unavailable" }))),
      )

      const report = Effect.gen(function* () {
        const readings: Array<SharedReading> = []
        for (const { id, pool } of every) {
          const state = yield* SynchronizedRef.get(pool)
          for (const credentialID of state.credentials) {
            const reading = state.readings[credentialID]
            if (reading !== undefined) readings.push({ pool: id, credentialID, reading })
          }
        }
        const now = yield* Clock.currentTimeMillis
        // Each reporting provider's own record, under the field of its id: a failure leaves that field out.
        const records: Record<string, Schema.Json> = {}
        for (const service of providerServices) {
          const record = yield* Option.match(Option.fromUndefinedOr(service.report), {
            onNone: () => Effect.succeed(Option.none<Schema.Json>()),
            onSome: (report) => report.report.pipe(Effect.catchCause(() => Effect.succeed(Option.none<Schema.Json>()))),
          })
          if (Option.isSome(record)) records[service.provider.id] = record.value
        }
        const answer = { ...FleetModel.report(
          { ...yield* fleetStore.read, starts: yield* fleetStore.starts.pipe(Effect.orDie) },
          fleetConfig.host,
          now,
          fleetConfig.settleMs,
          readings,
          busyNow(now),
          records,
        ), launchProtocol: 1 as const, plans: yield* ownPlanRecords }
        // The tokens this host sent count in a peer's tally of the same accounts.
        return limits === undefined ? answer : { ...answer, limits: yield* limits.report }
      }).pipe(Effect.withSpan("Pool.report"))

      /**
       * A peer's reading of a login this pool lists, when it is newer than the
       * one held: the accounts are the same, and a reading is account-wide.
       */
      const merge = Effect.fn("Pool.merge")(function* (shared: SharedReading) {
        const target = poolOf(PoolId.make(shared.pool))
        if (target === undefined) return
        // The list is read again only when it is old: a pool that has not listed its logins yet does now.
        yield* refresh(target, false).pipe(Effect.ignore)
        const state = yield* SynchronizedRef.get(target.pool)
        if (!state.credentials.includes(shared.credentialID)) return
        const held = state.readings[shared.credentialID]
        if (held !== undefined && held.at >= shared.reading.at) return
        const reading = Option.fromUndefinedOr(asReading(shared.reading))
        if (Option.isNone(reading)) return
        yield* apply(target.pool, target.id, TakeReading.make({ credentialID: shared.credentialID, reading: reading.value, cause: reading.value.refusal?.cause ?? "the fleet reported this reading" }))
        if (limits !== undefined) yield* limits.observe(target.id, shared.credentialID, reading.value)
      })

      const mergeReports = (fleet: FleetModel.FleetState) =>
        Effect.forEach(Object.values(fleet.peers), (peer) => Effect.forEach(peer.report?.readings ?? [], merge, { discard: true }), {
          discard: true,
        })

      const pollPeer = (peer: string) =>
        peers.report(peer).pipe(
          Effect.matchEffect({
            onFailure: (error) => {
              const answered = Option.match(Option.fromUndefinedOr(error.answered), { onNone: () => ({}), onSome: (value) => ({ answered: value }) })
              return sendFleet(FleetModel.MissPeer.make({ peer, message: error.message, ...answered })).pipe(
                Effect.tap((events) =>
                  events.length === 0
                    ? Effect.void
                    : Effect.andThen(Effect.sync(() => { fleetOf.turns += 1 }), Effect.logWarning(`pool fleet: ${peer} cannot be read (${error.message}); the pace goes on without its new starts`)),
                ),
                Effect.tap(() => Match.value(error.answered === true).pipe(
                  Match.when(true, () => noteUnusable(peer, error.message)),
                  Match.orElse(() => clearUnusable(peer)),
                )),
                Effect.asVoid,
              )
            },
            onSuccess: (answer) =>
              Effect.gen(function* () {
                const missed = (yield* fleetStore.read).peers[peer]?.missed
                // Normalize each reporting provider's record onto this host's clock ONCE at arrival (Rule A),
                // leaving a record it cannot read untouched so the peer's pool data is never dropped (B5).
                const receivedAt = yield* Clock.currentTimeMillis
                const reporters = new Map(providerServices.flatMap((service) => Option.toArray(Option.map(Option.fromUndefinedOr(service.report), (report) => [String(service.provider.id), report] as const))))
                const normalizedReport: Report = {
                  ...answer,
                  ...Object.fromEntries(
                    Object.entries(answer).map(([field, value]) => [
                      field,
                      Option.match(Option.fromUndefinedOr(reporters.get(field)), {
                        onNone: () => value,
                        onSome: (report) => Option.getOrElse(report.normalize(value, receivedAt), () => value),
                      }),
                    ]),
                  ),
                }
                yield* sendFleet(FleetModel.TakeReport.make({ peer, report: normalizedReport }))
                // A peer that answers the poll is no longer remembered as silent: the next launch asks it.
                yield* heard(peer)
                yield* Option.match(unusable(normalizedReport, receivedAt), {
                  onNone: () => clearUnusable(peer),
                  onSome: (why) => noteUnusable(peer, why),
                })
                if (missed !== undefined) {
                  fleetOf.turns += 1
                  yield* Effect.logInfo(`pool fleet: ${peer} answers again`)
                }
                yield* Effect.forEach(answer.readings, merge, { discard: true })
                if (limits !== undefined && answer.limits !== undefined) yield* limits.takePeer(peer, answer.limits)
              }),
          }),
        )

      const poll = Effect.forEach(
        peers.names,
        (peer) =>
          sendFleet(FleetModel.ClaimPoll.make({ peer, everyMs: fleetConfig.pollMs / 2 })).pipe(
            Effect.flatMap((claimed) => (claimed.length === 0 ? Effect.void : pollPeer(peer))),
          ),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.withSpan("Pool.poll"))

      const fleetStatus = Effect.gen(function* () {
        const state = yield* fleetStore.read
        const now = yield* Clock.currentTimeMillis
        return {
          host: fleetConfig.host,
          starts: FleetModel.ownStarts(state, now, fleetConfig.settleMs).length,
          settleMinutes: fleetConfig.settleMs / 60_000,
          peers: FleetModel.peers(state, peers.names, now, fleetConfig.settleMs),
          // Which line the pace is on: the fleet's shared one, or the week's own while a peer cannot be read.
          line: FleetPlans.lineText((yield* lineRecords(now)).source),
        } satisfies FleetStatus
      }).pipe(Effect.withSpan("Pool.fleet"))

      const poolsStatus = Effect.gen(function* () {
        const answer: Record<string, PoolsStatus[string]> = {}
        for (const where of every) {
          const { id, pool } = where
          const pacedOnly = !placedPools.has(id)
          if (pacedOnly) yield* refresh(where, false).pipe(Effect.ignore)
          const now = yield* Clock.currentTimeMillis
          const snapshot = status(withReservations(id, yield* SynchronizedRef.get(pool), now), now, rulesOf(id))
          const accounts = yield* Match.value(pacedOnly).pipe(
            Match.when(false, () => Effect.succeed(snapshot)),
            Match.orElse(() => Effect.forEach(snapshot, (account) => Effect.gen(function* () {
              if (Option.isSome(Option.fromUndefinedOr(account.reading)) && !staleTracked(account, now)) return { ...account, measurement: "measured" as const }
              const failed = yield* Option.match(Option.fromUndefinedOr(account.usageReadFailure), {
                onSome: (failure) => Effect.succeed(Option.some(failure)),
                onNone: () => ledger.firstReadingFailure(id, account.credentialID),
              })
              return { ...account, measurement: "unmeasured" as const, ...Option.match(failed, {
                onNone: () => ({}), onSome: (usageReadFailure) => ({ usageReadFailure }),
              }) }
            }))),
          )
          const sources = yield* sourcesOf(id)
          answer[id] = { accounts, ...(sources.length === 0 ? {} : { sources }) }
        }
        return answer
      }).pipe(Effect.withSpan("Pool.status"))

      const alerts = Effect.gen(function* () {
        const lost: Array<LostLogin> = []
        const outages: Array<RefreshOutage> = []
        for (const { id } of every) {
          const now = yield* Clock.currentTimeMillis
          for (const store of yield* refreshesOf(id)) {
            lost.push(...store.lost.map((login) => ({ pool: id, ...login })))
            const out = outage(store.record, now, config.refreshOutageMs ?? OUTAGE_AFTER_MS)
            if (out !== undefined) outages.push({ pool: id, dir: store.dir, ...out })
          }
        }
        return { lost, outages }
      }).pipe(Effect.withSpan("Pool.alerts"))

      const refreshLogins = Effect.fn("Pool.refreshLogins")(function* (id: PoolId) {
        const where = poolOf(id)
        if (where === undefined) return
        yield* refresh(where, true).pipe(Effect.ignore)
        yield* changed
      })

      return {
        place,
        admissionQuote,
        moving,
        confirmed,
        admitActive,
        refreshLogins,
        responded,
        retry,
        release,
        endForce,
        stepEnded,
        keepWarmSpent,
        limits: limitsAnswer,
        follow,
        sweep,
        pace,
        status: poolsStatus,
        session,
        alerts,
        logins: sessionLogins,
        started,
        reserveLaunch,
        reservedLogin: (launchID: string) => Effect.gen(function* () {
          const id = launchKey(launchID)
          const now = yield* Clock.currentTimeMillis
          for (const queue of launchQueues.values()) {
            const found = LaunchQueue.reservedOn(queue, id, now, fleetConfig.settleMs)
            if (Option.isSome(found)) return Option.some(found.value.credentialID)
          }
          return Option.none<string>()
        }),
        available,
        changes: Effect.map(Ref.get(changeCount), (count) => count + fleetOf.turns),
        holds: heldRows,
        lift,
        bindLaunch: Effect.fn("Pool.bindLaunch")(function* (launchID: string, sessionID: string) {
          const id = launchKey(launchID)
          const now = yield* Clock.currentTimeMillis
          for (const [poolID, queue] of launchQueues) {
            const bound = LaunchQueue.bind(queue, id, sessionID, now, fleetConfig.settleMs)
            if (bound !== queue) launchQueues.set(poolID, bound)
          }
          yield* sendFleet(FleetModel.BindStart.make({ id, sessionID }))
        }),
        // The pool a run is forced on: the one that paces its provider, else a provider whose data gates its own starts
        // (`admission.gated`), on its own id, where that provider's start gate reads it (fleet.ts `forcedOn`).
        forceRun: ({ providerID, sessionID, force }) => Option.match(Option.filter(Option.orElse(Option.map(Option.fromUndefinedOr(measuredBy(config, providerID)), (pool): string => pool), () => Option.as(Arr.findFirst(PROVIDERS, (provider) => provider.admission.gated === true && provider.integrations.includes(providerID)), providerID)), () => force !== false), {
          // A new start that did not ask force unforces the run; a provider no pool paces forces nothing.
          onNone: () => Effect.as(Option.match(Option.liftPredicate(force === false, Boolean), { onNone: () => Effect.void, onSome: () => endForce(sessionID) }), {} satisfies ForceRunAnswer),
          onSome: (pool) => sendFleet(FleetModel.ForceRun.make({ sessionID, pool })).pipe(Effect.as<ForceRunAnswer>({ pool })),
        }),
        stepStarted,
        busy: Effect.map(Clock.currentTimeMillis, busyNow),
        report,
        poll,
        fleet: fleetStatus,
        reviewResets,
        followAnswers,
        resets: resetsStatus,
        lease,
        push,
        reviewPushes,
      }
    }),
  )
