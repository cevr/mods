// Each session's stored bindings, in the plugin's storage: one small manifest key beside a chunk key per piece of
// each binding (a binding too large for one chunk is split across as many chunk keys as it takes). A snapshot
// writes only the chunks whose content hash changed and the manifest, and its compare-and-set revision sits at the
// manifest's top level, so the revision check parses only the small manifest and never a value.
//
// The manifest is `<key>:manifest`, with chunks `<key>:chunk:<hash>:<index>`, where `<key>` is `kernel:<session>`.
// An earlier version wrote one value at `<key>`: `{ bindings: [{ name, value }] }` (`Stored`). That shape still
// loads. On a session's next save the new shape is written and read back before the old single value is removed;
// after that an earlier version reading `<key>` finds no entry and starts an empty kernel, never an error.
//
// The entry carries the engine that wrote it (engine.ts): a manifest omits `engine` for Bun, as earlier entries did,
// and names another engine. An entry written by another engine is never restored: its bindings load with no value
// (`unrestorable`), so the guard (engine.ts `guardForeign`) keeps them from the worker and the new kernel names each
// one lost, once.
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { SnapshotBinding, type Json } from "../frame.ts"
import { Snapshots, Workers } from "../service.ts"
import { type Engine, unrestorable } from "../engine.ts"
import { removeKept } from "../worker/kept.ts"
import { KernelSessionId } from "../session.ts"

export const STORAGE_PREFIX = "kernel:"

/**
 * Where a session the store keeps on Luau (engine.ts `moved`) keeps what it binds now: beside its `kernel:` row, which
 * Luau wrote and which stays as it is, so an earlier version still restores the session's Luau bindings from it.
 */
export const MOVED_PREFIX = "kernel-after-luau:"

/** What one session's earlier entry holds: one big value. */
export const Stored = Schema.Struct({ engine: Schema.optionalKey(Schema.String), bindings: Schema.Array(SnapshotBinding) })
export interface Stored extends Schema.Schema.Type<typeof Stored> {}

const FORMAT = 1
/** Characters of a value's JSON text kept in one chunk key (about 256 KiB as UTF-16). */
const CHUNK_CHARS = 128 * 1024

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

const ManifestEntry = Schema.Struct({
  name: Schema.String,
  hash: Schema.String,
  chunks: PositiveInt,
})
interface ManifestEntry extends Schema.Schema.Type<typeof ManifestEntry> {}

const Manifest = Schema.Struct({
  format: Schema.Literal(FORMAT),
  rev: PositiveInt,
  engine: Schema.optionalKey(Schema.String),
  bindings: Schema.Array(ManifestEntry),
})
interface Manifest extends Schema.Schema.Type<typeof Manifest> {}

const decodeManifest = Schema.decodeUnknownOption(Manifest)
const decodeStored = Schema.decodeUnknownOption(Stored)
const decodeString = Schema.decodeUnknownOption(Schema.String)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** The plugin's storage, as the kernel uses it. The host's storage does not fail; a read that breaks counts as empty. */
export interface Store {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Json) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
  /** Compare-and-set by the value's top-level `rev`, when the host offers it. */
  readonly setIf?: (key: string, value: Json, rev?: number) => Effect.Effect<boolean>
  /** Pages keys under a prefix, when the host offers it: a drop sweeps chunks no manifest names. */
  readonly scan?: (options: { readonly prefix: string; readonly after?: string; readonly limit?: number }) => Effect.Effect<{
    readonly entries: ReadonlyArray<{ readonly key: string }>
    readonly next?: string
  }>
}

const manifestKey = (base: string): string => `${base}:manifest`
const chunkKey = (base: string, hash: string, index: number): string => `${base}:chunk:${hash}:${index}`
const hashOf = (text: string): string => Bun.hash(text).toString(36)

/** The bindings an earlier one-value entry gives `engine`: its own, or another engine's as names alone. */
const bindingsFor = (engine: Engine, stored: Stored): ReadonlyArray<SnapshotBinding> => {
  const writer = Option.getOrElse(Option.fromUndefinedOr(stored.engine), () => "bun")
  if (writer === engine) return stored.bindings
  return stored.bindings.map(({ name }) => ({ name, value: unrestorable(writer) }))
}

const readManifest = (store: Store, base: string) =>
  store.get(manifestKey(base)).pipe(
    Effect.map((value) => Option.flatMap(Option.fromUndefinedOr(value), decodeManifest)),
    Effect.catchCause(() => Effect.succeedNone),
  )

const readLegacy = (store: Store, base: string) =>
  store.get(base).pipe(
    Effect.map((value) => Option.flatMap(Option.fromUndefinedOr(value), decodeStored)),
    Effect.catchCause(() => Effect.succeedNone),
  )

const readChunk = (store: Store, key: string) =>
  store.get(key).pipe(
    Effect.map((value) => Option.flatMap(Option.fromUndefinedOr(value), decodeString)),
    Effect.catchCause(() => Effect.succeedNone),
  )

/** The manifest's bindings, read from its chunks; another engine's bindings load as names alone. */
const manifestBindings = (store: Store, engine: Engine, base: string, manifest: Manifest): Effect.Effect<ReadonlyArray<SnapshotBinding>> => {
  const writer = Option.getOrElse(Option.fromUndefinedOr(manifest.engine), () => "bun")
  if (writer !== engine) return Effect.succeed(manifest.bindings.map(({ name }) => ({ name, value: unrestorable(writer) })))
  return Effect.gen(function* () {
    const bindings: Array<SnapshotBinding> = []
    for (const entry of manifest.bindings) {
      let text = ""
      for (let index = 0; index < entry.chunks; index++) {
        const chunk = yield* readChunk(store, chunkKey(base, entry.hash, index))
        if (Option.isNone(chunk)) return []
        text += chunk.value
      }
      const decoded = decodeJson(text)
      if (Option.isNone(decoded)) return []
      bindings.push({ name: entry.name, value: decoded.value })
    }
    return bindings
  })
}

const loadNew = (store: Store, engine: Engine, base: string) =>
  Effect.gen(function* () {
    const manifest = yield* readManifest(store, base)
    if (Option.isSome(manifest)) return yield* manifestBindings(store, engine, base, manifest.value)
    const legacy = yield* readLegacy(store, base)
    return Option.match(legacy, {
      onNone: (): ReadonlyArray<SnapshotBinding> => [],
      onSome: (stored) => bindingsFor(engine, stored),
    })
  }).pipe(Effect.catchCause(() => Effect.succeed([])))

/** Reads the new shape back: every manifest entry and every chunk must decode and hash to what was written. */
const verifyManifest = (store: Store, base: string, entries: ReadonlyArray<ManifestEntry>) =>
  Effect.gen(function* () {
    const manifest = yield* readManifest(store, base)
    if (Option.isNone(manifest)) return false
    if (manifest.value.bindings.length !== entries.length) return false
    for (let position = 0; position < entries.length; position++) {
      const wanted = entries[position]!
      const found = manifest.value.bindings[position]!
      if (found.name !== wanted.name || found.hash !== wanted.hash || found.chunks !== wanted.chunks) return false
      let text = ""
      for (let index = 0; index < found.chunks; index++) {
        const chunk = yield* readChunk(store, chunkKey(base, found.hash, index))
        if (Option.isNone(chunk)) return false
        text += chunk.value
      }
      if (hashOf(text) !== found.hash || Option.isNone(decodeJson(text))) return false
    }
    return true
  }).pipe(Effect.catchCause(() => Effect.succeed(false)))

const chunkKeysOf = (base: string, entries: ReadonlyArray<{ readonly hash: string; readonly chunks: number }>): Set<string> => {
  const keys = new Set<string>()
  for (const entry of entries) for (let index = 0; index < entry.chunks; index++) keys.add(chunkKey(base, entry.hash, index))
  return keys
}

interface Plan {
  readonly binding: SnapshotBinding
  readonly hash: string
  readonly chunks: number
}

const plansOf = (bindings: ReadonlyArray<SnapshotBinding>): ReadonlyArray<Plan> =>
  bindings.map((binding) => {
    const text = encodeJson(binding.value)
    return { binding, hash: hashOf(text), chunks: Math.max(1, Math.ceil(text.length / CHUNK_CHARS)) }
  })

const entriesOf = (plans: ReadonlyArray<Plan>): ReadonlyArray<ManifestEntry> =>
  plans.map(({ binding, hash, chunks }) => ({ name: binding.name, hash, chunks }))

const writeMissingChunks = (
  store: Store,
  base: string,
  plans: ReadonlyArray<Plan>,
  priorHashes: ReadonlySet<string>,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const seen = new Set<string>()
    for (const plan of plans) {
      if (seen.has(plan.hash)) continue
      seen.add(plan.hash)
      if (priorHashes.has(plan.hash)) continue
      const text = encodeJson(plan.binding.value)
      for (let index = 0; index < plan.chunks; index++) {
        yield* store.set(chunkKey(base, plan.hash, index), text.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS))
      }
    }
  })

const manifestValue = (engine: Engine, rev: number, entries: ReadonlyArray<ManifestEntry>): Json => {
  const base: Json = { format: FORMAT, rev, bindings: entries }
  if (engine === "bun") return base
  return { ...base, engine }
}

const writeManifest = (store: Store, key: string, value: Json, expected: Option.Option<number>): Effect.Effect<boolean> => {
  const setIf = Option.fromUndefinedOr(store.setIf)
  if (Option.isSome(setIf)) return setIf.value(key, value, Option.getOrUndefined(expected))
  return store.set(key, value).pipe(Effect.as(true))
}

const removeOrphans = (store: Store, base: string, before: ReadonlySet<string>, after: ReadonlySet<string>): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (const key of before) if (!after.has(key)) yield* store.remove(key)
  })

/** Removes every chunk key under the session's prefix that no manifest names (a save that died before its manifest). */
const sweepOrphans = (store: Store, base: string, named: ReadonlySet<string>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const scan = Option.fromUndefinedOr(store.scan)
    if (Option.isNone(scan)) return
    const prefix = `${base}:chunk:`
    let after = Option.none<string>()
    while (true) {
      const page = yield* scan.value({
        prefix,
        ...Option.match(after, { onNone: () => ({}), onSome: (cursor) => ({ after: cursor }) }),
        limit: 128,
      })
      for (const entry of page.entries) if (!named.has(entry.key)) yield* store.remove(entry.key)
      const next = Option.fromUndefinedOr(page.next)
      if (Option.isNone(next) || page.entries.length === 0) return
      after = next
    }
  })

const saveOnce = (
  store: Store,
  base: string,
  engine: Engine,
  plans: ReadonlyArray<Plan>,
  entries: ReadonlyArray<ManifestEntry>,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const existing = yield* readManifest(store, base)
    let legacy = Option.none<Stored>()
    if (Option.isNone(existing)) legacy = yield* readLegacy(store, base)
    const prior = Option.match(existing, { onNone: (): ReadonlyArray<ManifestEntry> => [], onSome: (manifest) => manifest.bindings })
    const priorHashes = new Set(prior.map((entry) => entry.hash))
    yield* writeMissingChunks(store, base, plans, priorHashes)
    const rev = Option.match(existing, { onNone: () => 1, onSome: (manifest) => manifest.rev + 1 })
    const candidate = manifestValue(engine, rev, entries)
    const expected = Option.map(existing, (manifest) => manifest.rev)
    const won = yield* writeManifest(store, manifestKey(base), candidate, expected)
    if (!won) return false
    if (Option.isSome(legacy)) {
      const verified = yield* verifyManifest(store, base, entries)
      if (verified) yield* store.remove(base)
    }
    yield* removeOrphans(store, base, chunkKeysOf(base, prior), chunkKeysOf(base, entries))
    return true
  })

/**
 * Writes `bindings` under `base` in the manifest-and-chunks shape. Only chunks whose hash was not in the manifest it
 * read are written; the manifest is compare-and-set on its `rev`. When an earlier one-value entry is present, the
 * new shape is verified by reading it back before that old value is removed.
 */
const saveTo = Effect.fn("Snapshots.save")(function* (
  store: Store,
  base: string,
  engine: Engine,
  bindings: ReadonlyArray<SnapshotBinding>,
) {
  const plans = plansOf(bindings)
  const entries = entriesOf(plans)
  for (let attempt = 0; attempt < 64; attempt++) {
    if (yield* saveOnce(store, base, engine, plans, entries)) return
  }
})

const removeAll = Effect.fn("Snapshots.drop")(function* (store: Store, base: string) {
  const manifest = yield* readManifest(store, base)
  const named = new Set<string>()
  for (const entry of Option.toArray(manifest)) {
    for (const key of chunkKeysOf(base, entry.bindings)) {
      named.add(key)
      yield* store.remove(key)
    }
  }
  yield* sweepOrphans(store, base, named)
  yield* store.remove(manifestKey(base))
  yield* store.remove(base)
})

/**
 * The stored bindings of the sessions the store keeps on Luau, each on `engine` now: its own entry (`MOVED_PREFIX`);
 * until it has one, the Luau entry's names, each lost. The Luau entry is read, never written or removed: a dropped
 * session's own entry is emptied, so the Luau names are not told lost again.
 */
export const moved = (store: Store, engine: Engine) => {
  const load = Effect.fn("Snapshots.load")(function* (session: KernelSessionId) {
    const base = MOVED_PREFIX + session
    const manifest = yield* readManifest(store, base)
    if (Option.isSome(manifest)) return yield* manifestBindings(store, engine, base, manifest.value)
    const own = yield* readLegacy(store, base)
    if (Option.isSome(own)) return bindingsFor(engine, own.value)
    const luau = yield* readLegacy(store, STORAGE_PREFIX + session)
    return Option.match(luau, {
      onNone: (): ReadonlyArray<SnapshotBinding> => [],
      onSome: (stored) => bindingsFor(engine, stored),
    })
  })
  return Layer.succeed(
    Snapshots,
    Snapshots.of({
      load: (session) => load(session).pipe(Effect.catchCause(() => Effect.succeed([]))),
      save: (session, bindings) => saveTo(store, MOVED_PREFIX + session, engine, bindings),
      drop: (session) => saveTo(store, MOVED_PREFIX + session, engine, []).pipe(
        Effect.andThen(sweepOrphans(store, MOVED_PREFIX + session, new Set())),
      ),
    }),
  )
}

/**
 * `entries` beside the sessions' own files of bindings under `dir` (worker/kept.ts), where the workers keep them since
 * this version: a drop removes the session's file too (its worker is stopped first; a file it still held open goes
 * with it). The entries are then only read, for a session whose file holds no snapshot yet (one an earlier version
 * stored), and never written again: an earlier version that runs after this one restores what its entry held when
 * this version took over.
 */
export const keptIn = (dir: string, entries: Layer.Layer<Snapshots>) =>
  Layer.effect(
    Snapshots,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const inner = Context.get(yield* Layer.build(entries), Snapshots)
      const removed = (session: string) =>
        removeKept(dir, session).pipe(Effect.catch((cause) => Effect.logWarning("kernel: could not remove a session's kept bindings", { session, cause })), Effect.provideService(FileSystem.FileSystem, fs))
      return Snapshots.of({ ...inner, drop: (session) => inner.drop(session).pipe(Effect.andThen(removed(session))) })
    }),
  )

/**
 * `workers`, whose files of bindings are under `dir` (`ProcessWorkers.Config.keptDir`): the directory is made before
 * each new worker opens its file. One that cannot be made leaves the worker without its file: it hands each snapshot
 * to the store's entry, as before the files.
 */
export const keptWorkers = (dir: string, workers: Layer.Layer<Workers>) =>
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const inner = Context.get(yield* Layer.build(workers), Workers)
      const made = fs.makeDirectory(dir, { recursive: true }).pipe(Effect.catch((cause) => Effect.logWarning("kernel: could not make the directory of kept bindings", { dir, cause })))
      return Workers.of({ ...inner, reopen: (session, waitMs) => Effect.andThen(made, inner.reopen(session, waitMs)) })
    }),
  )

export const layer = (store: Store, engine: Engine = "bun") => {
  const load = Effect.fn("Snapshots.load")(function* (session: KernelSessionId) {
    return yield* loadNew(store, engine, STORAGE_PREFIX + session)
  })
  return Layer.succeed(
    Snapshots,
    Snapshots.of({
      load: (session) => load(session),
      save: (session, bindings) => saveTo(store, STORAGE_PREFIX + session, engine, bindings),
      drop: (session) => removeAll(store, STORAGE_PREFIX + session),
    }),
  )
}
