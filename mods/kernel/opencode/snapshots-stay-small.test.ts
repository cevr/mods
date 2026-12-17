// The snapshot store stays small: one small manifest and per-binding chunks. A cell end writes and reads what
// changed, the revision check parses only the small manifest, old one-value stores still open and migrate, and a
// session migrated by the new shape leaves the old code an empty kernel rather than a crash.
import { describe, expect } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "../frame.ts"
import { SnapshotBinding } from "../frame.ts"
import { Snapshots } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import * as OpenCodeSnapshots from "./snapshots.ts"

const KiB = 1024
const MiB = 1024 * KiB
const session = KernelSessionId.make("ses_1")
const legacyKey = `kernel:${session}`

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const RevOnly = Schema.Struct({ rev: Schema.optionalKey(Schema.Number) })
const decodeRev = Schema.decodeUnknownOption(Schema.fromJsonString(RevOnly))

const OldStored = Schema.Struct({ engine: Schema.optionalKey(Schema.String), bindings: Schema.Array(SnapshotBinding) })
const decodeOld = Schema.decodeUnknownOption(OldStored)

type Op = { readonly op: "get" | "set" | "setIf" | "remove"; readonly key: string; readonly bytes?: number }

/** The plugin's storage as a seam that counts the bytes of every value read or written, and what setIf parses. */
const seam = (initial: ReadonlyArray<readonly [string, Json]> = []) => {
  const entries = new Map<string, string>(initial.map(([key, value]) => [key, encodeJson(value)]))
  let bytesWritten = 0
  let bytesRead = 0
  let revisionChecks = 0
  let maxRevisionParsed = 0
  const operations: Array<Op> = []
  const store = {
    get: (key: string) =>
      Effect.sync(() => {
        const text = Option.fromUndefinedOr(entries.get(key))
        if (Option.isNone(text)) {
          operations.push({ op: "get", key })
          return Option.none()
        }
        bytesRead += text.value.length
        operations.push({ op: "get", key, bytes: text.value.length })
        return Option.match(decodeJson(text.value), {
          onNone: () => Option.none(),
          onSome: (value) => value,
        })
      }),
    set: (key: string, value: Json) =>
      Effect.sync(() => {
        const text = encodeJson(value)
        bytesWritten += text.length
        entries.set(key, text)
        operations.push({ op: "set", key, bytes: text.length })
      }),
    setIf: (key: string, value: Json, rev?: number) =>
      Effect.sync(() => {
        revisionChecks += 1
        const found = Option.fromUndefinedOr(entries.get(key))
        const wanted = Option.fromUndefinedOr(rev)
        if (Option.isNone(wanted)) {
          if (Option.isSome(found)) return false
        } else {
          if (Option.isNone(found)) return false
          maxRevisionParsed = Math.max(maxRevisionParsed, found.value.length)
          const actual = Option.flatMap(decodeRev(found.value), (parsed) => Option.fromUndefinedOr(parsed.rev))
          if (!Option.contains(actual, wanted.value)) return false
        }
        const text = encodeJson(value)
        bytesWritten += text.length
        entries.set(key, text)
        operations.push({ op: "setIf", key, bytes: text.length })
        return true
      }),
    remove: (key: string) =>
      Effect.sync(() => {
        entries.delete(key)
        operations.push({ op: "remove", key })
      }),
    scan: (options: { readonly prefix: string; readonly after?: string; readonly limit?: number }) =>
      Effect.sync(() => {
        const keys = [...entries.keys()]
          .filter((key) =>
            key.startsWith(options.prefix) &&
            Option.match(Option.fromUndefinedOr(options.after), { onNone: () => true, onSome: (after) => key > after }),
          )
          .toSorted()
        const limit = Option.getOrElse(Option.fromUndefinedOr(options.limit), () => keys.length)
        const page = keys.slice(0, limit)
        for (const key of page) {
          const text = Option.fromUndefinedOr(entries.get(key))
          if (Option.isSome(text)) bytesRead += text.value.length
        }
        const last = Option.fromUndefinedOr(page[page.length - 1])
        const next = Option.filter(last, () => page.length < keys.length)
        return {
          entries: page.map((key) => ({ key })),
          ...Option.match(next, { onNone: () => ({}), onSome: (key) => ({ next: key }) }),
        }
      }),
  } satisfies OpenCodeSnapshots.Store
  return {
    entries,
    store,
    operations,
    reset: () => {
      bytesWritten = 0
      bytesRead = 0
      revisionChecks = 0
      maxRevisionParsed = 0
      operations.length = 0
    },
    state: () => ({ bytesWritten, bytesRead, revisionChecks, maxRevisionParsed }),
  }
}

type SnapshotService = Parameters<typeof Snapshots.of>[0]

const use = <A>(s: ReturnType<typeof seam>, body: (snapshots: SnapshotService) => Effect.Effect<A>) =>
  Snapshots.use(body).pipe(Effect.provide(OpenCodeSnapshots.layer(s.store)))

const useMoved = <A>(s: ReturnType<typeof seam>, body: (snapshots: SnapshotService) => Effect.Effect<A>) =>
  Snapshots.use(body).pipe(Effect.provide(OpenCodeSnapshots.moved(s.store, "bun")))

/** What today's main's loader reads from `entries`: the old one-value shape, or an empty kernel, never a throw. */
const oldCodeLoad = (entries: ReadonlyMap<string, string>): ReadonlyArray<{ readonly name: string; readonly value: Json }> => {
  const parsed = Option.flatMap(Option.fromUndefinedOr(entries.get(legacyKey)), decodeJson)
  return Option.match(parsed, {
    onNone: (): ReadonlyArray<{ readonly name: string; readonly value: Json }> => [],
    onSome: (value) =>
      Option.match(decodeOld(value), {
        onNone: (): ReadonlyArray<{ readonly name: string; readonly value: Json }> => [],
        onSome: ({ bindings }) => bindings,
      }),
  })
}

describe("snapshots stay small", () => {
  it.effect("(a) a cell end writes and reads what changed, not the whole 50 MB snapshot", () =>
    Effect.gen(function* () {
      const s = seam()
      const size = (50 * MiB) / 200
      const fixture = Array.from({ length: 200 }, (_, i) => ({ name: `b${i}`, value: `${i}:` + "x".repeat(size) }))
      yield* use(s, (snapshots) => snapshots.save(session, fixture))
      s.reset()
      const changed = fixture.map((binding, i) => {
        if (i === 100) return { name: binding.name, value: "changed" }
        return binding
      })
      yield* use(s, (snapshots) => snapshots.save(session, changed))
      const { bytesWritten, bytesRead } = s.state()
      expect(bytesWritten).toBeLessThan(MiB)
      expect(bytesRead).toBeLessThan(MiB)
      expect(yield* use(s, (snapshots) => snapshots.load(session))).toEqual(changed)
    }),
  )

  it.effect("(b) the revision check parses only a small manifest, never a snapshot value", () =>
    Effect.gen(function* () {
      const s = seam()
      const fixture = Array.from({ length: 200 }, (_, i) => ({ name: `b${i}`, value: `${i}:` + "y".repeat(8 * KiB) }))
      yield* use(s, (snapshots) => snapshots.save(session, fixture))
      s.reset()
      const changed = fixture.map((binding, i) => {
        if (i === 50) return { name: binding.name, value: "changed" }
        return binding
      })
      yield* use(s, (snapshots) => snapshots.save(session, changed))
      const { revisionChecks, maxRevisionParsed } = s.state()
      expect(revisionChecks).toBeGreaterThan(0)
      expect(maxRevisionParsed).toBeGreaterThan(0)
      expect(maxRevisionParsed).toBeLessThan(64 * KiB)
    }),
  )

  it.effect("(d) an old one-value store restores, migrates at its next save, and only then removes the old value", () =>
    Effect.gen(function* () {
      const oldBindings: ReadonlyArray<{ readonly name: string; readonly value: Json }> = [
        { name: "alpha", value: "old-alpha" },
        { name: "beta", value: { nested: [1, 2, 3] } },
      ]
      const s = seam([[legacyKey, { bindings: oldBindings }]])
      expect(yield* use(s, (snapshots) => snapshots.load(session))).toEqual(oldBindings)

      const next: ReadonlyArray<{ readonly name: string; readonly value: Json }> = [
        { name: "alpha", value: "new-alpha" },
        { name: "beta", value: { nested: [1, 2, 3] } },
        { name: "gamma", value: "g" },
      ]
      s.reset()
      yield* use(s, (snapshots) => snapshots.save(session, next))

      const ops = s.operations
      const lastWrite = ops.findLastIndex((op) => op.op === "set" || op.op === "setIf")
      const removeIndex = ops.findIndex((op) => op.op === "remove" && op.key === legacyKey)
      expect(lastWrite).toBeGreaterThanOrEqual(0)
      expect(removeIndex).toBeGreaterThan(lastWrite)
      expect(ops.slice(lastWrite + 1, removeIndex).some((op) => op.op === "get")).toBe(true)
      expect(ops.filter((op) => op.op === "remove").map((op) => op.key)).toEqual([legacyKey])
      expect([...s.entries.keys()].includes(legacyKey)).toBe(false)
      expect(yield* use(s, (snapshots) => snapshots.load(session))).toEqual(next)
      expect(oldCodeLoad(s.entries)).toEqual([])

      const fresh = seam()
      yield* use(fresh, (snapshots) => snapshots.save(session, next))
      expect(oldCodeLoad(fresh.entries)).toEqual([])
    }),
  )

  it.effect("a drop sweeps chunk keys no manifest names (a save that died before writing its manifest)", () =>
    Effect.gen(function* () {
      const s = seam()
      yield* use(s, (snapshots) => snapshots.save(session, [{ name: "kept", value: "v" }]))
      s.entries.set(`${legacyKey}:chunk:orphan:0`, encodeJson("orphan"))
      s.entries.set(`${legacyKey}:chunk:orphan:1`, encodeJson("orphan-two"))
      expect([...s.entries.keys()].filter((key) => key.startsWith(`${legacyKey}:chunk:`)).length).toBeGreaterThan(1)
      yield* use(s, (snapshots) => snapshots.drop(session))
      expect([...s.entries.keys()].filter((key) => key.startsWith(legacyKey))).toEqual([])
    }),
  )

  it.effect("a moved session's drop sweeps chunk keys no manifest names too", () =>
    Effect.gen(function* () {
      const s = seam()
      const movedKey = `${OpenCodeSnapshots.MOVED_PREFIX}${session}`
      s.entries.set(`${movedKey}:chunk:orphan:0`, encodeJson("orphan"))
      yield* useMoved(s, (snapshots) => snapshots.drop(session))
      expect([...s.entries.keys()].filter((key) => key.startsWith(`${movedKey}:chunk:`))).toEqual([])
    }),
  )
})
