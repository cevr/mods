// Cursor-backed, CAS-only rebuildable cache for folded log-view state (plan §7.3).
//
// Stored in the cross-session kernel shared store under:
// - cache key:     run "logview", key "cache"        -> shared:<projectID>:logview:cache
// - tombstone key: run "tombstone", key <sessionID>  -> shared:<projectID>:tombstone:<sessionID>
//
// Tombstones live under a separate run prefix so deleting or invalidating the
// cache never loses archived session records. Every write goes through CAS
// (`setIf`); blind writes are impossible by construction.
import { Array as Arr, Effect, Option, Order, Schema } from "effect"
import { EMPTY, type FoldState, FoldStateSchema, fold, resume } from "./fold.ts"
import { CallRecord } from "./record.ts"

export { archiveSession, cachedStores, liveSessions, scanLog } from "./scanner.ts"

export const CACHE_VERSION = 1
export const CACHE_RUN = "logview"
export const CACHE_KEY = "cache"
export const TOMBSTONE_RUN = "tombstone"
export const MAX_CAS_ATTEMPTS = 16

/** Structural subset of `mods/kernel/opencode/shared.ts` `SharedEntry`. */
export interface SharedEntry {
  readonly found: boolean
  readonly rev: number
  readonly value: Option.Option<Schema.Json>
}

/** Structural subset of `mods/kernel/opencode/shared.ts` `SharedWrite`. */
export interface SharedWrite extends SharedEntry {
  readonly ok: boolean
}

/** Structural CAS-only shared store contract matching `mods/kernel/opencode/shared.ts`. */
export interface SharedStore {
  readonly get: (run: string, key: string) => Effect.Effect<SharedEntry>
  readonly setIf: (run: string, key: string, value: Schema.Json, expectedRev: number) => Effect.Effect<SharedWrite>
  readonly list: (run: string) => Effect.Effect<ReadonlyArray<string>>
  readonly remove: (run: string, key: string) => Effect.Effect<void>
}

/** Versioned cache entry holding per-session message cursors and folded state. */
export const CacheSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  cursors: Schema.Record(Schema.String, Schema.String),
  state: FoldStateSchema,
})
export type CacheSnapshot = typeof CacheSnapshot.Type

/** Archived records for a deleted or retention-swept session. */
export const Tombstone = Schema.Struct({
  version: Schema.Literal(1),
  sessionId: Schema.String,
  records: Schema.Array(CallRecord),
  archivedAt: Schema.String,
})
export type Tombstone = typeof Tombstone.Type

export interface LoadedCache {
  readonly rev: number
  readonly snapshot: CacheSnapshot
}

export interface CommitResult {
  readonly ok: boolean
  readonly rev: number
  readonly snapshot: CacheSnapshot
}

export const EMPTY_SNAPSHOT: CacheSnapshot = {
  version: 1,
  cursors: {},
  state: EMPTY,
}

const decodeSnapshot = Schema.decodeUnknownOption(CacheSnapshot)
const encodeSnapshotRaw = Schema.encodeSync(CacheSnapshot)
const decodeTombstone = Schema.decodeUnknownOption(Tombstone)
const encodeTombstoneRaw = Schema.encodeSync(Tombstone)
const asJson = Schema.decodeUnknownSync(Schema.Json)

const encodeSnapshotJson = (snapshot: CacheSnapshot): Schema.Json => asJson(encodeSnapshotRaw(snapshot))
const encodeTombstoneJson = (tombstone: Tombstone): Schema.Json => asJson(encodeTombstoneRaw(tombstone))

/** Reads and decodes the current cache snapshot; returns `Option.none()` on miss, corruption, or version mismatch. */
export const read = Effect.fn("LogViewCache.read")(function* (store: SharedStore) {
  const entry = yield* store.get(CACHE_RUN, CACHE_KEY)
  if (!entry.found) return Option.none<LoadedCache>()
  return Option.map(Option.flatMap(entry.value, decodeSnapshot), (snapshot): LoadedCache => ({
    rev: entry.rev,
    snapshot,
  }))
})

/** Compare-and-set write of `snapshot` at `expectedRev` (pass 0 to create). */
export const writeIf = Effect.fn("LogViewCache.writeIf")(function* (
  store: SharedStore,
  snapshot: CacheSnapshot,
  expectedRev: number,
) {
  const res = yield* store.setIf(CACHE_RUN, CACHE_KEY, encodeSnapshotJson(snapshot), expectedRev)
  return { ok: res.ok, rev: res.rev, snapshot }
})

/**
 * Incrementally folds `records` and merges `cursors` into the cached snapshot
 * using bounded CAS retries. Never performs a blind write.
 */
export const advance = Effect.fn("LogViewCache.advance")(function* (
  store: SharedStore,
  records: ReadonlyArray<CallRecord>,
  cursors: Readonly<Record<string, string>>,
  maxAttempts: number = MAX_CAS_ATTEMPTS,
) {
  let latest: CommitResult = { ok: false, rev: 0, snapshot: EMPTY_SNAPSHOT }
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const entry = yield* store.get(CACHE_RUN, CACHE_KEY)
    const loaded = Option.flatMap(entry.value, decodeSnapshot)
    const base: CacheSnapshot = Option.getOrElse(loaded, () => EMPTY_SNAPSHOT)
    let expectedRev = 0
    if (entry.found) expectedRev = entry.rev
    const nextSnapshot: CacheSnapshot = {
      version: 1,
      cursors: { ...base.cursors, ...cursors },
      state: resume(base.state, records),
    }
    const wrote = yield* writeIf(store, nextSnapshot, expectedRev)
    latest = wrote
    if (wrote.ok) return wrote
  }
  return latest
})

/** Removes the cache key without touching session tombstones. */
export const invalidate = Effect.fn("LogViewCache.invalidate")(function* (store: SharedStore) {
  yield* store.remove(CACHE_RUN, CACHE_KEY)
})

/** Stores or updates one deleted/swept session's tombstone via CAS. */
export const writeTombstone = Effect.fn("LogViewCache.writeTombstone")(function* (
  store: SharedStore,
  tombstone: Tombstone,
  maxAttempts: number = MAX_CAS_ATTEMPTS,
) {
  let lastRev = 0
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = yield* store.get(TOMBSTONE_RUN, tombstone.sessionId)
    let expectedRev = 0
    if (current.found) expectedRev = current.rev
    const res = yield* store.setIf(TOMBSTONE_RUN, tombstone.sessionId, encodeTombstoneJson(tombstone), expectedRev)
    lastRev = res.rev
    if (res.ok) return { ok: true, rev: res.rev }
  }
  return { ok: false, rev: lastRev }
})

/** Reads all valid session tombstones in deterministic sorted session-id order. */
export const readTombstones = Effect.fn("LogViewCache.readTombstones")(function* (store: SharedStore) {
  const keys = Arr.sort(yield* store.list(TOMBSTONE_RUN), Order.String)
  const out: Array<Tombstone> = []
  for (const key of keys) {
    const entry = yield* store.get(TOMBSTONE_RUN, key)
    const decoded = Option.flatMap(entry.value, decodeTombstone)
    if (Option.isSome(decoded)) {
      out.push(decoded.value)
    }
  }
  return out
})

/**
 * Rebuilds the cache deterministically from all persisted tombstones plus
 * `liveRecords` and commits the rebuilt snapshot via CAS.
 */
export const rebuild = Effect.fn("LogViewCache.rebuild")(function* (
  store: SharedStore,
  liveRecords: ReadonlyArray<CallRecord>,
  cursors: Readonly<Record<string, string>>,
  maxAttempts: number = MAX_CAS_ATTEMPTS,
) {
  const tombstones = yield* readTombstones(store)
  const tombstoneRecords: Array<CallRecord> = []
  for (const tombstone of tombstones) {
    for (const rec of tombstone.records) {
      tombstoneRecords.push(rec)
    }
  }
  const rebuiltState: FoldState = fold([...tombstoneRecords, ...liveRecords])
  const snapshot: CacheSnapshot = {
    version: 1,
    cursors: { ...cursors },
    state: rebuiltState,
  }
  let latest: CommitResult = { ok: false, rev: 0, snapshot }
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = yield* store.get(CACHE_RUN, CACHE_KEY)
    let expectedRev = 0
    if (current.found) expectedRev = current.rev
    const wrote = yield* writeIf(store, snapshot, expectedRev)
    latest = wrote
    if (wrote.ok) return wrote
  }
  return latest
})
