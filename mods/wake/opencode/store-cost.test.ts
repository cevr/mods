// What a list of the wake store costs on a storage like the fork's (each value kept as JSON text, decoded on each read):
// after the first read, a list reads the rows changed since, never the whole store, at 300 handles and at 3000, and a
// second copy (another location's instance, another process) sees a change by reading that change alone.
import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { it } from "effect-bun-test"
import { WakeStore } from "../service.ts"
import * as Store from "./store.ts"

/** A storage over JSON text that counts the rows it decodes and their bytes, with the fork's `setIf`. */
const fork = () => {
  const rows = new Map<string, string>()
  const read = { rows: 0, bytes: 0 }
  const parse = (text: string) => {
    read.rows += 1
    read.bytes += text.length
    return JSON.parse(text) as unknown
  }
  const storage: Store.Storage = {
    get: (key) => Effect.sync(() => Option.match(Option.fromUndefinedOr(rows.get(key)), { onNone: () => undefined, onSome: parse })),
    set: (key, value) => Effect.sync(() => void rows.set(key, JSON.stringify(value))),
    setIf: (key, value, rev) =>
      Effect.sync(() => {
        const stored = rows.get(key)
        const storedRev = stored === undefined ? 0 : ((JSON.parse(stored) as { rev?: number }).rev ?? 0)
        if (rev === undefined ? stored !== undefined : stored === undefined || storedRev !== rev) return false
        rows.set(key, JSON.stringify(value))
        return true
      }),
    remove: (key) => Effect.sync(() => void rows.delete(key)),
    scan: ({ prefix, after, limit }) =>
      Effect.sync(() => {
        const keys = [...rows.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
        const page = keys.slice(0, limit ?? 100)
        return { entries: page.map((key) => ({ key, value: parse(rows.get(key)!) })), ...(keys.length > page.length ? { next: page.at(-1)! } : {}) }
      }),
  }
  return { rows, read, storage }
}

const handle = (i: number) => {
  const id = `call_${String(i).padStart(6, "0")}`
  return {
    version: 1 as const,
    id,
    session: `ses_${i % 200}`,
    kind: "call" as const,
    owner: "server/location/1",
    tool: "tools.shell",
    note: "bun test --some --long --arguments",
    startedAt: 1,
    phase: { _tag: "Delivered" as const, disposition: "succeeded" as const, at: 2, delivery: `d${i}`, mode: "wake" as const },
  }
}

const storeOn = (storage: Store.Storage) => Effect.runSync(Effect.scoped(Effect.map(Layer.build(Store.layer(storage)), (context) => Context.get(context, WakeStore))))

/** Rows decoded by one session event's reads (the handles, the entries, the notices and the batches) after one handle changed. */
const perEvent = (size: number) => {
  const host = fork()
  for (let i = 0; i < size; i++) host.rows.set(`${Store.HANDLE}${handle(i).id}`, JSON.stringify(handle(i)))
  const one = storeOn(host.storage)
  const other = storeOn(host.storage)
  const lists = (store: WakeStore["Service"]) => Effect.runSync(Effect.all([store.handles, store.entries, store.notices, store.batches]))
  lists(one)
  lists(other)
  const firstRead = host.read.rows
  Effect.runSync(one.writeHandle({ ...handle(7), note: "changed" }))
  host.read.rows = 0
  host.read.bytes = 0
  const [mine] = lists(one)
  const [theirs] = lists(other)
  const idle = { rows: host.read.rows, bytes: host.read.bytes }
  host.read.rows = 0
  lists(one)
  lists(other)
  return { firstRead, afterChange: idle, unchanged: host.read.rows, mine, theirs }
}

describe("the wake store's lists are bounded", () => {
  test("after the first read, a list reads the stamp and the changed rows alone, the same at 300 handles and at 3000", () => {
    const small = perEvent(300)
    const large = perEvent(3000)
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
  })

  test("a copy that fell behind more than the stamp names reads whole again, and sees every change", () => {
    const host = fork()
    const one = storeOn(host.storage)
    const other = storeOn(host.storage)
    Effect.runSync(other.handles)
    for (let i = 0; i < Store.RECENT + 5; i++) Effect.runSync(one.writeHandle(handle(i)))
    Effect.runSync(one.removeHandle(handle(3).id))
    const seen = Effect.runSync(other.handles)
    expect(seen).toHaveLength(Store.RECENT + 4)
    expect(seen.some((each) => each.id === handle(3).id)).toBe(false)
  })

  it.effect("a write by a writer that moves no stamp is seen at the next whole read, RECONCILE_MS on", () =>
    Effect.gen(function* () {
      const host = fork()
      const one = yield* Effect.map(Layer.build(Store.layer(host.storage)), (context) => Context.get(context, WakeStore))
      yield* one.handles
      host.rows.set(`${Store.HANDLE}${handle(1).id}`, JSON.stringify(handle(1)))
      expect(yield* one.handles).toHaveLength(0)
      yield* TestClock.adjust(Store.RECONCILE_MS)
      expect((yield* one.handles).map((each) => each.id)).toEqual([handle(1).id])
    }).pipe(Effect.scoped))
})
