// Each session's stored bindings, in the plugin's storage under
// `kernel:<sessionID>` as `{ bindings: [{ name, value }] }`: the shape every
// earlier version wrote, so stored sessions keep restoring. A value is the
// worker codec's encoding (worker/codec.ts), stored as it came.
//
// The entry carries the engine that wrote it (engine.ts): `engine` names it,
// and an entry without one is Bun's, as every earlier version wrote it. Bun
// writes no tag, so its entries keep that shape. An entry written by another
// engine is never restored: its bindings load with no value (`unrestorable`), so
// the guard (engine.ts `guardForeign`) keeps them from the worker and the new
// kernel names each one lost, once.
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { SnapshotBinding, type Json } from "../frame.ts"
import { Snapshots, Workers } from "../service.ts"
import { type Engine, unrestorable } from "../engine.ts"
import { removeKept } from "../worker/kept.ts"

export const STORAGE_PREFIX = "kernel:"

/**
 * Where a session the store keeps on Luau (engine.ts `moved`) keeps what it binds now: beside its `kernel:` row, which
 * Luau wrote and which stays as it is, so an earlier version still restores the session's Luau bindings from it.
 */
export const MOVED_PREFIX = "kernel-after-luau:"

/** What one session's entry holds. */
export const Stored = Schema.Struct({ engine: Schema.optionalKey(Schema.String), bindings: Schema.Array(SnapshotBinding) })
export interface Stored extends Schema.Schema.Type<typeof Stored> {}

/** The plugin's storage, as the kernel uses it. The host's storage does not fail; a read that breaks counts as empty. */
export interface Store {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Json) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
}

const decodeStored = Schema.decodeUnknownOption(Stored)

/** The bindings an entry gives `engine`: its own, or another engine's as names alone. */
const bindingsFor = (engine: Engine, stored: Stored): ReadonlyArray<SnapshotBinding> => {
  const writer = Option.getOrElse(Option.fromUndefinedOr(stored.engine), () => "bun")
  if (writer === engine) return stored.bindings
  return stored.bindings.map(({ name }) => ({ name, value: unrestorable(writer) }))
}

/** The entry `engine` writes: Bun's without a tag, as every earlier version wrote it; another engine's tagged. */
const entryOf = (engine: Engine, bindings: ReadonlyArray<SnapshotBinding>): Json => {
  const list = bindings.map(({ name, value }) => ({ name, value }))
  if (engine === "bun") return { bindings: list }
  return { engine, bindings: list }
}

const loadFrom = (store: Store, key: string) =>
  store.get(key).pipe(
    Effect.map(decodeStored),
    // An entry that cannot be read, or holds something else, holds no bindings: the kernel starts empty.
    Effect.catchCause(() => Effect.succeedNone),
  )

/**
 * The stored bindings of the sessions the store keeps on Luau, each on `engine` now: its own entry (`MOVED_PREFIX`);
 * until it has one, the Luau entry's names, each lost. The Luau entry is read, never written or removed: a dropped
 * session's own entry is emptied, so the Luau names are not told lost again.
 */
export const moved = (store: Store, engine: Engine) =>
  Layer.succeed(
    Snapshots,
    Snapshots.of({
      load: (session) =>
        loadFrom(store, MOVED_PREFIX + session).pipe(
          Effect.flatMap((own) => Option.match(own, { onSome: (stored) => Effect.succeedSome(stored), onNone: () => loadFrom(store, STORAGE_PREFIX + session) })),
          Effect.map((found): ReadonlyArray<SnapshotBinding> => Option.match(found, { onNone: () => [], onSome: (stored) => bindingsFor(engine, stored) })),
          Effect.withSpan("Snapshots.load"),
        ),
      save: (session, bindings) => store.set(MOVED_PREFIX + session, entryOf(engine, bindings)).pipe(Effect.withSpan("Snapshots.save")),
      drop: (session) => store.set(MOVED_PREFIX + session, entryOf(engine, [])).pipe(Effect.withSpan("Snapshots.drop")),
    }),
  )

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

export const layer = (store: Store, engine: Engine = "bun") =>
  Layer.succeed(
    Snapshots,
    Snapshots.of({
      load: (session) =>
        store.get(STORAGE_PREFIX + session).pipe(
          Effect.map((value) => Option.match(decodeStored(value), { onNone: () => [], onSome: (stored) => bindingsFor(engine, stored) })),
          // An entry that cannot be read, or holds something else, holds no bindings: the kernel starts empty.
          Effect.catchCause(() => Effect.succeed([])),
          Effect.withSpan("Snapshots.load"),
        ),
      save: (session, bindings) => store.set(STORAGE_PREFIX + session, entryOf(engine, bindings)).pipe(Effect.withSpan("Snapshots.save")),
      drop: (session) => store.remove(STORAGE_PREFIX + session).pipe(Effect.withSpan("Snapshots.drop")),
    }),
  )
