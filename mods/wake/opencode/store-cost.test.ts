// What a list of the wake store costs on a storage like the fork's (each value kept as JSON text, decoded on each read):
// after the first read, a list reads the rows changed since, never the whole store, at 300 handles and at 3000, and a
// second copy (another location's instance, another process) sees a change by reading that change alone.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { it } from "effect-bun-test"
import { Handle, handleIn, Phase, stateOf, view } from "../handle.ts"
import { WakeStore } from "../service.ts"
import * as Store from "./store.ts"

const toText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const fromText = Schema.decodeSync(Schema.fromJsonString(Schema.Json))
const revOf = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Int }))

/** A storage over JSON text that counts the rows it decodes and their bytes, with the fork's `setIf`. */
const fork = () => {
  const rows = new Map<string, string>()
  const read = { rows: 0, bytes: 0 }
  const parse = (text: string) => {
    read.rows += 1
    read.bytes += text.length
    return fromText(text)
  }
  const stored = (key: string) => Option.fromUndefinedOr(rows.get(key))
  const storage: Store.Storage = {
    get: (key) => Effect.sync(() => Option.getOrUndefined(Option.map(stored(key), parse))),
    set: (key, value) => Effect.sync(() => void rows.set(key, toText(value))),
    setIf: (key, value, rev) =>
      Effect.sync(() => {
        const before = stored(key)
        const storedRev = Option.getOrElse(Option.map(Option.flatMap(Option.map(before, fromText), revOf), (each) => each.rev), () => 0)
        const matches = Option.match(Option.fromUndefinedOr(rev), { onNone: () => Option.isNone(before), onSome: (want) => Option.isSome(before) && storedRev === want })
        if (matches) rows.set(key, toText(value))
        return matches
      }),
    remove: (key) => Effect.sync(() => void rows.delete(key)),
    scan: ({ prefix, after, limit }) =>
      Effect.sync(() => {
        const keys = [...rows.keys()].filter((key) => key.startsWith(prefix) && Option.match(Option.fromUndefinedOr(after), { onNone: () => true, onSome: (last) => key > last })).sort()
        const page = keys.slice(0, Option.getOrElse(Option.fromUndefinedOr(limit), () => 100))
        const entries = page.map((key) => ({ key, value: parse(rows.get(key) ?? "null") }))
        if (keys.length > page.length) return { entries, next: page[page.length - 1] }
        return { entries }
      }),
  }
  return { rows, read, storage }
}

const handle = (i: number): typeof Handle.Type => ({
  version: 1,
  id: `call_${String(i).padStart(6, "0")}`,
  session: `ses_${i % 200}`,
  kind: "call",
  owner: "server/location/1",
  tool: "tools.shell",
  note: "bun test --some --long --arguments",
  startedAt: 1,
  phase: Phase.cases.Delivered.make({ disposition: "succeeded", at: 2, delivery: `d${i}`, mode: "wake" }),
})
const encodeHandle = Schema.encodeSync(Schema.toCodecJson(Handle))
const keep = (rows: Map<string, string>, each: typeof Handle.Type) => rows.set(`${Store.HANDLE}${each.id}`, toText(encodeHandle(each)))

const storeOn = (storage: Store.Storage) => Effect.map(Layer.build(Store.layer(storage)), (context) => Context.get(context, WakeStore))
const lists = (store: WakeStore["Service"]) => Effect.all([store.handles, store.entries, store.notices, store.batches])

/** Rows decoded by one session event's reads (the handles, the entries, the notices and the batches) after one handle changed. */
const perEvent = (size: number) =>
  Effect.gen(function* () {
    const host = fork()
    for (let i = 0; i < size; i++) keep(host.rows, handle(i))
    const one = yield* storeOn(host.storage)
    const other = yield* storeOn(host.storage)
    yield* lists(one)
    yield* lists(other)
    const firstRead = host.read.rows
    yield* one.writeHandle({ ...handle(7), note: "changed" })
    host.read.rows = 0
    host.read.bytes = 0
    const [mine] = yield* lists(one)
    const [theirs] = yield* lists(other)
    const afterChange = { rows: host.read.rows, bytes: host.read.bytes }
    host.read.rows = 0
    yield* lists(one)
    yield* lists(other)
    return { firstRead, afterChange, unchanged: host.read.rows, mine, theirs }
  })

describe("the wake store's lists are bounded", () => {
  it.effect("after the first read, a list reads the stamp and the changed rows alone, the same at 300 handles and at 3000", () =>
    Effect.gen(function* () {
      const small = yield* perEvent(300)
      const large = yield* perEvent(3000)
      // The first read is whole: every handle once.
      expect(large.firstRead).toBeGreaterThanOrEqual(3000)
      // A change: each list reads the stamp (one row), and the copy that did not write reads the changed row once;
      // nothing grows with the store.
      expect(large.afterChange.rows).toBe(small.afterChange.rows)
      expect(large.afterChange.rows).toBeLessThanOrEqual(2 * 4 + 1)
      expect(large.afterChange.bytes).toBeLessThan(20_000)
      // Nothing changed: one row (the stamp) for each list of each copy.
      expect(large.unchanged).toBe(2 * 4)
      // Both copies see the change.
      expect(large.mine.find((each) => each.id === handle(7).id)?.note).toBe("changed")
      expect(large.theirs.find((each) => each.id === handle(7).id)?.note).toBe("changed")
      expect(large.theirs).toHaveLength(3000)
    }).pipe(Effect.scoped))

  it.effect("the registry's state is made once, and a change moves it on by the changed row alone: the handles unchanged are the same ones", () =>
    Effect.gen(function* () {
      const host = fork()
      for (let i = 0; i < 3000; i++) keep(host.rows, handle(i))
      const one = yield* storeOn(host.storage)
      const other = yield* storeOn(host.storage)
      const before = yield* other.held
      expect(yield* other.held).toBe(before)
      yield* one.writeHandle({ ...handle(7), note: "changed" })
      yield* one.removeHandle(handle(8).id)
      host.read.rows = 0
      const after = yield* other.held
      // The stamp and the two keys it names.
      expect(host.read.rows).toBeLessThanOrEqual(3)
      expect(Option.map(handleIn(after, handle(7).id), (each) => each.note)).toEqual(Option.some("changed"))
      expect(handleIn(after, handle(8).id)).toEqual(Option.none())
      expect(Option.getOrThrow(handleIn(after, handle(9).id))).toBe(Option.getOrThrow(handleIn(before, handle(9).id)))
      expect(view(after)).toEqual(view(stateOf(yield* other.handles)))
    }).pipe(Effect.scoped))

  it.effect("a write decodes the stored stamp once, however many changes it names", () =>
    Effect.gen(function* () {
      const host = fork()
      const seen = { keys: 0 }
      /** The stamp as stored, each `key` its changes name counted as it is read. */
      const watched = (stamp: Store.Stamp) => ({
        rev: stamp.rev,
        recent: stamp.recent.map(({ n, key }) => ({
          n,
          get key() {
            seen.keys += 1
            return key
          },
        })),
      })
      const full = Array.from({ length: Store.RECENT }).reduce<Store.Stamp>((stamp) => Store.stamped(Option.some(stamp), `${Store.HANDLE}${handle(1).id}`), { rev: 0, recent: [] })
      Store.stamped(Option.some(watched(full)), Store.HANDLE)
      const once = seen.keys
      expect(once).toBeGreaterThanOrEqual(Store.RECENT)
      seen.keys = 0
      host.rows.set(Store.STAMP, toText(full))
      const one = yield* storeOn({ ...host.storage, get: (key) => Effect.map(host.storage.get(key), (value) => Option.getOrElse(Option.map(Option.liftPredicate(key, (asked) => asked === Store.STAMP), () => watched(full)), () => value)) })
      yield* one.writeHandle(handle(1))
      expect(seen.keys).toBe(once)
      expect(fromText(host.rows.get(Store.STAMP) ?? "null")).toMatchObject({ rev: full.rev + 1 })
    }).pipe(Effect.scoped))

  it.effect("a copy that fell behind more than the stamp names reads whole again, and sees every change", () =>
    Effect.gen(function* () {
      const host = fork()
      const one = yield* storeOn(host.storage)
      const other = yield* storeOn(host.storage)
      yield* other.handles
      for (let i = 0; i < Store.RECENT + 5; i++) yield* one.writeHandle(handle(i))
      yield* one.removeHandle(handle(3).id)
      const seen = yield* other.handles
      expect(seen).toHaveLength(Store.RECENT + 4)
      expect(seen.some((each) => each.id === handle(3).id)).toBe(false)
    }).pipe(Effect.scoped))

  it.effect("a write by a writer that moves no stamp is seen at the next whole read, RECONCILE_MS on", () =>
    Effect.gen(function* () {
      const host = fork()
      const one = yield* storeOn(host.storage)
      yield* one.handles
      keep(host.rows, handle(1))
      expect(yield* one.handles).toHaveLength(0)
      yield* TestClock.adjust(Store.RECONCILE_MS)
      expect((yield* one.handles).map((each) => each.id)).toEqual([handle(1).id])
    }).pipe(Effect.scoped))
})
