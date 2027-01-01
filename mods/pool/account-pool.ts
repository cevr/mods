// One provider's logins as one pool, keyed by its integration (PoolId): which
// accounts it has, which are held and why, the readings and priced steps
// placement reads, and where each session's run and cache are.
//
// The holds, readings, steps and caches are its ledger: the next process reads
// them back (the Ledger contract in service.ts), so a restart moves no session
// off the account its cache is on. Pins and placements are this process's own.
//
// The AccountPool decider, made for the pool's rules (its cache life), and
// each command it decides with its events and rejections, in the order a
// request meets them.
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import type { Decider } from "@dotfiles/decider/decider"
import {
  cachedOn,
  DEFAULT_HOLD_MS,
  held,
  heldFor,
  liveHold,
  Mark,
  modelHold,
  markKept,
  PIN_IDLE_MS,
  placedKey,
  placedOn,
  rank,
  pingCache,
  requestCache,
  type RequestCache,
  RequestKind,
  type Rules,
  Step,
  stepIdentity,
  WINDOW_MS,
} from "./accounts.ts"
import { carryOver, causeOnlyMark, failedUsageReadCause, QuotaReading, RefusalScope, TRACKED_WINDOWS, UsageReadFailure, usageBackoffMs, windowReading } from "./quota.ts"
import { SIGN_IN_REASON, tryAgainAt } from "./usage-text.ts"
import { Hold } from "./status.ts"
import { clampHoldEnd, eachLoginText, holdRecheckAt, pendingRecoveryAt, RecoveryAttempt, recoveryDelay, spentWindowCause, spentWindowOf } from "./hold.ts"

/** One pool: the integration whose logins it holds (its id). Several providers may share one. */
export const PoolId = Schema.String.pipe(Schema.brand("PoolId"))
export type PoolId = typeof PoolId.Type

/** A model the provider refuses from this host's region: when that was learned, and when the mark lapses by itself. */
export const RegionMark = Schema.Struct({ at: Schema.Finite, until: Schema.Finite })
export type RegionMark = typeof RegionMark.Type

/** The live region mark of `model`, if any. */
export const regionOf = (state: Pick<AccountPoolState, "regions">, model: string, now: number): Option.Option<RegionMark> =>
  Option.filter(Option.fromUndefinedOr(state.regions[model]), (mark) => mark.until > now)


export const AccountPoolState = Schema.Struct({
  /** Accounts in pool order: the provider's logins, as its integration lists them, then each outside store's. */
  credentials: Schema.Array(Schema.String),
  holds: Schema.Record(Schema.String, Hold),
  /** The models the provider refused on an account alone, by account then model: the account serves its other models. */
  modelHolds: Schema.Record(Schema.String, Schema.Record(Schema.String, Hold)),
  readings: Schema.Record(Schema.String, QuotaReading),
  /** Latest failed bounded usage read per login (in-memory, cleared by a newer successful usage read). */
  usageReadFailures: Schema.Record(Schema.String, UsageReadFailure),
  /** Priced steps in the window, oldest first. */
  steps: Schema.Array(Step),
  /** The pin of each running session. */
  runs: Schema.Record(Schema.String, Mark),
  /** Where each session last sent a request: its cache lives there for a while. */
  recent: Schema.Record(Schema.String, Mark),
  /** The account each session's newest request of each kind went out on, by `sessionID:kind`. */
  placed: Schema.Record(Schema.String, Schema.String),
  /**
   * The models the provider refuses from this host's region, by model: on every login of the pool alike, so no login
   * or wait changes it. Each lapses at its `until` (a model hold's length), and a lift by hand clears it sooner.
   */
  regions: Schema.Record(Schema.String, RegionMark),
})
export type AccountPoolState = typeof AccountPoolState.Type

/** The part of the state the ledger keeps between processes. */
export type LedgerState = Pick<AccountPoolState, "holds" | "readings" | "steps" | "recent"> & Partial<Pick<AccountPoolState, "modelHolds" | "regions">>

export const empty: AccountPoolState = { credentials: [], holds: {}, modelHolds: {}, readings: {}, usageReadFailures: {}, steps: [], runs: {}, recent: {}, placed: {}, regions: {} }

/**
 * A pool that starts from the ledger a previous process wrote, each session's
 * cache where it was. Its first PruneLedger drops what has expired since (a
 * cache mark older than its lifetime and the provider's among it), from the
 * ledger too.
 */
export const restored = (ledger: LedgerState): AccountPoolState => ({
  ...empty,
  holds: ledger.holds,
  modelHolds: ledger.modelHolds ?? {},
  regions: Option.getOrElse(Option.fromUndefinedOr(ledger.regions), () => ({})),
  readings: ledger.readings,
  steps: [...ledger.steps].sort((left, right) => left.at - right.at),
  recent: ledger.recent,
})

// ── ListLogins ──
// The provider's logins were read: they are the pool's accounts, in order.

export const ListLogins = Schema.TaggedStruct("ListLogins", {
  /** The integration's subscription logins in its order, then each outside store's. */
  credentials: Schema.Array(Schema.String),
})
export interface ListLogins extends Schema.Schema.Type<typeof ListLogins> {}

export const LoginsListed = Schema.TaggedStruct("LoginsListed", {
  credentials: Schema.Array(Schema.String),
})
export interface LoginsListed extends Schema.Schema.Type<typeof LoginsListed> {}

export declare namespace ListLogins {
  export type Rejections = never
}

const same = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((credentialID, index) => credentialID === right[index])

/** The list as read; nothing when the pool already holds exactly these accounts. */
const listLogins = (state: AccountPoolState, command: ListLogins): Effect.Effect<ReadonlyArray<LoginsListed>> =>
  Effect.succeed(same(state.credentials, command.credentials) ? [] : [LoginsListed.make({ credentials: command.credentials })])

// ── PlaceRequest ──
// A model request of a session goes out: on the run's pin while its account
// is not held and its admission leaves it eligible (`eligible`), else on the
// first account of a new placement, which keeps the
// account its cache is on while the cache lives. A session with no cache of its
// own that reads another's (a fork reads its source's) keeps that one's account.
// A session whose agent keeps a shorter lifetime than the provider's asks for
// the provider's once it has outlived its own (`requestCache`).

export const PlaceRequest = Schema.TaggedStruct("PlaceRequest", {
  sessionID: Schema.String,
  kind: RequestKind,
  /** How long its agent keeps the request's cache when it keeps its own lifetime (ms); else the provider's. */
  cacheLifeMs: Schema.optionalKey(Schema.Number),
  /** The longer lifetime its agent's session earns once its prompt has grown (lifetimes.ts `grownLifetime`). */
  grown: Schema.optionalKey(Schema.Struct({ atTokens: Schema.Number, lifeMs: Schema.Number })),
  /** The session's prompt size as the host's session store keeps it (its newest step's usage); `grown` is judged by it. */
  promptTokens: Schema.optionalKey(Schema.Number),
  /** The session whose cache the request reads when the session has none of its own: a fork's source. */
  cacheOf: Schema.optionalKey(Schema.String),
  /**
   * The accounts the request's admission leaves eligible for its model
   * (pace.ts `eligibleFor`): the run's pin and its cache hold only on one of
   * them. Absent: the admission named none (unmeasured), every account is.
   */
  eligible: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The logins the admission left out for its pace alone (pace.ts `Pace.paced`): the run's cache keeps one of them
   * while it is under the soft quota warning (placement.ts `SOFT_QUOTA_WARNING`).
   */
  paced: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The model it asks for: a compaction stays on its warm login only while that login serves the model. */
  model: Schema.optionalKey(Schema.String),
})
export interface PlaceRequest extends Schema.Schema.Type<typeof PlaceRequest> {}

/**
 * The request goes out on `credentialID`; the session's run is pinned there
 * from `at` (epoch ms), and its cache lives there for `cacheLifeMs` when its
 * agent keeps its own lifetime (the provider's once the session has
 * `outlived` it), else for the provider's.
 */
export const RequestPlaced = Schema.TaggedStruct("RequestPlaced", {
  sessionID: Schema.String,
  kind: RequestKind,
  credentialID: Schema.String,
  at: Schema.Number,
  cacheLifeMs: Schema.optionalKey(Schema.Number),
  outlived: Schema.optionalKey(Schema.Boolean),
})
export interface RequestPlaced extends Schema.Schema.Type<typeof RequestPlaced> {}

/** The pool has no account to place the request on: the provider lists no login. */
export class NoAccount extends Schema.TaggedError<NoAccount>()("NoAccount", {
  sessionID: Schema.String,
  kind: RequestKind,
}) {}

/**
 * Every account of the pool is held: the request goes out on none, since each
 * would be refused. The first opens at `retryAt` (epoch ms), the soonest hold's
 * end, as the pace's "all pool accounts are held" names it.
 */
export class AccountsHeld extends Schema.TaggedError<AccountsHeld>()("AccountsHeld", {
  sessionID: Schema.String,
  kind: RequestKind,
  retryAt: Schema.Finite,
  /** When every account is held for a new sign-in, those accounts (no time opens them; only a sign-in does); else none. */
  signIn: Schema.Array(Schema.String),
  /** The model every account refused, when some account is held for it alone: the others serve its other models. */
  model: Schema.optionalKey(Schema.String),
  /** With `model`, in a pool of several: each login's own hold (`eachLoginText`). */
  logins: Schema.optionalKey(Schema.String),
  /** The line that says how the owner renews the sign-in (`renewLine`), when the pool knows its provider and host. */
  renew: Schema.optionalKey(Schema.String),
}) {}

/**
 * The turn's end a held pool names: the pace's words, and when the first account opens; or, when every account
 * needs a new sign-in, which ones; or, when the provider refused only the request's model somewhere, that model.
 */
export const heldMessage = (error: AccountsHeld): string => {
  // A sign-in letter says how to renew it, never which login: no id or label is in a letter.
  if (error.signIn.length > 0)
    return Option.match(Option.fromUndefinedOr(error.renew), {
      onNone: () => `dotfiles-opencode.pool: ${SIGN_IN_REASON}; ${tryAgainAt(error.retryAt)} if a login is signed in.`,
      onSome: (renew) => `dotfiles-opencode.pool: the request is held: ${renew}; ${tryAgainAt(error.retryAt)} if a login is signed in.`,
    })
  return Option.match(Option.fromUndefinedOr(error.model), {
    onNone: () => `dotfiles-opencode.pool: all pool accounts are held; ${tryAgainAt(error.retryAt)}`,
    onSome: (model) =>
      `dotfiles-opencode.pool: every pool account is held or refused ${model} (the provider's refusal of that model; its other models still go out)${Option.getOrElse(Option.fromUndefinedOr(error.logins), () => "")}; ${tryAgainAt(error.retryAt)}`,
  })
}

/** Until when a request of `model` is held on an account: the later of its own hold and the model's there; none when it is not. */
const heldUntil = (state: AccountPoolState, credentialID: string, now: number, model: Option.Option<string>): Option.Option<number> => {
  const own = Option.filter(Option.fromUndefinedOr(state.holds[credentialID]), (hold) => liveHold(hold, now)).pipe(Option.map((hold) => hold.until))
  const scoped = Option.flatMap(model, (id) => modelHold(state, credentialID, id, now)).pipe(Option.map((hold) => hold.until))
  return Arr.match([...Option.toArray(own), ...Option.toArray(scoped)], {
    onEmpty: () => Option.none(),
    onNonEmpty: (untils) => Option.some(Math.max(...untils)),
  })
}

/** The refusal of a pool whose every account is held (for `model`): the first to open, or the sign-ins every one needs. */
const heldPool = (state: AccountPoolState, sessionID: string, kind: RequestKind, now: number, model = Option.none<string>()): AccountsHeld => {
  const everySignIn = state.credentials.every((credentialID) =>
    Option.exists(Option.fromNullishOr(state.holds[credentialID]), (hold) => hold.kind === "signin"))
  const scoped = Option.filter(model, () => state.credentials.some((credentialID) => !held(state, credentialID, now)))
  const logins = eachLoginText(state.credentials.map((credentialID) => ({
    credentialID,
    own: Option.filter(Option.fromUndefinedOr(state.holds[credentialID]), (hold) => liveHold(hold, now)),
    model: Option.flatMap(model, (id) => modelHold(state, credentialID, id, now)),
    spent: [],
  })), Option.getOrUndefined(model))
  return new AccountsHeld({
    sessionID,
    kind,
    retryAt: Math.min(...state.credentials.map((credentialID) => Option.getOrElse(heldUntil(state, credentialID, now, model), () => now))),
    signIn: [...state.credentials].sort().filter(() => everySignIn),
    ...Option.match(scoped, { onNone: () => ({}), onSome: (model) => ({ model }) }),
    ...Option.match(Option.liftPredicate(logins, (text) => text !== "" && Option.isSome(scoped)), { onNone: () => ({}), onSome: (logins) => ({ logins }) }),
  })
}

/**
 * The provider refuses the request's model from this host's region (`regions`): no login serves it and no wait opens
 * it, so the request is refused at once, never held to wait. `learnedAt`: when the pool learned it; `until`: when the
 * mark lapses by itself.
 */
export class ModelUnavailable extends Schema.TaggedError<ModelUnavailable>()("ModelUnavailable", {
  sessionID: Schema.String,
  kind: RequestKind,
  model: Schema.String,
  learnedAt: Schema.Finite,
  until: Schema.Finite,
}) {}

/**
 * The pool's refusal when every account is held now for a request of `model`, as placing it would fail; none while
 * one is free. An account the provider refused that model on alone is held for it, and only for it.
 */
export const everyHeld = (state: AccountPoolState, sessionID: string, kind: RequestKind, now: number, model = Option.none<string>()): Option.Option<AccountsHeld> =>
  Option.liftPredicate(state.credentials, (credentials) => credentials.length > 0 && credentials.every((credentialID) => heldFor(state, credentialID, now, model))).pipe(
    Option.map(() => heldPool(state, sessionID, kind, now, model)),
  )

export declare namespace PlaceRequest {
  export type Rejections = NoAccount | AccountsHeld | ModelUnavailable
}

const placeRequest = (
  rules: Rules,
  state: AccountPoolState,
  command: PlaceRequest,
  now: number,
): Effect.Effect<ReadonlyArray<RequestPlaced>, NoAccount | AccountsHeld | ModelUnavailable> => {
  const region = Option.flatMap(Option.fromUndefinedOr(command.model), (model) => Option.map(regionOf(state, model, now), (mark) => ({ model, mark })))
  if (Option.isSome(region))
    return Effect.fail(new ModelUnavailable({ sessionID: command.sessionID, kind: command.kind, model: region.value.model, learnedAt: region.value.mark.at, until: region.value.mark.until }))
  const pin = state.runs[command.sessionID]
  const pinned =
    pin !== undefined &&
    now - pin.at < PIN_IDLE_MS &&
    state.credentials.includes(pin.credentialID) &&
    !held(state, pin.credentialID, now) &&
    Option.match(Option.fromUndefinedOr(command.eligible), { onNone: () => true, onSome: (ids) => ids.includes(pin.credentialID) })
      ? pin.credentialID
      : undefined
  // A compaction reads the session's cached prefix once and writes a short summary: it stays on the login the cache
  // lives on while that login is not held, even one the admission leaves out for new work (a pace move, not a
  // refusal). Moved, it would read the whole prefix uncached.
  const warm = cachedOn(state, command.sessionID, now, rules, Option.fromUndefinedOr(command.cacheOf)).pipe(
    Option.filter((id) => command.kind === "compaction" && state.credentials.includes(id) && !heldFor(state, id, now, Option.fromUndefinedOr(command.model))),
  )
  const choice = Option.getOrUndefined(warm) ?? pinned ?? rank(state, command.sessionID, now, rules, command.cacheOf, command.eligible, command.paced)[0]
  if (choice === undefined) return Effect.fail(new NoAccount({ sessionID: command.sessionID, kind: command.kind }))
  // Placement ranks held accounts last: a held choice means every account is held.
  if (held(state, choice, now)) return Effect.fail(heldPool(state, command.sessionID, command.kind, now))
  const asked = () => requestCache(rules, state.recent[command.sessionID], command.cacheLifeMs, now, Option.fromUndefinedOr(command.grown), Option.filter(Option.fromUndefinedOr(command.promptTokens), () => Option.isNone(Option.fromUndefinedOr(command.cacheOf))))
  const cache = Match.value(command.kind).pipe(
    Match.when("generate", () => pingCache(Option.fromUndefinedOr(state.recent[command.sessionID]), asked)),
    Match.orElse(asked),
  )
  return Effect.succeed([
    RequestPlaced.make({ sessionID: command.sessionID, kind: command.kind, credentialID: choice, at: now, ...cacheFields(cache) }),
  ])
}

// ── TakeReading ──
// A reading of one account came in. A live refusal holds the account until the
// refusal's time; a window read as exhausted holds it until that window resets.
// A reading taken after a hold inferred from exhausted windows can lift it.
// It cannot lift a live provider refusal: another request (such as a title)
// may have left before the 429 and reported room when it finally answered.

export const TakeReading = Schema.TaggedStruct("TakeReading", {
  freshUsage: Schema.optionalKey(Schema.Boolean),
  /** The appointment reserved before I/O, not a cached or broadcast reading. */
  recovery: Schema.optionalKey(RecoveryAttempt),
  credentialID: Schema.String,
  reading: QuotaReading,
  /** Why the reading holds the login, in a few words the hold keeps. */
  cause: Schema.optionalKey(Schema.String),
})
export interface TakeReading extends Schema.Schema.Type<typeof TakeReading> {}

/**
 * The account's newest reading, and the hold it sets, when it holds the
 * account longer than it is held now. A hold only grows: a shorter refusal
 * never frees an account a longer one holds; only a reading showing room
 * lifts one (HoldCleared).
 */
export const ReadingTaken = Schema.TaggedStruct("ReadingTaken", {
  credentialID: Schema.String,
  reading: QuotaReading,
  hold: Schema.optionalKey(Hold),
})
export interface ReadingTaken extends Schema.Schema.Type<typeof ReadingTaken> {}

export declare namespace TakeReading {
  export type Rejections = never
}

const refusalEnd = (hold: Option.Option<Hold>): number =>
  hold.pipe(Option.flatMap((entry) => Option.fromUndefinedOr(entry.refusedUntil)), Option.getOrElse(() => 0))

const readingHold = (
  current: Option.Option<Hold>,
  refused: Option.Option<{ readonly kind: Hold["kind"]; readonly until: number; readonly cause?: string; readonly causeOnly?: boolean }>,
  until: number,
  now: number,
  cause: string,
): Option.Option<Hold> => {
  const previous = Option.getOrElse(Option.map(current, (hold) => hold.until), () => 0)
  const before = refusalEnd(current)
  const reported = Option.getOrElse(Option.map(refused, (hold) => hold.until), () => 0)
  const refusedUntil = Math.max(before, reported)
  const grows = until > Math.max(previous, now)
  if (!grows && refusedUntil <= Math.max(before, now)) return Option.none()
  const kind = Option.getOrElse(
    Option.map(Option.filter(current, (hold) => hold.kind === "signin" || hold.kind === "record-unreadable" || !grows), (hold) => hold.kind).pipe(Option.orElse(() => Option.map(refused, (hold) => hold.kind))),
    (): Hold["kind"] => "usage-limit",
  )
  const why = Option.match(refused, {
    onNone: () => Option.getOrElse(Option.flatMap(current, (hold) => Option.fromUndefinedOr(hold.cause)), () => cause),
    onSome: (entry) => Option.getOrElse(Option.fromUndefinedOr(entry.cause), () => cause),
  })
  const causeOnly = Option.match(refused, {
    onNone: () => Option.exists(current, (hold) => hold.causeOnly === true),
    onSome: (entry) => entry.causeOnly === true,
  })
  return Option.some(Hold.make({
    kind,
    at: now,
    until: Math.max(previous, until),
    cause: why,
    ...causeOnlyMark(causeOnly || failedUsageReadCause(why)),
    ...Option.match(Option.flatMap(current, (hold) => Option.fromUndefinedOr(hold.rawKind)), {
      onNone: () => ({}), onSome: (rawKind) => ({ rawKind }),
    }),
    ...Option.match(Option.filter(Option.some(refusedUntil), (at) => at > now), { onNone: () => ({}), onSome: (at) => ({ refusedUntil: at }) }),
  }))
}

const takeReading = (
  state: AccountPoolState,
  command: TakeReading,
  now: number,
): Effect.Effect<ReadonlyArray<ReadingTaken | HoldCleared | RecoveryScheduled>> => {
  const { credentialID } = command
  const reading = carryOver(state.readings[credentialID], command.reading)
  const refusal = reading.refusal
  const cause = Option.getOrElse(Option.fromUndefinedOr(command.cause), () => "its reading")
  const refused =
    refusal !== undefined && (refusal.until === undefined || refusal.until > now)
      ? { kind: refusal.kind, until: refusal.until ?? now + DEFAULT_HOLD_MS, ...Option.match(Option.fromUndefinedOr(refusal.cause), { onNone: () => ({}), onSome: (cause) => ({ cause }) }), ...causeOnlyMark(refusal.causeOnly === true) }
      : undefined
  // Only a REPORTED tracked window holds the account, until its own reset: a
  // window of one model's own (`7d:<model>`) never does (the other models'
  // requests still go out on it), nor one the pool does not know (shown, not
  // binding), nor an ABSENT or UNKNOWN one, which has no reset to wait for.
  const exhausted = TRACKED_WINDOWS.flatMap((name) => Match.value(windowReading(reading, name)).pipe(
    Match.tag("Reported", ({ window }) => Arr.filter(Option.toArray(Option.fromUndefinedOr(window.resetAt)), (resetAt) => window.utilization >= 1 && resetAt > now)),
    Match.orElse(() => []),
  )).reduce<number | undefined>((latest, resetAt) => Math.max(latest ?? 0, resetAt), undefined)
  const until = Math.max(refused?.until ?? 0, exhausted ?? 0)
  const current = Option.fromUndefinedOr(state.holds[credentialID])
  // A late successful title is not a sign-in. Only a new usage-endpoint
  // sample, obtained after the auth adapter resolved the login, can lift it.
  const signedIn = Option.exists(current, (hold) => hold.kind === "signin" &&
    Option.isNone(Option.fromUndefinedOr(command.reading.refusal)) &&
    Option.exists(Option.fromUndefinedOr(command.reading.usage), (usage) => usage.at > hold.at))
  const recovered = Option.filter(current, (hold) => hold.kind === "record-unreadable")
  const attempted = Option.fromUndefinedOr(command.recovery)
  const reservation = Option.flatMap(attempted, (attempt) => Option.filter(recovered, (hold) => holdRecheckAt(hold) === attempt.until))
  const checked = Option.match(attempted, {
    onNone: () => Option.filter(recovered, (hold) => holdRecheckAt(hold) <= now),
    onSome: () => reservation,
  })
  const repaired = command.freshUsage === true && Option.exists(checked, (hold) =>
    Option.isNone(Option.fromUndefinedOr(command.reading.refusal)) &&
    Option.exists(Option.fromUndefinedOr(command.reading.usage), (usage) =>
      usage.at >= Option.getOrElse(Option.map(attempted, (attempt) => attempt.at), () => Math.max(hold.at, holdRecheckAt(hold)))))
  const prior = Option.filter(current, () => !signedIn && !repaired)
  // Cached readings cannot overwrite the raw recovery row while it is still binding.
  const waitingForRecovery = Option.exists(recovered, () => !repaired)
  const shrunk = Option.filter(
    prior,
    (entry) =>
      !waitingForRecovery &&
      entry.kind === "usage-limit" &&
      refusalEnd(prior) <= now &&
      command.reading.at > entry.at &&
      until > now &&
      until < entry.until,
  )
  const made = Option.match(Option.filter(Option.some(prior), () => !waitingForRecovery), {
    onNone: () => Option.none<Hold>(),
    onSome: (entry) =>
      Option.orElse(
        Option.map(shrunk, () => Hold.make({ kind: "usage-limit", at: now, until, cause: command.cause ?? Option.getOrUndefined(Option.flatMap(entry, (hold) => Option.fromUndefinedOr(hold.cause))) ?? cause })),
        () => readingHold(entry, Option.fromUndefinedOr(refused), until, now, cause),
      ),
  })
  // A usage-limit hold that waits out a spent window names it and its reset, and keeps it: the window's reset, not
  // MAX_REFUSAL, bounds it when it is read back (hold.ts `withinWindow`), so a spent month's hold reads back whole.
  const hold = Option.map(made, (entry) => Option.match(Option.filter(
    Option.orElse(spentWindowOf(reading, entry.until), () => Option.filter(Option.flatMap(current, (before) => Option.fromUndefinedOr(before.window)), (window) => window.resetAt >= entry.until)),
    () => entry.kind === "usage-limit",
  ), {
    onNone: () => entry,
    onSome: (window): Hold => ({ ...entry, window, cause: spentWindowCause(window, Option.flatMap(Option.fromUndefinedOr(refused), (refusal) => Option.fromUndefinedOr(refusal.cause))) }),
  }))
  const lifts = Option.isNone(hold) && (signedIn || repaired ||
    (until <= now && refusalEnd(current) <= now && Option.exists(current, (hold) => hold.kind === "usage-limit" && command.reading.at > hold.at)))
  const next = Option.flatMap(reservation, (hold) => Option.flatMap(Option.fromUndefinedOr(refused), (refusal) => {
    const reported = Option.getOrElse(Option.fromUndefinedOr(command.reading.refusal?.until), () => now + recoveryDelay(refusal.kind))
    const end = clampHoldEnd(reported, now)
    if (end <= now) return Option.none()
    return Option.some(RecoveryScheduled.make({ credentialID, hold: { ...hold, until: end, cause: hold.cause ?? "the hold record needs fresh usage" } }))
  }))
  return Effect.succeed([
    ReadingTaken.make({
      credentialID,
      reading,
      ...Option.match(hold, { onNone: () => ({}), onSome: (hold) => ({ hold }) }),
    }),
    ...[HoldCleared.make({ credentialID })].filter(() => lifts),
    ...Option.toArray(next),
  ])
}

export const ReserveRecovery = Schema.TaggedStruct("ReserveRecovery", {
  credentialID: Schema.String,
  signIn: Schema.optionalKey(Schema.Literal(true)),
})
export type ReserveRecovery = typeof ReserveRecovery.Type
export const RecoveryScheduled = Schema.TaggedStruct("RecoveryScheduled", { credentialID: Schema.String, hold: Hold })
export type RecoveryScheduled = typeof RecoveryScheduled.Type

const reserveRecovery = (state: AccountPoolState, command: ReserveRecovery, now: number) =>
  Effect.succeed(Option.toArray(Option.fromUndefinedOr(state.holds[command.credentialID]).pipe(
    Option.filter((hold) => (hold.kind === "record-unreadable" || (command.signIn === true && hold.kind === "signin")) && holdRecheckAt(hold) <= now),
    Option.map((hold) => RecoveryScheduled.make({ credentialID: command.credentialID, hold: { ...hold, until: pendingRecoveryAt(now), cause: hold.cause ?? "the hold record needs fresh usage" } })),
  )))

// ── RefuseRequest ──
// A request on an account was refused (the login's sign-in, or a limit) and no reading said for
// how long: the account is held for the default time, unless it already is.
// A refusal of the request's model alone (`scope: "model"`: a 429 that does not
// report the account's own window rejected) holds that model on the account,
// for as long as the provider said (`retryAfterMs`), and not at all when it
// said no end; the account serves its other models. A live hold is never extended by another
// refusal: only a later one, after it lapses, holds again.

export const RefuseRequest = Schema.TaggedStruct("RefuseRequest", {
  credentialID: Schema.String,
  /** What the refusal holds: the login's sign-in (`unauthorized`: also a model the login may not use), or a limit (`rate-limit`). */
  kind: Schema.Literals(["unauthorized", "rate-limit"]),
  /** The request's model; a refusal of `scope` "model" holds it alone. */
  model: Schema.optionalKey(Schema.String),
  /** Absent: the account, as before. */
  scope: Schema.optionalKey(RefusalScope),
  /** How long the provider said the refusal lasts (its `retry-after`), in ms. */
  retryAfterMs: Schema.optionalKey(Schema.Finite),
  /** What refused the request, in a few words the hold keeps. */
  cause: Schema.optionalKey(Schema.String),
})
export interface RefuseRequest extends Schema.Schema.Type<typeof RefuseRequest> {}

export const RequestRefused = Schema.TaggedStruct("RequestRefused", {
  credentialID: Schema.String,
  hold: Hold,
})
export interface RequestRefused extends Schema.Schema.Type<typeof RequestRefused> {}

/** The provider refused `model` on the account alone: it is held there for that model until `hold.until`. */
export const ModelRefused = Schema.TaggedStruct("ModelRefused", {
  credentialID: Schema.String,
  model: Schema.String,
  hold: Hold,
})
export interface ModelRefused extends Schema.Schema.Type<typeof ModelRefused> {}

export declare namespace RefuseRequest {
  export type Rejections = never
}

/** The shortest hold a model refusal sets, so a `retry-after: 0` does not send the request straight back to it. */
const MIN_MODEL_HOLD_MS = 1_000

const refuseRequest = (
  state: AccountPoolState,
  command: RefuseRequest,
  now: number,
): Effect.Effect<ReadonlyArray<RequestRefused | ModelRefused>> => {
  const scoped = Option.filter(Option.fromUndefinedOr(command.model), () => command.scope === "model")
  if (Option.isSome(scoped)) {
    const model = scoped.value
    // A refusal of the model that names no end holds nothing: the pool never holds longer than the provider said,
    // and the host's own retry waits out a passing limit (workbox, 2026-11-29).
    const lasts = Option.fromUndefinedOr(command.retryAfterMs)
    if (Option.isNone(lasts) || held(state, command.credentialID, now) || Option.isSome(modelHold(state, command.credentialID, model, now)))
      return Effect.succeed([])
    const until = clampHoldEnd(now + Math.max(MIN_MODEL_HOLD_MS, lasts.value), now)
    // A limit on the model is a rate limit; the login refused the model (it may not use it) is not.
    return Effect.succeed([ModelRefused.make({
      credentialID: command.credentialID, model,
      hold: { kind: command.kind, until, at: now, refusedUntil: until, cause: command.cause ?? "the provider refused the model on this login" },
    })])
  }
  const current = Option.filter(Option.fromUndefinedOr(state.holds[command.credentialID]), (hold) => liveHold(hold, now))
  if (Option.isSome(current)) {
    const hold = current.value
    if (command.kind !== "rate-limit" || hold.kind !== "usage-limit" || refusalEnd(current) > now) return Effect.succeed([])
    // The response confirmed a hold inferred from a window, but its detailed
    // refusal was unavailable. Keep at least the default refusal independently.
    const refusedUntil = now + DEFAULT_HOLD_MS
    return Effect.succeed([RequestRefused.make({
      credentialID: command.credentialID,
      hold: { ...hold, until: Math.max(hold.until, refusedUntil), refusedUntil, at: now, cause: command.cause ?? hold.cause ?? "the provider refused the request" },
    })])
  }
  const until = now + DEFAULT_HOLD_MS
  return Effect.succeed([
    RequestRefused.make({ credentialID: command.credentialID, hold: { kind: command.kind, until, at: now, refusedUntil: until, cause: command.cause ?? "the provider refused the request" } }),
  ])
}

// ── RefuseRegion ──
// The provider refused the request's model from this host's region: every
// login of the pool meets the same answer, so one refusal marks the model for
// all of them, for a model hold's length (`lastsMs`, the caller's
// MODEL_REFUSAL_MS), and no login is held. A live mark is never extended.

export const RefuseRegion = Schema.TaggedStruct("RefuseRegion", { model: Schema.String, lastsMs: Schema.Finite })
export interface RefuseRegion extends Schema.Schema.Type<typeof RefuseRegion> {}

export const RegionRefused = Schema.TaggedStruct("RegionRefused", { model: Schema.String, mark: RegionMark })
export interface RegionRefused extends Schema.Schema.Type<typeof RegionRefused> {}

const refuseRegion = (state: AccountPoolState, command: RefuseRegion, now: number): Effect.Effect<ReadonlyArray<RegionRefused>> =>
  Effect.succeed(Option.match(regionOf(state, command.model, now), {
    onSome: () => [],
    onNone: () => [RegionRefused.make({ model: command.model, mark: { at: now, until: clampHoldEnd(now + command.lastsMs, now) } })],
  }))

// ── RecordStep ──
// A step of a session's run ended with its price: it counts on the account
// the run's primary request went out on, and the session's cache is there.

export const RecordStep = Schema.TaggedStruct("RecordStep", {
  sessionID: Schema.String,
  /** USD, as the host reported it; not a price when it is not a finite number at least 0. */
  cost: Schema.Number,
  /** The assistant message the step wrote, as the host's event names it. */
  messageID: Schema.optionalKey(Schema.String),
  /** The concrete account of a provider whose host chooses the login. */
  credentialID: Schema.optionalKey(Schema.String),
  /** A keep-warm ping's cost, recorded as such: never a turn's step. */
  keepWarm: Schema.optionalKey(Schema.Literal(true)),
  /** The prompt the step sent (input, cache read and write tokens), when the host reported its usage. */
  promptTokens: Schema.optionalKey(Schema.Number),
})
export interface RecordStep extends Schema.Schema.Type<typeof RecordStep> {}

/**
 * The step, and the lifetime of the session's cache it refreshed when its
 * agent keeps its own (ms), with whether the session has outlived it.
 */
export const StepRecorded = Schema.TaggedStruct("StepRecorded", {
  step: Step,
  cacheLifeMs: Schema.optionalKey(Schema.Number),
  outlived: Schema.optionalKey(Schema.Boolean),
  /** The session's prompt size: the step's, else the one its cache mark kept. */
  tokens: Schema.optionalKey(Schema.Number),
})
export interface StepRecorded extends Schema.Schema.Type<typeof StepRecorded> {}

export declare namespace RecordStep {
  export type Rejections = never
}

/** Nothing when the session has no account in this pool or the cost is not a price. */
const recordStep = (
  state: AccountPoolState,
  command: RecordStep,
  now: number,
): Effect.Effect<ReadonlyArray<StepRecorded>> => {
  const { sessionID, cost, messageID } = command
  const credentialID = Option.getOrUndefined(Option.filter(Option.orElse(Option.fromUndefinedOr(command.credentialID), () => Option.fromUndefinedOr(placedOn(state, sessionID, "primary") ?? state.runs[sessionID]?.credentialID)), (id) => state.credentials.includes(id)))
  if (credentialID === undefined || !Number.isFinite(cost) || cost < 0) return Effect.succeed([])
  const recent = state.recent[sessionID]
  const tokens = Option.orElse(Option.fromUndefinedOr(command.promptTokens), () => Option.fromUndefinedOr(recent?.tokens))
  return Effect.succeed([
    StepRecorded.make({
      step: { at: now, sessionID, credentialID, cost, ...(messageID === undefined ? {} : { messageID }), ...Option.match(Option.fromUndefinedOr(command.keepWarm), { onNone: () => ({}), onSome: (keepWarm) => ({ keepWarm }) }) },
      ...(recent === undefined ? {} : cacheFields(recent)),
      ...Option.match(tokens, { onNone: () => ({}), onSome: (tokens) => ({ tokens }) }),
    }),
  ])
}

// ── ReleaseRun ──
// A session went idle: its run ended, and its next request is placed afresh,
// near its cache while the cache lives.

export const ReleaseRun = Schema.TaggedStruct("ReleaseRun", { sessionID: Schema.String })
export interface ReleaseRun extends Schema.Schema.Type<typeof ReleaseRun> {}

export const RunReleased = Schema.TaggedStruct("RunReleased", { sessionID: Schema.String })
export interface RunReleased extends Schema.Schema.Type<typeof RunReleased> {}

export declare namespace ReleaseRun {
  export type Rejections = never
}

/** Nothing when the session has no run here. */
const releaseRun = (state: AccountPoolState, command: ReleaseRun): Effect.Effect<ReadonlyArray<RunReleased>> =>
  Effect.succeed(state.runs[command.sessionID] === undefined ? [] : [RunReleased.make({ sessionID: command.sessionID })])

// ── PruneLedger ──
// Forget what has expired: steps out of the window, past holds, the pins of
// runs that stopped without going idle, and caches that no longer live, each
// kept at least the provider's lifetime (`markKept`).

export const PruneLedger = Schema.TaggedStruct("PruneLedger", { listed: Schema.optionalKey(Schema.Array(Schema.String)) })
export interface PruneLedger extends Schema.Schema.Type<typeof PruneLedger> {}

export const LedgerPruned = Schema.TaggedStruct("LedgerPruned", {
  /** Steps out of the window. */
  steps: Schema.Array(Step),
  /** Accounts whose hold has passed. */
  holds: Schema.Array(Schema.String),
  /** Sessions whose pin has gone idle. */
  runs: Schema.Array(Schema.String),
  /**
   * Sessions whose cache mark is no longer kept, each with the time of the mark
   * that expired: another copy of the plugin (one per location, on one ledger)
   * may hold a newer mark of the session, which the ledger keeps.
   */
  caches: Schema.Array(Schema.Struct({ sessionID: Schema.String, at: Schema.Number })),
  /** Models whose hold on an account has passed. */
  models: Schema.optionalKey(Schema.Array(Schema.Struct({ credentialID: Schema.String, model: Schema.String }))),
  /** Models whose region mark has lapsed. */
  regions: Schema.optionalKey(Schema.Array(Schema.String)),
})
export interface LedgerPruned extends Schema.Schema.Type<typeof LedgerPruned> {}

export declare namespace PruneLedger {
  export type Rejections = never
}

/** Nothing when nothing has expired. */
const pruneLedger = (
  rules: Rules,
  state: AccountPoolState,
  command: PruneLedger,
  now: number,
): Effect.Effect<ReadonlyArray<LedgerPruned>> => {
  const steps = state.steps.filter((step) => now - step.at >= WINDOW_MS)
  const listed = Option.map(Option.fromUndefinedOr(command.listed), (ids) => new Set(ids))
  // Absence is not a proof of deletion: a damaged slot can reappear on the next listing.
  const holds = Object.entries(state.holds).filter(([id, hold]) =>
    !liveHold(hold, now) || (holdRecheckAt(hold) <= now && Option.exists(listed, (ids) => !ids.has(id))),
  ).map(([id]) => id)
  const runs = Object.entries(state.runs).flatMap(([sessionID, mark]) => (now - mark.at >= PIN_IDLE_MS ? [sessionID] : []))
  const caches = Object.entries(state.recent).flatMap(([sessionID, mark]) => (markKept(rules, mark, now) ? [] : [{ sessionID, at: mark.at }]))
  const models = Object.entries(state.modelHolds).flatMap(([credentialID, byModel]) =>
    Object.entries(byModel).filter(([, hold]) => hold.until <= now).map(([model]) => ({ credentialID, model })))
  const regions = Object.entries(state.regions).filter(([, mark]) => mark.until <= now).map(([model]) => model)
  if (steps.length + holds.length + runs.length + caches.length + models.length + regions.length === 0) return Effect.succeed([])
  return Effect.succeed([LedgerPruned.make({
    steps, holds, runs, caches,
    ...Arr.match(models, { onEmpty: () => ({}), onNonEmpty: (models) => ({ models }) }),
    ...Arr.match(regions, { onEmpty: () => ({}), onNonEmpty: (regions) => ({ regions }) }),
  })])
}

// ── ClearHold ──
// A reset was claimed on an account: its hold goes, so the next reading says
// whether it is held still (a window the claim did not clear holds it again).

export const ClearHold = Schema.TaggedStruct("ClearHold", { credentialID: Schema.String })
export interface ClearHold extends Schema.Schema.Type<typeof ClearHold> {}

export const HoldCleared = Schema.TaggedStruct("HoldCleared", { credentialID: Schema.String })
export interface HoldCleared extends Schema.Schema.Type<typeof HoldCleared> {}

export declare namespace ClearHold {
  export type Rejections = never
}

/** A quota reset proves nothing of an independently recorded sign-in requirement. */
const clearHold = (state: AccountPoolState, command: ClearHold): Effect.Effect<ReadonlyArray<HoldCleared>> =>
  Effect.succeed(Option.toArray(Option.fromUndefinedOr(state.holds[command.credentialID]).pipe(
    Option.filter((hold) => hold.kind !== "signin" && hold.kind !== "record-unreadable"),
    Option.map(() => HoldCleared.make({ credentialID: command.credentialID })),
  )))

// ── LiftHold ──
// The owner lifts a hold by hand (cmd/pool/lift.ts): a login's own hold, or
// one model's hold on it. It proves nothing of the login: the next refusing
// answer or usage reading holds it again at once. A sign-in or an unreadable
// record is never lifted (ClearHold's rule): only a sign-in, or the record read
// again, ends those.

export const LiftHold = Schema.TaggedStruct("LiftHold", {
  credentialID: Schema.String,
  /** The model whose hold on the login goes; absent: the login's own hold. */
  model: Schema.optionalKey(Schema.String),
})
export interface LiftHold extends Schema.Schema.Type<typeof LiftHold> {}

/** A hold lifted by hand: the login's own, or `model`'s on it, and the hold that went. */
export const HoldLifted = Schema.TaggedStruct("HoldLifted", {
  credentialID: Schema.String,
  model: Schema.optionalKey(Schema.String),
  hold: Hold,
})
export interface HoldLifted extends Schema.Schema.Type<typeof HoldLifted> {}

/** Nothing was lifted, and why, in the owner's words. */
export class NotLifted extends Schema.TaggedError<NotLifted>()("NotLifted", {
  credentialID: Schema.String,
  model: Schema.optionalKey(Schema.String),
  reason: Schema.String,
}) {}

export declare namespace LiftHold {
  export type Rejections = NotLifted
}

/** Why a hold of `kind` is never lifted by hand, or none when it may be. */
export const unliftable = (kind: Hold["kind"]): Option.Option<string> =>
  Match.value(kind).pipe(
    Match.when("signin", () => Option.some("it is a sign-in hold: a lift proves nothing of a sign-in; only signing in again ends it (bun cmd/pool/signin.ts)")),
    Match.when("record-unreadable", () => Option.some("its record could not be read: a lift proves nothing of that; it ends when the record reads again")),
    Match.orElse(() => Option.none<string>()),
  )

const liftHold = (state: AccountPoolState, command: LiftHold, now: number): Effect.Effect<ReadonlyArray<HoldLifted>, NotLifted> => {
  const model = Option.fromUndefinedOr(command.model)
  const current = Option.match(model, {
    onNone: () => Option.filter(Option.fromUndefinedOr(state.holds[command.credentialID]), (hold) => liveHold(hold, now)),
    onSome: (id) => modelHold(state, command.credentialID, id, now),
  })
  const refuse = (reason: string) =>
    Effect.fail(new NotLifted({ credentialID: command.credentialID, ...Option.match(model, { onNone: () => ({}), onSome: (id) => ({ model: id }) }), reason }))
  if (Option.isNone(current)) return refuse(Option.match(model, { onNone: () => "the login holds no hold of its own", onSome: (id) => `the login holds no hold of ${id}` }))
  const never = unliftable(current.value.kind)
  if (Option.isSome(never)) return refuse(never.value)
  return Effect.succeed([HoldLifted.make({ credentialID: command.credentialID, ...Option.match(model, { onNone: () => ({}), onSome: (id) => ({ model: id }) }), hold: current.value })])
}

/** The owner lifts a model's region mark by hand: the next start of it asks the provider again. */
export const LiftRegion = Schema.TaggedStruct("LiftRegion", { model: Schema.String })
export interface LiftRegion extends Schema.Schema.Type<typeof LiftRegion> {}

export const RegionLifted = Schema.TaggedStruct("RegionLifted", { model: Schema.String, mark: RegionMark })
export interface RegionLifted extends Schema.Schema.Type<typeof RegionLifted> {}

export declare namespace LiftRegion {
  export type Rejections = NotLifted
}

const liftRegion = (state: AccountPoolState, command: LiftRegion, now: number): Effect.Effect<ReadonlyArray<RegionLifted>, NotLifted> =>
  Option.match(regionOf(state, command.model, now), {
    onNone: () => Effect.fail(new NotLifted({ credentialID: "", model: command.model, reason: `the pool has no region mark on ${command.model}` })),
    onSome: (mark) => Effect.succeed([RegionLifted.make({ model: command.model, mark })]),
  })

// ── FailUsageRead ──
// A bounded usage read failed (endpoint unavailable, timed out, or a 200 whose
// tracked fields did not read): record when it failed and when to try again so
// an already-measured login is never held merely because usage reads fail.

export const FailUsageRead = Schema.TaggedStruct("FailUsageRead", {
  credentialID: Schema.String,
  retryAfterMs: Schema.optionalKey(Schema.Finite),
  /** The failed answer was a rate limit (429): its read backs off at least 60 s, then 120 s. */
  rateLimited: Schema.optionalKey(Schema.Boolean),
})
export interface FailUsageRead extends Schema.Schema.Type<typeof FailUsageRead> {}

export const UsageReadFailed = Schema.TaggedStruct("UsageReadFailed", {
  credentialID: Schema.String,
  failure: UsageReadFailure,
})
export interface UsageReadFailed extends Schema.Schema.Type<typeof UsageReadFailed> {}

export declare namespace FailUsageRead {
  export type Rejections = never
}

const failUsageRead = (state: AccountPoolState, command: FailUsageRead, now: number): Effect.Effect<ReadonlyArray<UsageReadFailed>> => {
  const previous = Option.fromUndefinedOr(state.usageReadFailures[command.credentialID])
  // A failed attempt inside a rate-limited wait already set changes nothing: the next read waits for it.
  if (Option.exists(previous, (failure) => Option.isSome(Option.fromUndefinedOr(failure.tries)) && failure.nextTryAt > now)) return Effect.succeed([])
  const retryAfterMs = Option.fromUndefinedOr(command.retryAfterMs)
  if (command.rateLimited !== true) {
    return Effect.succeed([
      UsageReadFailed.make({
        credentialID: command.credentialID,
        failure: { failedAt: now, nextTryAt: now + usageBackoffMs(retryAfterMs, 0, false) },
      }),
    ])
  }
  const tries = Option.getOrElse(Option.flatMap(previous, (failure) => Option.fromUndefinedOr(failure.tries)), () => 0) + 1
  return Effect.succeed([
    UsageReadFailed.make({
      credentialID: command.credentialID,
      failure: { failedAt: now, nextTryAt: now + usageBackoffMs(retryAfterMs, tries, true), tries },
    }),
  ])
}

// ── The aggregate ──

export type Command = ListLogins | PlaceRequest | TakeReading | FailUsageRead | RefuseRequest | RecordStep | ReleaseRun | PruneLedger | ClearHold | ReserveRecovery | LiftHold | RefuseRegion | LiftRegion
export type Event = LoginsListed | RequestPlaced | ReadingTaken | UsageReadFailed | RequestRefused | ModelRefused | StepRecorded | RunReleased | LedgerPruned | HoldCleared | RecoveryScheduled | HoldLifted | RegionRefused | RegionLifted
export type Rejection = NoAccount | AccountsHeld | NotLifted | ModelUnavailable

const without = <A>(record: Readonly<Record<string, A>>, keys: ReadonlyArray<string>): Record<string, A> => {
  const drop = new Set(keys)
  return Object.fromEntries(Object.entries(record).filter(([key]) => !drop.has(key)))
}

/** An event's fields for the cache a request writes. */
const cacheFields = (cache: RequestCache): { cacheLifeMs?: number; outlived?: boolean } => ({
  ...(cache.lifeMs === undefined ? {} : { cacheLifeMs: cache.lifeMs }),
  ...(cache.outlived === true ? { outlived: true } : {}),
})

/** A cache's mark, with its agent's own lifetime when it has one, and whether the session outlived it. */
export const cacheMark = (mark: Mark, event: { readonly cacheLifeMs?: number; readonly outlived?: boolean }): Mark => ({
  ...mark,
  ...(event.cacheLifeMs === undefined ? {} : { lifeMs: event.cacheLifeMs }),
  ...(event.outlived === true ? { outlived: true } : {}),
})

/** The pool's aggregate under `rules`: how long a session's cache lives decides where its next run goes. */
export const AccountPool = (rules: Rules): Decider<AccountPoolState, Command, Event, Rejection> => ({
  initial: empty,
  decide: (state, command, now) => {
    switch (command._tag) {
      case "ListLogins":
        return listLogins(state, command)
      case "PlaceRequest":
        return placeRequest(rules, state, command, now)
      case "TakeReading":
        return takeReading(state, command, now)
      case "FailUsageRead":
        return failUsageRead(state, command, now)
      case "RefuseRequest":
        return refuseRequest(state, command, now)
      case "RecordStep":
        return recordStep(state, command, now)
      case "ReleaseRun":
        return releaseRun(state, command)
      case "PruneLedger":
        return pruneLedger(rules, state, command, now)
      case "ClearHold":
        return clearHold(state, command)
      case "ReserveRecovery":
        return reserveRecovery(state, command, now)
      case "LiftHold":
        return liftHold(state, command, now)
      case "RefuseRegion":
        return refuseRegion(state, command, now)
      case "LiftRegion":
        return liftRegion(state, command, now)
    }
  },
  evolve: (state, event) => {
    switch (event._tag) {
      case "LoginsListed":
        return { ...state, credentials: event.credentials }
      case "RequestPlaced": {
        // A compaction replaces the prompt: the size the session's next step reports is its own.
        const tokens = Option.filter(Option.fromUndefinedOr(state.recent[event.sessionID]?.tokens), () => event.kind !== "compaction")
        const mark = { credentialID: event.credentialID, at: event.at, ...Option.match(tokens, { onNone: () => ({}), onSome: (tokens) => ({ tokens }) }) }
        return {
          ...state,
          runs: { ...state.runs, [event.sessionID]: mark },
          recent: { ...state.recent, [event.sessionID]: cacheMark(mark, event) },
          placed: { ...state.placed, [placedKey(event.sessionID, event.kind)]: event.credentialID },
        }
      }
      case "ReadingTaken": {
        const usageReadFailures = Match.value(
          Option.exists(
            Option.all([Option.fromUndefinedOr(event.reading.usage), Option.fromUndefinedOr(state.usageReadFailures[event.credentialID])]),
            ([usage, failure]) => usage.at >= failure.failedAt,
          ),
        ).pipe(
          Match.when(true, () => without(state.usageReadFailures, [event.credentialID])),
          Match.orElse(() => state.usageReadFailures),
        )
        return {
          ...state,
          readings: { ...state.readings, [event.credentialID]: event.reading },
          usageReadFailures,
          ...(event.hold === undefined ? {} : { holds: { ...state.holds, [event.credentialID]: event.hold } }),
        }
      }
      case "UsageReadFailed":
        return { ...state, usageReadFailures: { ...state.usageReadFailures, [event.credentialID]: event.failure } }
      case "RequestRefused":
      case "RecoveryScheduled":
        return { ...state, holds: { ...state.holds, [event.credentialID]: event.hold } }
      case "ModelRefused":
        return {
          ...state,
          modelHolds: { ...state.modelHolds, [event.credentialID]: { ...state.modelHolds[event.credentialID], [event.model]: event.hold } },
        }
      case "StepRecorded":
        return {
          ...state,
          steps: [...state.steps, event.step],
          recent: {
            ...state.recent,
            [event.step.sessionID]: cacheMark({ credentialID: event.step.credentialID, at: event.step.at, ...Option.match(Option.fromUndefinedOr(event.tokens), { onNone: () => ({}), onSome: (tokens) => ({ tokens }) }) }, event),
          },
        }
      case "RunReleased":
        return { ...state, runs: without(state.runs, [event.sessionID]) }
      case "LedgerPruned": {
        const pruned = new Set(event.steps.map(stepIdentity))
        const lapsed = Option.getOrElse(Option.fromUndefinedOr(event.models), () => [])
        const modelHolds = Object.fromEntries(Object.entries(state.modelHolds)
          .map(([credentialID, byModel]) => [credentialID, without(byModel, lapsed.filter((entry) => entry.credentialID === credentialID).map((entry) => entry.model))] as const)
          .filter(([, left]) => Object.keys(left).length > 0))
        return {
          ...state,
          modelHolds,
          regions: without(state.regions, Option.getOrElse(Option.fromUndefinedOr(event.regions), () => [])),
          steps: state.steps.filter((step) => !pruned.has(stepIdentity(step))),
          holds: without(state.holds, event.holds),
          runs: without(state.runs, event.runs),
          recent: without(
            state.recent,
            event.caches.map((cache) => cache.sessionID),
          ),
        }
      }
      case "HoldCleared":
        return { ...state, holds: without(state.holds, [event.credentialID]) }
      case "RegionRefused":
        return { ...state, regions: { ...state.regions, [event.model]: event.mark } }
      case "RegionLifted":
        return { ...state, regions: without(state.regions, [event.model]) }
      case "HoldLifted":
        return Option.match(Option.fromUndefinedOr(event.model), {
          onNone: () => ({ ...state, holds: without(state.holds, [event.credentialID]) }),
          onSome: (model) => {
            const left = without(Option.getOrElse(Option.fromUndefinedOr(state.modelHolds[event.credentialID]), () => ({})), [model])
            const others = without(state.modelHolds, [event.credentialID])
            return {
              ...state,
              modelHolds: Option.match(Option.liftPredicate(left, (holds) => Object.keys(holds).length > 0), { onNone: () => others, onSome: (holds) => ({ ...others, [event.credentialID]: holds }) }),
            }
          },
        })
    }
  },
})
