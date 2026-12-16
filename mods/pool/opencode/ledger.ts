// The pools' ledger in the plugin's storage, one key per hold, reading and
// session cache under the pool's integration id:
// `<pool>/hold/<credentialID>`, `<pool>/model-hold/<credentialID>/<model>` (a
// model the provider refused on that account alone; best-effort, as a reading),
// `<pool>/region/<model>` (a model the provider refuses from this host's region, on every login),
// `<pool>/reading/<credentialID>` and
// `<pool>/cache/<sessionID>` (where the session last sent a request, and when,
// with its agent's own cache lifetime when it has one and whether the session
// outlived it); and the priced steps in chunks, `chunk/step/<pool>/…`
// (chunks.ts), which every copy of the plugin in a process reads once. A step
// names the assistant message it wrote, once the host names it. A previous
// process may have kept a step per key, `<pool>/step/<at, 15 digits>/<sessionID>`:
// those are read too, and folded into chunks. A ledger from before caches were
// kept has no cache key and restores none.
import { Clock, Deferred, Effect, Exit, Fiber, Function as Fn, Layer, Match, Option, Predicate, Result, Schema, Semaphore } from "effect"
import { cacheMark, type Event, type LedgerState, type PoolId, RegionMark } from "../account-pool.ts"
import { Mark, Step, WINDOW_MS } from "../accounts.ts"
import { HOLD_STORE_RETRY_MS } from "../handoff.ts"
import { clampHoldEnd, Hold, HoldTime, recoveryDelay, spentWindowCause, spentWindowOf, UNREADABLE_HOLD_MS, withinWindow } from "../hold.ts"
import { asReading, causeOnlyMark, failedUsageReadCause, FIRST_USAGE_RETRY_MS, FIRST_USAGE_WAIT_MS, type QuotaReading, RefusalKind, type UsageReadFailure } from "../quota.ts"
import { HoldStoreUnavailable, Ledger } from "../service.ts"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import * as Chunks from "./chunks.ts"
export { UNREADABLE_HOLD_MS } from "../hold.ts"

/** The plugin's storage, as the plugin provides it. */
export interface Storage {
  readonly scan: (options: {
    readonly prefix: string
    readonly after?: string
    readonly limit?: number
  }) => Effect.Effect<{ readonly entries: ReadonlyArray<{ readonly key: string; readonly value: unknown }>; readonly next?: string }, unknown>
  readonly set: (key: string, value: Schema.Json) => Effect.Effect<void, unknown>
  readonly remove: (key: string) => Effect.Effect<void, unknown>
}

/** How many entries one scan of the storage asks for. */
export const PAGE = 500

const holdKey = (credentialID: string) => `hold/${credentialID}`
const readingKey = (credentialID: string) => `reading/${credentialID}`
const cacheKey = (sessionID: string) => `cache/${sessionID}`
/** A model's own hold on an account (`ModelRefused`): `model-hold/<credentialID>/<model, URI-encoded>`. */
const modelHoldKey = (credentialID: string, model: string) => `model-hold/${credentialID}/${encodeURIComponent(model)}`
/** A model the provider refuses from this host's region, for every login (`RegionRefused`): `region/<model, URI-encoded>`. */
const regionKey = (model: string) => `region/${encodeURIComponent(model)}`

/** A step in a chunk: time, session, login, cost, and the message when the host named it. */
const StepRow = Schema.Union([
  Schema.Tuple([Schema.Number, Schema.String, Schema.String, Schema.Number]),
  Schema.Tuple([Schema.Number, Schema.String, Schema.String, Schema.Number, Schema.String]),
])

/** A pool's priced steps as chunks keep them; a step's identity is its old key's: its time and session. */
export const stepKind = (pool: PoolId): Chunks.Kind<Step, typeof StepRow.Type, Step> => ({
  prefix: `chunk/step/${pool}/`,
  legacy: `${pool}/step/`,
  keepMs: WINDOW_MS,
  identity: (step) => `${step.at}/${step.sessionID}`,
  at: (step) => step.at,
  row: StepRow,
  toRow: (step) =>
    Option.match(Option.fromUndefinedOr(step.messageID), {
      onNone: () => [step.at, step.sessionID, step.credentialID, step.cost],
      onSome: (messageID) => [step.at, step.sessionID, step.credentialID, step.cost, messageID],
    }),
  fromRow: ([at, sessionID, credentialID, cost, ...message]) => ({
    at,
    sessionID,
    credentialID,
    cost,
    ...Object.fromEntries(message.map((messageID) => ["messageID", messageID])),
  }),
  old: Step,
  fromOld: (_key, step) => step,
})

/** The steps store of each pool, made by its first use; a process passes its own, shared by every copy (records.ts). */
export type Steps = (pool: PoolId) => Chunks.Store<Step>

type Write =
  | { readonly _tag: "Put"; readonly key: string; readonly value: Schema.Json }
  | { readonly _tag: "Remove"; readonly key: string }
  /** Remove the key only while what it holds still matches: another copy of the plugin may have written it since. */
  | { readonly _tag: "RemoveIf"; readonly key: string; readonly stale: (stored: unknown) => boolean }

const put = (key: string, value: Schema.Json): Write => ({ _tag: "Put", key, value })
const remove = (key: string): Write => ({ _tag: "Remove", key })

/**
 * A cache mark expired as one copy of the plugin saw it. OpenCode runs a copy
 * per location on one storage, and the copy that serves the session may have
 * written a newer mark since: that one stays (a restart reads it back).
 */
const removeExpiredMark = (sessionID: string, at: number): Write => ({
  _tag: "RemoveIf",
  key: cacheKey(sessionID),
  stale: (stored) => Option.match(decodeMark(stored), { onNone: () => true, onSome: (mark) => mark.at <= at }),
})

/** The writes that bring the ledger up to `event`, in order. */
const writesOf = (event: Event): ReadonlyArray<Write> => {
  switch (event._tag) {
    case "ReadingTaken":
      return [
        put(readingKey(event.credentialID), event.reading),
        ...(event.hold === undefined ? [] : [put(holdKey(event.credentialID), event.hold)]),
      ]
    case "RequestRefused":
    case "RecoveryScheduled":
      return [put(holdKey(event.credentialID), event.hold)]
    case "ModelRefused":
      return [put(modelHoldKey(event.credentialID, event.model), event.hold)]
    case "RequestPlaced":
      return [put(cacheKey(event.sessionID), cacheMark({ credentialID: event.credentialID, at: event.at }, event))]
    case "StepRecorded":
      return [put(cacheKey(event.step.sessionID), cacheMark({ credentialID: event.step.credentialID, at: event.step.at }, event))]
    case "LedgerPruned":
      return [
        ...event.holds.map((credentialID) => remove(holdKey(credentialID))),
        ...event.caches.map((cache) => removeExpiredMark(cache.sessionID, cache.at)),
        ...(event.models ?? []).map((entry) => remove(modelHoldKey(entry.credentialID, entry.model))),
        ...Option.getOrElse(Option.fromUndefinedOr(event.regions), () => []).map((model) => remove(regionKey(model))),
      ]
    case "HoldCleared":
      return [remove(holdKey(event.credentialID))]
    case "RegionRefused":
      return [put(regionKey(event.model), event.mark)]
    case "RegionLifted":
      return [remove(regionKey(event.model))]
    case "HoldLifted":
      return [remove(Option.match(Option.fromUndefinedOr(event.model), { onNone: () => holdKey(event.credentialID), onSome: (model) => modelHoldKey(event.credentialID, model) }))]
    case "LoginsListed":
    case "RunReleased":
    case "UsageReadFailed":
      return []
  }
}

/**
 * What `event` changes of the steps: a recorded step is appended; pruned steps are those out of the window, so
 * every step as old as the newest of them goes.
 */
const stepsWrite = (store: Chunks.Store<Step>, event: Event): Effect.Effect<void> => {
  if (event._tag === "StepRecorded") return store.append(event.step)
  if (event._tag !== "LedgerPruned") return Effect.void
  return Option.match(Option.fromUndefinedOr(event.steps[0]), {
    onNone: () => Effect.void,
    onSome: (first) => store.expire(event.steps.reduce((through, step) => Math.max(through, step.at), first.at)),
  })
}

const decodeHold = Schema.decodeUnknownOption(Hold)
const decodeRegion = Schema.decodeUnknownOption(RegionMark)
const decodeReading = Fn.flow(asReading, Option.fromUndefinedOr)
const decodeMark = Schema.decodeUnknownOption(Mark)
const recoveryFields = Schema.decodeUnknownOption(Schema.Struct({
  kind: Schema.optionalKey(Schema.Unknown), rawKind: Schema.optionalKey(Schema.Unknown),
  until: Schema.optionalKey(Schema.Unknown), refusedUntil: Schema.optionalKey(Schema.Unknown),
}))
const decodeKindText = Schema.decodeUnknownOption(Schema.String)
const decodeRefusalKind = Schema.decodeUnknownOption(RefusalKind)
const EpochCandidate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const decodeCandidate = Schema.decodeUnknownResult(EpochCandidate)
const decodeTime = Schema.decodeUnknownResult(HoldTime)
const decodeJson = Schema.decodeUnknownOption(Schema.Json)
const decodeRaw = Schema.decodeUnknownOption(Schema.Struct({
  kind: Schema.Literal("record-unreadable"), raw: Schema.Json,
}))
/** A stored hold within its bound (hold.ts `withinWindow`): its spent window's reset when it names one, else MAX_REFUSAL. */
const withinBound = (hold: Hold, now: number) =>
  Option.match(Option.fromUndefinedOr(hold.window), {
    onNone: () => hold.until <= clampHoldEnd(hold.until, now),
    onSome: () => withinWindow(hold, now),
  }) &&
  !Option.exists(Option.fromUndefinedOr(hold.refusedUntil), (end) => end > hold.until)

/** A restored hold always names its cause; older records that kept none say so. */
const withCause = (hold: Hold): Hold =>
  Option.match(Option.filter(Option.fromUndefinedOr(hold.cause), (cause) => cause !== ""), {
    onNone: () => ({ ...hold, cause: "recorded before holds kept their cause" }),
    onSome: (cause) => ({ ...hold, ...causeOnlyMark(hold.causeOnly === true || (hold.kind === "rate-limit" && failedUsageReadCause(cause))) }),
  })

/**
 * An older build's spent-window hold, which names no window and so reads past MAX_REFUSAL, named by the window of
 * the login's stored reading it waits out; none when the reading names no such window within its bound.
 */
const namedByReading = (hold: Hold, reading: Option.Option<QuotaReading>, now: number): Option.Option<Hold> =>
  Option.filter(
    Option.flatMap(Option.filter(reading, () => hold.kind === "usage-limit" && !("window" in hold)), (taken) =>
      Option.map(spentWindowOf(taken, hold.until), (window): Hold => ({
        ...hold, window, cause: spentWindowCause(window, Option.filter(Option.fromUndefinedOr(hold.cause), (cause) => cause !== "")),
      }))),
    (named) => withinBound(named, now),
  )

/**
 * Recovery metadata is storage-only. A compatible build prefers the untouched original. `reading` is the login's
 * stored reading, which names the window of an older build's spent-window hold (`namedByReading`).
 */
const storedHold = ({ value }: { readonly value: unknown }, now: number, reading = Option.none<QuotaReading>()) => {
  const parsed = decodeHold(value)
  const decoded = Option.filter(parsed, (hold) => withinBound(hold, now))
  if (Option.isSome(decoded) && decoded.value.kind !== "record-unreadable")
    return { hold: withCause(decoded.value), replacement: Option.none<Hold>() }
  const raw = Option.map(decodeRaw(value), (record) => record.raw)
  const named = Option.orElse(
    Option.flatMap(Option.filter(parsed, (hold) => hold.kind !== "record-unreadable"), (hold) => namedByReading(hold, reading, now)),
    () => Option.flatMap(Option.flatMap(raw, decodeHold), (hold) => namedByReading(hold, reading, now)),
  )
  if (Option.isSome(named)) return { hold: withCause(named.value), replacement: named }
  if (Option.isSome(decoded)) {
    const original = Option.filter(Option.flatMap(raw, decodeHold), (hold) =>
      hold.kind !== "record-unreadable" && withinBound(hold, decoded.value.at))
    return { hold: withCause(Option.getOrElse(original, () => decoded.value)), replacement: Option.none<Hold>() }
  }
  const fields = recoveryFields(value)
  const kind = Option.flatMap(fields, (entry) => decodeKindText(entry.kind))
  const rawKind = Option.orElse(Option.filter(kind, (kind) => kind !== "record-unreadable"),
    () => Option.flatMap(fields, (entry) => decodeKindText(entry.rawKind)))
  const delay = Option.match(Option.flatMap(rawKind, decodeRefusalKind), {
    onNone: () => UNREADABLE_HOLD_MS, onSome: recoveryDelay,
  })
  const end = (field: "until" | "refusedUntil") =>
    Option.flatMap(fields, (entry) => Result.getSuccess(Result.flatMap(decodeCandidate(entry[field]), (at) => decodeTime(clampHoldEnd(at, now)))))
  const until = Math.max(Option.getOrElse(end("until"), () => clampHoldEnd(now + delay, now)),
    Option.getOrElse(end("refusedUntil"), () => 0))
  // A whole hold past its bound says so; only a record that does not read is "could not be read".
  const cause = Option.match(Option.filter(parsed, (hold) => hold.kind !== "record-unreadable"), {
    onNone: () => "the stored hold record could not be read",
    onSome: (hold) => `the stored ${hold.kind} hold ends ${formatNotificationTime(hold.until)}, past its bound, and no spent window of the login's stored reading bounds it`,
  })
  const hold: Hold = { kind: "record-unreadable", until, at: now, cause,
    ...Option.match(rawKind, { onNone: () => ({}), onSome: (rawKind) => ({ rawKind }) }),
  }
  const replacement = { ...hold, ...Option.match(Option.orElse(raw, () => decodeJson(value)), {
    onNone: () => ({}), onSome: (raw) => ({ raw }),
  }) }
  return { hold, replacement: Option.some(replacement) }
}

/** A failed hold write fences a send until the store has accepted it. */
type PendingHold = {
  readonly credentialID: string
  readonly retryAt: number
  readonly next: Option.Option<Hold>
  readonly merge: boolean
}
// This key and the version-neutral lock and pending fence must survive a
// format bump. A newer activation cannot approve a send alongside an older
// one: drain the old registrations first, then settle their pending writes.
const authorityKey = Symbol.for("dotfiles-opencode.pool.hold-authority.coordinator")
export const HOLD_AUTHORITY_VERSION = 1
interface HoldAuthority {
  readonly lock: Semaphore.Semaphore
  readonly pending: Map<string, PendingHold>
  readonly available: () => boolean
  readonly enter: () => () => void
}
const coordinator = () => ({
  [authorityKey]: true as const,
  lock: Semaphore.makeUnsafe(1),
  pending: new Map<string, PendingHold>(),
  versions: new Map<number, HoldAuthority>(),
  active: new Map<number, number>(),
})
type Coordinator = ReturnType<typeof coordinator>
const isCoordinator = (value: unknown): value is Coordinator =>
  Predicate.hasProperty(value, authorityKey) && value[authorityKey] === true
const forVersion = (shared: Coordinator, version: number): HoldAuthority => {
  const cached = Option.fromUndefinedOr(shared.versions.get(version))
  if (Option.isSome(cached)) return cached.value
  const count = () => Option.getOrElse(Option.fromUndefinedOr(shared.active.get(version)), () => 0)
  const authority: HoldAuthority = {
    lock: shared.lock,
    pending: shared.pending,
    available: () => !Array.from(shared.active.keys()).some((current) => current < version),
    enter: () => {
      shared.active.set(version, count() + 1)
      return () => {
        const left = count() - 1
        if (left > 0) shared.active.set(version, left)
        else shared.active.delete(version)
      }
    },
  }
  shared.versions.set(version, authority)
  return authority
}
export const holdAuthority = (): HoldAuthority => forVersion(coordinator(), HOLD_AUTHORITY_VERSION)

/** The native plugin loader may re-evaluate the pool graph while its old hooks finish. */
export const processHoldAuthority = (version = HOLD_AUTHORITY_VERSION): HoldAuthority => {
  const existing = Option.flatMap(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, authorityKey)),
    (property) => Option.liftPredicate(property.value, isCoordinator),
  )
  const shared = Option.getOrElse(existing, () => {
    const fresh = coordinator()
    Object.defineProperty(globalThis, authorityKey, { value: fresh })
    return fresh
  })
  return forVersion(shared, version)
}

/**
 * How many times a failed read of the hold store goes again before the pool declares its holds unconfirmed. Each
 * storage call is bounded by HOLD_STORE_RETRY_MS, so one read of a page takes at most 3 x 1 s.
 */
export const HOLD_READ_RETRIES = 2
const unavailable = Clock.currentTimeMillis.pipe(Effect.map((now) => new HoldStoreUnavailable({ retryAt: now + HOLD_STORE_RETRY_MS })))
const storeFailure = () => unavailable.pipe(Effect.flatMap(Effect.fail))
const boundedStore = <A, E>(operation: Effect.Effect<A, E>) =>
  operation.pipe(Effect.timeout(HOLD_STORE_RETRY_MS), Effect.catchCause(storeFailure))

/** Two refusals observed while the store was unread: never lift either. */
const retainBoth = (before: Hold, next: Hold): Hold => {
  const stronger = before.kind === "record-unreadable" || before.kind === "signin" || (next.kind !== "signin" && before.until > next.until)
  let kind = next.kind
  if (stronger) kind = before.kind
  const refusedUntil = Math.max(
    Option.getOrElse(Option.fromUndefinedOr(before.refusedUntil), () => 0),
    Option.getOrElse(Option.fromUndefinedOr(next.refusedUntil), () => 0),
  )
  const causeOnly = before.causeOnly === true && next.causeOnly === true
  return {
    kind, at: Math.max(before.at, next.at), until: Math.max(before.until, next.until),
    ...causeOnlyMark(causeOnly),
    cause: Option.getOrElse(
      Option.orElse(
        Option.fromUndefinedOr(Option.match(Option.liftPredicate(before, () => stronger), { onNone: () => next.cause, onSome: (hold) => hold.cause })),
        () => Option.orElse(Option.fromUndefinedOr(before.cause), () => Option.fromUndefinedOr(next.cause)),
      ),
      () => "recorded before holds kept their cause",
    ),
    ...Option.match(Option.fromUndefinedOr(before.rawKind), { onNone: () => ({}), onSome: (rawKind) => ({ rawKind }) }),
    ...Option.match(Option.filter(Option.some(refusedUntil), (end) => end > 0), { onNone: () => ({}), onSome: (end) => ({ refusedUntil: end }) }),
    // The later end keeps the spent window that bounds it; a refusal's end has none.
    ...Option.match(Option.fromUndefinedOr(Match.value(before.until >= next.until).pipe(Match.when(true, () => before), Match.orElse(() => next)).window), { onNone: () => ({}), onSome: (window) => ({ window }) }),
  }
}

const settleHold = (storage: Storage, key: string, next: Option.Option<Hold>) =>
  boundedStore(Option.match(next, { onNone: () => storage.remove(key), onSome: (hold) => storage.set(key, hold) }))

/** A new appointment changes only the recovery metadata, never the writer's original. */
const settleRecordedHold = (storage: Storage, key: string, next: Option.Option<Hold>) => {
  if (!Option.exists(next, (hold) => hold.kind === "record-unreadable")) return settleHold(storage, key, next)
  return Effect.gen(function* () {
    const page = yield* boundedStore(storage.scan({ prefix: key, limit: 1 }))
    const original = Option.flatMap(Option.fromUndefinedOr(page.entries.find((entry) => entry.key === key)), (entry) => decodeRaw(entry.value))
    yield* settleHold(storage, key, Option.map(next, (hold) =>
      Option.match(original, { onNone: () => hold, onSome: ({ raw }) => ({ ...hold, raw }) })))
  })
}

/** The stored reading beside the hold at `key` (`<pool>/hold/<id>`); none when it is missing or the store fails. */
const readingOf = (storage: Storage, key: string) => {
  const exact = key.replace(/\/hold\/(?=[^/]*$)/u, "/reading/")
  return boundedStore(storage.scan({ prefix: exact, limit: 1 })).pipe(
    Effect.map((page) => Option.flatMap(Option.fromUndefinedOr(page.entries.find((entry) => entry.key === exact)), (entry) => decodeReading(entry.value))),
    Effect.orElseSucceed(() => Option.none<QuotaReading>()),
  )
}

const scanHolds = (storage: Storage, prefix: string, now: number, key: Option.Option<string>) =>
  Effect.gen(function* () {
    const snapshot: Record<string, Hold> = {}
    const rawByKey = new Map<string, Schema.Json>()
    let after = Option.none<string>()
    do {
      const page = yield* boundedStore(storage.scan({
        ...Option.match(key, { onNone: () => ({ prefix, limit: PAGE }), onSome: (prefix) => ({ prefix, limit: 1 }) }),
        ...Option.match(after, { onNone: () => ({}), onSome: (cursor) => ({ after: cursor }) }),
      }))
      for (const entry of page.entries) {
        if (Option.exists(key, (exact) => entry.key !== exact)) continue
        const first = storedHold(entry, now)
        // A hold that does not read back may be an older build's spent-window hold: the login's reading names its window.
        const { hold, replacement } = yield* Option.match(Option.liftPredicate(first, (read) => read.hold.kind === "record-unreadable"), {
          onNone: () => Effect.succeed(first),
          onSome: () => Effect.map(readingOf(storage, entry.key), (reading) => storedHold(entry, now, reading)),
        })
        if (hold.kind === "record-unreadable") {
          const original = Option.flatMap(Option.orElse(replacement, () => Option.some(entry.value)), decodeRaw)
          if (Option.isSome(original)) rawByKey.set(entry.key, original.value.raw)
        }
        // Persist the first recheck time without touching the writer's original.
        if (Option.isSome(replacement)) yield* settleHold(storage, entry.key, replacement).pipe(Effect.ignore)
        Object.defineProperty(snapshot, entry.key.slice(prefix.length), { value: hold, configurable: true, enumerable: true, writable: true })
      }
      after = Option.fromUndefinedOr(page.next)
    } while (Option.isNone(key) && Option.isSome(after))
    return { snapshot, rawByKey }
  })

const confirmedHolds = (storage: Storage, authority: ReturnType<typeof holdAuthority>, pool: PoolId, credentialID?: string) =>
  Effect.gen(function* () {
    if (!authority.available()) return yield* storeFailure()
    const prefix = `${pool}/hold/`
    const exact = Option.map(Option.fromUndefinedOr(credentialID), (id) => `${prefix}${id}`)
    const matches = (key: string) => Option.match(exact, {
      onNone: () => key.startsWith(prefix), onSome: (candidate) => key === candidate,
    })
    const now = yield* Clock.currentTimeMillis
    for (const [key, pending] of authority.pending) {
      if (!matches(key)) continue
      if (pending.retryAt > now) return yield* new HoldStoreUnavailable({ retryAt: pending.retryAt })
    }
    // A read that timed out or failed goes again, at once, up to HOLD_READ_RETRIES times before the holds count as
    // unconfirmed: a loaded host's one slow read holds no request.
    const { snapshot, rawByKey } = yield* scanHolds(storage, prefix, now, exact).pipe(Effect.retry({ times: HOLD_READ_RETRIES }))
    for (const [key, pending] of authority.pending) {
      if (!matches(key)) continue
      let next = pending.next
      if (pending.merge) {
        const prior = Option.fromUndefinedOr(snapshot[pending.credentialID])
        next = Option.map(next, (hold) => Option.match(prior, { onNone: () => hold, onSome: (before) => retainBoth(before, hold) }))
      }
      const preserved = Option.fromUndefinedOr(rawByKey.get(key))
      yield* settleHold(storage, key, Option.map(next, (hold) => Option.match(preserved, {
        onNone: () => hold, onSome: (raw) => ({ ...hold, raw }),
      })))
      Option.match(next, {
        onNone: () => { delete snapshot[pending.credentialID] },
        onSome: (hold) => { snapshot[pending.credentialID] = hold },
      })
      authority.pending.delete(key)
    }
    if (!authority.available()) return yield* storeFailure()
    return snapshot
  })

/** The ledger the entries hold, with `steps`; an entry that does not decode is left out. */
const ledgerOf = (entries: ReadonlyArray<{ readonly key: string; readonly value: unknown }>, steps: ReadonlyArray<Step>, now: number): LedgerState => {
  const holds: Record<string, Hold> = {}
  const readings: Record<string, QuotaReading> = {}
  const recent: Record<string, Mark> = {}
  const modelHolds: Record<string, Record<string, Hold>> = {}
  const regions: Record<string, RegionMark> = {}
  for (const { key, value } of entries) {
    const [kind, id, model] = key.split("/", 3)
    if (id === undefined) continue
    if (kind === "model-hold") {
      // A model hold is only ever a timed refusal: one that does not decode, or has passed, holds nothing.
      const hold = Option.filter(decodeHold(value), (entry) => entry.until > now && withinBound(entry, now))
      Option.match(Option.all([Option.fromUndefinedOr(model), hold]), {
        onNone: () => {},
        onSome: ([model, hold]) => { modelHolds[id] = { ...modelHolds[id], [decodeURIComponent(model)]: hold } },
      })
    } else if (kind === "region") {
      // A region mark that does not decode, or has lapsed, marks nothing.
      Option.match(Option.filter(decodeRegion(value), (mark) => mark.until > now), {
        onNone: () => {},
        onSome: (mark) => Object.defineProperty(regions, decodeURIComponent(id), { value: mark, configurable: true, enumerable: true, writable: true }),
      })
    } else if (kind === "hold") {
      // A hold is read once the readings are, which name an older build's spent window (`namedByReading`).
      continue
    } else if (kind === "reading") {
      const reading = Option.getOrUndefined(decodeReading(value))
      if (reading !== undefined) readings[id] = reading
    } else if (kind === "cache") {
      const mark = Option.getOrUndefined(decodeMark(value))
      if (mark !== undefined) recent[id] = mark
    }
  }
  for (const { key, value } of entries) {
    const [kind, id] = key.split("/", 2)
    Option.match(Option.filter(Option.fromUndefinedOr(id), () => kind === "hold"), {
      onNone: () => {},
      onSome: (id) => Object.defineProperty(holds, id, { value: storedHold({ value }, now, Option.fromUndefinedOr(readings[id])).hold, configurable: true, enumerable: true, writable: true }),
    })
  }
  return {
    holds, readings, steps: [...steps], recent,
    ...Option.match(Option.liftPredicate(modelHolds, (held) => Object.keys(held).length > 0), { onNone: () => ({}), onSome: (modelHolds) => ({ modelHolds }) }),
    ...Option.match(Option.liftPredicate(regions, (marked) => Object.keys(marked).length > 0), { onNone: () => ({}), onSome: (regions) => ({ regions }) }),
  }
}

/** A steps store per pool, for one layer's own use: a test's, or a host that passes none. */
const ownSteps = (storage: Storage): Steps => {
  const stores = new Map<PoolId, Chunks.Store<Step>>()
  return (pool) =>
    Option.getOrElse(Option.fromNullishOr(stores.get(pool)), () => {
      const made = Chunks.open(storage, stepKind(pool))
      stores.set(pool, made)
      return made
    })
}

type Measurement = {
  readonly answer: Deferred.Deferred<Option.Option<QuotaReading>>
  failure?: UsageReadFailure
}
const readingFlightsKey = Symbol.for("dotfiles-opencode.pool.first-reading-flights")
// A location may reload the plugin modules while the process's authority
// remains live; the other copy must see the same flight and failure.
const flightCoordinator = () => ({
  [readingFlightsKey]: true as const,
  flights: new WeakMap<Semaphore.Semaphore, Map<string, Measurement>>(),
})
const isFlightCoordinator = (value: unknown): value is ReturnType<typeof flightCoordinator> =>
  Predicate.hasProperty(value, readingFlightsKey) && value[readingFlightsKey] === true
const readingFlights = Option.getOrElse(
  Option.flatMap(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, readingFlightsKey)),
    (property) => Option.liftPredicate(property.value, isFlightCoordinator)),
  () => {
    const shared = flightCoordinator()
    Object.defineProperty(globalThis, readingFlightsKey, { value: shared })
    return shared
  },
).flights
const flightsOf = (lock: Semaphore.Semaphore) => Option.getOrElse(Option.fromUndefinedOr(readingFlights.get(lock)), () => {
  const flights = new Map<string, Measurement>()
  readingFlights.set(lock, flights)
  return flights
})

const firstReading = (storage: Storage, lock: Semaphore.Semaphore): Ledger["Service"]["firstReading"] => (pool, credentialID, measure) =>
  Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const key = `${pool}/${readingKey(credentialID)}`
    const flights = flightsOf(lock)
    const pending = Option.fromUndefinedOr(flights.get(key))
    if (Option.isSome(pending)) {
      const failure = Option.fromUndefinedOr(pending.value.failure)
      if (Option.isNone(failure)) return yield* restore(Deferred.await(pending.value.answer))
      if (now < failure.value.nextTryAt) return Option.none()
    }
    const answer = yield* Deferred.make<Option.Option<QuotaReading>>()
    const flight: Measurement = { answer }
    flights.set(key, flight)
    const load = Effect.gen(function* () {
      const page = yield* Effect.option(boundedStore(storage.scan({ prefix: key, limit: 1 })))
      const saved = Option.flatMap(page, (rows) => Option.flatMap(
        Option.fromUndefinedOr(rows.entries.find((row) => row.key === key)), (row) => decodeReading(row.value)))
      if (Option.isSome(saved)) return saved
      return yield* measure
    })
    // The coordinator survives the hook. Its one waiter deadline does not
    // interrupt the read: success may still become authoritative in time for
    // a later send, which need not wait out the cooldown to use it.
    yield* Effect.forkDetach(restore(Effect.gen(function* () {
      const worker = yield* Effect.forkChild(load)
      const completed = yield* Fiber.await(worker).pipe(Effect.timeoutOption(FIRST_USAGE_WAIT_MS))
      const reading = Option.flatMap(completed, Exit.match({ onSuccess: (value) => value, onFailure: () => Option.none<QuotaReading>() }))
      if (Option.isSome(reading)) {
        flights.delete(key)
        yield* Deferred.succeed(answer, reading)
        return
      }
      const failedAt = yield* Clock.currentTimeMillis
      flight.failure = { failedAt, nextTryAt: failedAt + FIRST_USAGE_RETRY_MS }
      yield* Deferred.succeed(answer, Option.none())
      if (Option.isNone(completed)) {
        const late = yield* Fiber.await(worker)
        if (late._tag === "Success" && Option.isSome(late.value) && flights.get(key) === flight) flights.delete(key)
      }
    })))
    return yield* restore(Deferred.await(answer))
  }))

/** The holds, readings and caches are small and read by each copy; the steps come from `steps`, one store per process. */
export const layer = (storage: Storage, steps: Steps = ownSteps(storage), authority = holdAuthority()) =>
  Layer.effect(Ledger, Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(authority.enter), (leave) => Effect.sync(leave))
    return Ledger.of({
    steps: (pool) => steps(pool).entries,
    holds: (pool, credentialID) => confirmedHolds(storage, authority, pool, credentialID),
    withHolds: (operation) => authority.lock.withPermits(1)(operation),
    firstReading: firstReading(storage, authority.lock),
    firstReadingFailure: (pool, credentialID) => Effect.sync(() =>
      Option.fromUndefinedOr(flightsOf(authority.lock).get(`${pool}/${readingKey(credentialID)}`)?.failure)),
    // A ledger that cannot be read starts the pool empty.
    restore: Effect.fn("Ledger.restore")(
      function* (pool: PoolId) {
        const entries: Array<{ key: string; value: unknown }> = []
        for (const kind of ["hold/", "model-hold/", "region/", "reading/", "cache/"]) {
          const prefix = `${pool}/${kind}`
          let after: string | undefined
          do {
            const page = yield* storage.scan({ prefix, ...(after === undefined ? {} : { after }), limit: PAGE })
            for (const entry of page.entries) entries.push({ key: entry.key.slice(pool.length + 1), value: entry.value })
            after = page.next
          } while (after !== undefined)
        }
        return ledgerOf(entries, yield* steps(pool).entries, yield* Clock.currentTimeMillis)
      },
      Effect.catchCause(() => Effect.succeed(ledgerOf([], [], 0))),
    ),
    // Holds are published before best-effort history. Until a failed write can
    // be retried, any decision for this pool fails closed.
    record: Effect.fn("Ledger.record")(function* (pool: PoolId, events: ReadonlyArray<Event>, shared?: "unknown") {
      const writes = events.flatMap(writesOf)
      const isHold = (write: Write) => write.key.startsWith("hold/")
      for (const write of writes.filter(isHold)) {
        const key = `${pool}/${write.key}`
        const credentialID = write.key.slice("hold/".length)
        const next = Option.flatMap(Option.liftPredicate(write, (entry) => Predicate.isTagged(entry, "Put")), (put) => Option.map(decodeHold(put.value), withCause))
        if (shared === "unknown") {
          // The authoritative read failed. An old copy's expiration or
          // removal cannot clear a refusal it has not seen. Publish new
          // refusals once storage answers, keeping any stronger hold there.
          if (Option.isNone(next)) continue
          const previous = Option.flatMap(Option.fromUndefinedOr(authority.pending.get(key)), (pending) => pending.next)
          const hold = Option.match(previous, { onNone: () => next.value, onSome: (before) => retainBoth(before, next.value) })
          const { retryAt } = yield* unavailable
          authority.pending.set(key, { credentialID, next: Option.some(hold), retryAt, merge: true })
        } else {
          yield* settleRecordedHold(storage, key, next).pipe(
            Effect.tap(() => Effect.sync(() => { authority.pending.delete(key) })),
            Effect.catch(({ retryAt }) => Effect.sync(() => {
              authority.pending.set(key, { credentialID, next, retryAt, merge: false })
            })),
          )
        }
      }
      for (const event of events) yield* stepsWrite(steps(pool), event)
      for (const write of writes.filter((entry) => !isHold(entry))) {
        const key = `${pool}/${write.key}`
        if (write._tag === "Put") yield* storage.set(key, write.value).pipe(Effect.ignoreCause)
        else if (write._tag === "Remove") yield* storage.remove(key).pipe(Effect.ignoreCause)
        else
          yield* storage.scan({ prefix: key, limit: 1 }).pipe(
            Effect.flatMap((page) => {
              const stored = page.entries.find((entry) => entry.key === key)
              return stored === undefined || !write.stale(stored.value) ? Effect.void : storage.remove(key)
            }),
            Effect.ignoreCause,
          )
      }
    }),
    })
  }))
