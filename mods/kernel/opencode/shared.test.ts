// Executable laws for the cross-session, run-scoped shared store (S1; mirrors
// mods/kernel/SharedStore.tla).
//
// Red by design until the implementor creates mods/kernel/opencode/shared.ts.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { below, generator } from "../../../sim/runtime.ts"
import * as Seed from "../../../sim/seed.ts"
import * as Shared from "./shared.ts"

/** One reading from the shared store: absent entries have `found: false, rev: 0, value: Option.none()`. */
export interface SharedEntry {
  readonly found: boolean
  readonly rev: number
  readonly value: Option.Option<Schema.Json>
}

/** The result of a compare-and-set write: `ok: true` when `expectedRev` matched; the current entry either way. */
export interface SharedWrite extends SharedEntry {
  readonly ok: boolean
}

/**
 * The run-scoped, cross-session shared store contract (type-only declaration).
 * A blind write is impossible by construction: `setIf(expectedRev)` is the only write method.
 */
export interface SharedStore {
  readonly get: (run: string, key: string) => Effect.Effect<SharedEntry>
  readonly setIf: (run: string, key: string, value: Schema.Json, expectedRev: number) => Effect.Effect<SharedWrite>
  readonly list: (run: string) => Effect.Effect<ReadonlyArray<string>>
  readonly remove: (run: string, key: string) => Effect.Effect<void>
}

/** One scanned entry returned by the host's key-value storage. */
export interface StorageRow {
  readonly key: string
  readonly value: Schema.Json
}

/** The CAS-only subset of OpenCode's `ctx.storage` that `mods/kernel/opencode/shared.ts` uses. */
export interface SharedStorage {
  readonly get: (key: string) => Effect.Effect<Option.Option<Schema.Json>>
  readonly setIf: (key: string, value: Schema.Json, expectedRev: Option.Option<number>) => Effect.Effect<boolean>
  readonly scan: (prefix: string, limit: number) => Effect.Effect<ReadonlyArray<StorageRow>>
  readonly remove: (key: string) => Effect.Effect<void>
}

const StoredEnvelope = Schema.Struct({
  rev: Schema.Number,
  value: Schema.Json,
})
const decodeEnvelope = Schema.decodeUnknownOption(StoredEnvelope)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const decodeIds = Schema.decodeUnknownOption(Schema.Array(Schema.String))

const cloneJson = (value: Schema.Json): Schema.Json => decodeJson(encodeJson(value))

/**
 * ORACLE: tiny pure in-test backing store simulating OpenCode's shared SQLite `kv` table
 * (JSON-cloned values, atomic `setIf` checked against stored `rev`, prefix `scan`, `remove`).
 */
const makeBackingOracle = (initial: ReadonlyArray<readonly [string, Schema.Json]> = []) => {
  const entries = new Map<string, Schema.Json>(initial.map(([k, v]) => [k, cloneJson(v)]))

  const storage: SharedStorage = {
    get: (key) =>
      Effect.sync(() => Option.map(Option.fromUndefinedOr(entries.get(key)), cloneJson)),
    setIf: (key, value, expectedRev) =>
      Effect.sync(() => {
        const currentRev = Option.flatMap(Option.fromUndefinedOr(entries.get(key)), (raw) =>
          Option.map(decodeEnvelope(raw), (envelope) => envelope.rev),
        )
        const matches = Option.match(expectedRev, {
          onNone: () => Option.isNone(currentRev),
          onSome: (want) =>
            Option.match(currentRev, {
              onNone: () => false,
              onSome: (have) => have === want,
            }),
        })
        if (!matches) return false
        entries.set(key, cloneJson(value))
        return true
      }),
    scan: (prefix, limit) =>
      Effect.sync(() =>
        [...entries.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .slice(0, limit)
          .map(([key, value]): StorageRow => ({ key, value: cloneJson(value) })),
      ),
    remove: (key) =>
      Effect.sync(() => {
        entries.delete(key)
      }),
  }

  return { entries, storage }
}

const openStore = (storage: SharedStorage, projectId: string): SharedStore => Shared.make(storage, projectId)

const appendOnce = (store: SharedStore, run: string, key: string, id: string): Effect.Effect<SharedWrite> =>
  Effect.gen(function* () {
    const cur = yield* store.get(run, key)
    const prev = Option.getOrElse(Option.flatMap(cur.value, decodeIds), (): ReadonlyArray<string> => [])
    return yield* store.setIf(run, key, [...prev, id], cur.rev)
  })

describe("SharedStore laws (S1)", () => {
  it.effect("a blind write is impossible by construction: only get, setIf, list, remove exist and stale expectedRev is rejected", () =>
    Effect.gen(function* () {
      const backing = makeBackingOracle()
      const store = openStore(backing.storage, "proj-1")

      expect(Object.keys(store).toSorted()).toEqual(["get", "list", "remove", "setIf"])
      expect(Object.hasOwn(store, "set")).toBe(false)

      const first = yield* store.setIf("run-1", "state", { step: 1 }, 0)
      expect(first).toEqual({ ok: true, found: true, rev: 1, value: Option.some({ step: 1 }) })

      const staleZero = yield* store.setIf("run-1", "state", { step: 99 }, 0)
      expect(staleZero).toEqual({ ok: false, found: true, rev: 1, value: Option.some({ step: 1 }) })

      const staleFuture = yield* store.setIf("run-1", "state", { step: 99 }, 5)
      expect(staleFuture).toEqual({ ok: false, found: true, rev: 1, value: Option.some({ step: 1 }) })

      const after = yield* store.get("run-1", "state")
      expect(after).toEqual({ found: true, rev: 1, value: Option.some({ step: 1 }) })
    }),
  )

  Seed.simulationTest(
    "no acknowledged write is lost under interleaved concurrent writers across sessions",
    Effect.gen(function* () {
      const backing = makeBackingOracle()
      const sessionA = openStore(backing.storage, "proj-1")
      const sessionB = openStore(backing.storage, "proj-1")
      const random = generator("shared-store-interleave")

      const drafts: Array<Option.Option<{ readonly rev: number; readonly ids: ReadonlyArray<string>; readonly op: string }>> = [
        Option.none(),
        Option.none(),
      ]
      const stores: ReadonlyArray<SharedStore> = [sessionA, sessionB]
      const acked: Array<string> = []
      const pending: Array<Array<string>> = [
        Arr.makeBy(15, (i) => `A:${i}`),
        Arr.makeBy(15, (i) => `B:${i}`),
      ]

      for (let step = 0; step < 300; step += 1) {
        const who = below(random, 2)
        const picked = Option.all({
          store: Arr.get(stores, who),
          queue: Arr.get(pending, who),
          currentDraft: Arr.get(drafts, who),
        })
        if (Option.isNone(picked)) continue
        const { store, queue, currentDraft } = picked.value

        if (Option.isNone(currentDraft)) {
          const nextOp = Arr.head(queue)
          if (Option.isNone(nextOp)) continue
          const cur = yield* store.get("run-1", "log")
          const ids = Option.getOrElse(Option.flatMap(cur.value, decodeIds), (): ReadonlyArray<string> => [])
          drafts[who] = Option.some({ rev: cur.rev, ids, op: nextOp.value })
          continue
        }

        const draft = currentDraft.value
        const wrote = yield* store.setIf("run-1", "log", [...draft.ids, draft.op], draft.rev)
        drafts[who] = Option.none()
        if (wrote.ok) {
          queue.shift()
          acked.push(draft.op)
        }
      }

      const final = yield* sessionA.get("run-1", "log")
      const storedIds = Option.getOrElse(Option.flatMap(final.value, decodeIds), (): ReadonlyArray<string> => [])
      expect(acked.length).toBeGreaterThan(0)
      expect(final.rev).toBe(acked.length)
      expect(storedIds.length).toBe(acked.length)
      for (const id of acked) {
        expect(storedIds).toContain(id)
      }
    }),
  )

  Seed.simulationTest(
    "revisions are strictly increasing on every accepted write and unchanged on conflicts",
    Effect.gen(function* () {
      const backing = makeBackingOracle()
      const store = openStore(backing.storage, "proj-1")
      const random = generator("shared-store-revs")

      let lastRev = 0
      for (let step = 0; step < 60; step += 1) {
        const expected = Match.value(below(random, 2)).pipe(
          Match.when(0, () => lastRev),
          Match.orElse(() => Math.max(0, lastRev - 1)),
        )
        const res = yield* store.setIf("run-1", "counter", step, expected)
        if (res.ok) {
          expect(res.rev).toBeGreaterThan(lastRev)
          expect(res.rev).toBe(expected + 1)
          lastRev = res.rev
        } else {
          expect(res.rev).toBe(lastRev)
        }
      }

      expect(lastRev).toBeGreaterThan(0)
      const final = yield* store.get("run-1", "counter")
      expect(final.rev).toBe(lastRev)
    }),
  )

  it.effect("a reader never sees a torn value and committed state survives new sessions and server restarts", () =>
    Effect.gen(function* () {
      const backing = makeBackingOracle()
      const session1 = openStore(backing.storage, "proj-1")

      const wrote = yield* session1.setIf("run-1", "checkpoint", { round: 2, checksum: "ok" }, 0)
      expect(wrote.ok).toBe(true)

      // Simulate a new session / server restart reading from the same persisted backing store.
      const afterRestart = openStore(backing.storage, "proj-1")
      expect(yield* afterRestart.get("run-1", "checkpoint")).toEqual({
        found: true,
        rev: 1,
        value: Option.some({ round: 2, checksum: "ok" }),
      })

      // Inject a torn / malformed raw entry directly under a backing key: reader must never surface a torn value.
      const storedKey = Arr.head([...backing.entries.keys()])
      expect(Option.isSome(storedKey)).toBe(true)
      if (Option.isSome(storedKey)) {
        backing.entries.set(`${storedKey.value}-torn`, "half-written-bytes")
      }
      const tornRead = yield* afterRestart.get("run-1", "checkpoint-torn")
      expect(tornRead).toEqual({ found: false, rev: 0, value: Option.none() })

      // A failing write leaves the previous committed value intact.
      const failingStorage: SharedStorage = {
        ...backing.storage,
        setIf: () => Effect.succeed(false),
      }
      const failingWriter = openStore(failingStorage, "proj-1")
      const failed = yield* failingWriter.setIf("run-1", "checkpoint", { round: 3, checksum: "partial" }, 1)
      expect(failed.ok).toBe(false)
      expect(yield* afterRestart.get("run-1", "checkpoint")).toEqual({
        found: true,
        rev: 1,
        value: Option.some({ round: 2, checksum: "ok" }),
      })
    }),
  )

  it.effect("list and remove stay scoped to project and run without leaking across runs or projects", () =>
    Effect.gen(function* () {
      const backing = makeBackingOracle()
      const projA = openStore(backing.storage, "proj-A")
      const projB = openStore(backing.storage, "proj-B")

      yield* appendOnce(projA, "run-1", "units", "u1")
      yield* appendOnce(projA, "run-1", "queue", "q1")
      yield* appendOnce(projA, "run-2", "units", "u2")
      yield* appendOnce(projB, "run-1", "units", "b1")

      expect((yield* projA.list("run-1")).toSorted()).toEqual(["queue", "units"])
      expect((yield* projA.list("run-2")).toSorted()).toEqual(["units"])
      expect((yield* projB.list("run-1")).toSorted()).toEqual(["units"])

      yield* projA.remove("run-1", "queue")
      expect(yield* projA.get("run-1", "queue")).toEqual({ found: false, rev: 0, value: Option.none() })
      expect((yield* projA.list("run-1")).toSorted()).toEqual(["units"])
      expect((yield* projA.get("run-2", "units")).found).toBe(true)
      expect((yield* projB.get("run-1", "units")).found).toBe(true)
    }),
  )

  it.effect("list reads a small key index, under 64 KB for 100 keys whatever the values' sizes", () =>
    Effect.gen(function* () {
      const backing = makeBackingOracle()
      let bytesRead = 0
      const counted: SharedStorage = {
        ...backing.storage,
        get: (key) =>
          backing.storage.get(key).pipe(
            Effect.tap((value) =>
              Effect.sync(() => {
                if (Option.isSome(value)) bytesRead += encodeJson(value.value).length
              }),
            ),
          ),
        scan: (prefix, limit) =>
          backing.storage.scan(prefix, limit).pipe(
            Effect.tap((rows) =>
              Effect.sync(() => {
                for (const row of rows) bytesRead += encodeJson(row.value).length
              }),
            ),
          ),
      }
      const store = openStore(counted, "proj-list")
      const big = "x".repeat(128 * 1024)
      const keys = Array.from({ length: 100 }, (_, index) => `key-${String(index).padStart(3, "0")}`)
      for (const [index, key] of keys.entries()) {
        const wrote = yield* store.setIf("run-1", key, { pad: big, index }, 0)
        expect(wrote.ok).toBe(true)
      }
      bytesRead = 0
      const listed = yield* store.list("run-1")
      expect(listed.toSorted()).toEqual(keys)
      expect(bytesRead).toBeLessThan(64 * 1024)
    }),
  )
})

/** `backing`'s storage, counting the bytes of every value a get or a scan returns, yielding before each call. */
const counting = (backing: ReturnType<typeof makeBackingOracle>) => {
  let bytesRead = 0
  const storage: SharedStorage = {
    get: (key) =>
      Effect.andThen(Effect.yieldNow, backing.storage.get(key)).pipe(
        Effect.tap((value) => Effect.sync(() => {
          if (Option.isSome(value)) bytesRead += encodeJson(value.value).length
        })),
      ),
    setIf: (key, value, expected) => Effect.andThen(Effect.yieldNow, backing.storage.setIf(key, value, expected)),
    scan: (prefix, limit) =>
      Effect.andThen(Effect.yieldNow, backing.storage.scan(prefix, limit)).pipe(
        Effect.tap((rows) => Effect.sync(() => {
          for (const row of rows) bytesRead += encodeJson(row.value).length
        })),
      ),
    remove: (key) => Effect.andThen(Effect.yieldNow, backing.storage.remove(key)),
  }
  return { storage, bytes: () => bytesRead, reset: () => void (bytesRead = 0) }
}

/** A store as the earlier version left it: `count` values of about 64 KB under the run, and no key index. */
const oldStore = (count: number) => {
  const pad = "o".repeat(64 * 1024)
  const keys = Array.from({ length: count }, (_, index) => `old-${String(index).padStart(3, "0")}`)
  const backing = makeBackingOracle(keys.map((key, index) => [`shared:proj-old:run-1:${key}`, { rev: 1, value: { pad, index } }] as const))
  return { backing, keys }
}

describe("SharedStore over a store the earlier version wrote (no key index)", () => {
  it.effect("lists the old keys before any write, every key after a write and a delete, and builds the index once", () =>
    Effect.gen(function* () {
      const { backing, keys } = oldStore(100)
      const seam = counting(backing)
      const store = openStore(seam.storage, "proj-old")
      expect((yield* store.list("run-1")).toSorted()).toEqual(keys)
      // The one build of the index read the old values once: about 100 × 64 KB.
      const built = seam.bytes()
      expect(built).toBeGreaterThan(100 * 64 * 1024)
      expect(built).toBeLessThan(2 * 100 * 64 * 1024)
      expect((yield* store.setIf("run-1", "new-key", { n: 1 }, 0)).ok).toBe(true)
      seam.reset()
      expect((yield* store.list("run-1")).toSorted()).toEqual([...keys, "new-key"].toSorted())
      expect(seam.bytes()).toBeLessThan(64 * 1024)
      yield* store.remove("run-1", "old-000")
      seam.reset()
      expect((yield* store.list("run-1")).toSorted()).toEqual([...keys.slice(1), "new-key"].toSorted())
      expect(seam.bytes()).toBeLessThan(64 * 1024)
    }),
  )

  it.effect("a first write on an old store lists every old key beside the new one", () =>
    Effect.gen(function* () {
      const { backing, keys } = oldStore(100)
      const store = openStore(counting(backing).storage, "proj-old")
      expect((yield* store.setIf("run-1", "new-key", { n: 1 }, 0)).ok).toBe(true)
      expect((yield* store.list("run-1")).toSorted()).toEqual([...keys, "new-key"].toSorted())
    }),
  )

  it.effect("writers that build the index at once lose no key", () =>
    Effect.gen(function* () {
      const { backing, keys } = oldStore(20)
      const writers = Array.from({ length: 8 }, (_, index) => `racer-${index}`)
      yield* Effect.forEach(
        writers,
        (key) => openStore(counting(backing).storage, "proj-old").setIf("run-1", key, { key }, 0),
        { concurrency: writers.length },
      )
      const listed = yield* openStore(backing.storage, "proj-old").list("run-1")
      expect(listed.toSorted()).toEqual([...keys, ...writers].toSorted())
    }),
  )
})
