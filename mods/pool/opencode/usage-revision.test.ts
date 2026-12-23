// A Worth read over stores nothing wrote since its last touches a bounded
// count of keys, whatever the usage store holds: the usage revision reads its
// token and one page of keys, never every key. And what Worth answers is the
// full scan's answer (a Worth built afresh over the same stores): at once after
// any run of writes and retention trims made through a store, and after a key
// set or removed straight in the storage (no token moved) within one read per
// page of keys, answering until then only what the storage held before that
// write: late, never invented.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { it } from "effect-bun-test"
import type { Storage } from "./ledger.ts"
import { PAGE } from "./ledger.ts"
import { AccountId, type UsageRecord, UsageRecord as UsageRecordSchema, USAGE_RETAIN_MS } from "../provider/domain.ts"
import { PRICED, seeded, WORTH_PROVIDER, WORTH_WINDOW, worldOf } from "../provider/laws.ts"
import * as MemorySpends from "../provider/memory/spend-store.ts"
import { SpendStore, UsageStore, Worth } from "../provider/service.ts"
import { NO_PROBE } from "../provider/worth.ts"
import * as WorthLayer from "../provider/worth-layer.ts"
import * as UsageStoreLive from "./usage-store.ts"

const HOUR = 3_600_000
const ACCOUNT = AccountId.make("law-account-a")
const BULK = AccountId.make("law-account-bulk")
const WORLD = worldOf({ seed: 7, periods: 2, truth: PRICED, whole: true, account: ACCOUNT })
const NOW = WORLD.now

const part = (text: string | number) => encodeURIComponent(String(text))
const encodeRecord = Schema.encodeSync(Schema.toCodecJson(UsageRecordSchema))
const keyOf = (record: UsageRecord) =>
  `usage/${part(record.provider)}/${part(record.account)}/${part(record.window)}/${part(record.at)}/${part(record.reading.used)}/${part(Option.getOrElse(Option.fromUndefinedOr(record.reading.resetsAt), () => "-"))}`
const PREFIX = `usage/${part(WORTH_PROVIDER.id)}/`

/** A storage in memory, paged at most `page` entries a scan, counting the entries its scans return. */
const countingStorage = (page: number) => {
  const entries = new Map<string, Schema.Json>()
  const state = { sorted: Option.none<ReadonlyArray<string>>(), touched: 0 }
  const sorted = () =>
    Option.getOrElse(state.sorted, () => {
      const made = [...entries.keys()].sort()
      state.sorted = Option.some(made)
      return made
    })
  const firstPast = (keys: ReadonlyArray<string>, key: string, inclusive: boolean) => {
    let low = 0
    let high = keys.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (keys[middle] < key || (!inclusive && keys[middle] === key)) low = middle + 1
      else high = middle
    }
    return low
  }
  const storage: Storage = {
    scan: ({ prefix, after, limit = PAGE }) =>
      Effect.sync(() => {
        const keys = sorted()
        const from = Option.match(Option.filter(Option.fromUndefinedOr(after), (key) => key >= prefix), { onNone: () => firstPast(keys, prefix, true), onSome: (key) => firstPast(keys, key, false) })
        const found: Array<string> = []
        let index = from
        while (index < keys.length && keys[index].startsWith(prefix) && found.length < Math.min(limit, page)) found.push(keys[index++])
        const more = index < keys.length && keys[index].startsWith(prefix)
        state.touched += found.length
        const result = { entries: found.map((key) => ({ key, value: entries.get(key) })) }
        return Option.match(Option.filter(Option.fromUndefinedOr(found.at(-1)), () => more), { onNone: () => result, onSome: (next) => ({ ...result, next }) })
      }),
    set: (key, value) => Effect.sync(() => void (entries.set(key, value), (state.sorted = Option.none()))),
    remove: (key) => Effect.sync(() => void (entries.delete(key), (state.sorted = Option.none()))),
  }
  return { storage, entries, state, usageKeys: () => sorted().filter((key) => key.startsWith(PREFIX)) }
}

/** Worth over the host's usage store in `storage` and the spends in `spends`. */
const worthOver = (storage: Storage, spends: MemorySpends.Memory) =>
  Layer.provideMerge(WorthLayer.layer([WORTH_PROVIDER], () => Effect.succeed([]), NO_PROBE), Layer.merge(UsageStoreLive.layer(storage), MemorySpends.layer(spends)))

const standingsOf = (worth: Worth["Service"]) => worth.standings(WORTH_PROVIDER.id, [ACCOUNT], [WORTH_WINDOW], NOW)

/** The full scan's answer: what a Worth built now answers over the same stores. */
const fullScan = (storage: Storage, spends: MemorySpends.Memory) =>
  Effect.scoped(Effect.flatMap(Layer.build(worthOver(storage, spends)), (context) => standingsOf(Context.get(context, Worth))))

/** `count` records of another account, one every 20 seconds back from the world's last reading, all within the retention. */
const bulk = (count: number): ReadonlyArray<UsageRecord> =>
  Array.from({ length: count }, (_, index) => ({ provider: WORTH_PROVIDER.id, account: BULK, window: WORTH_WINDOW, reading: { used: (index % 97) / 100 }, at: NOW - HOUR - index * 20_000 }))

describe("a worth read over unchanged stores touches a bounded count of keys", () => {
  it.effect("the same count at 1k, 10k and 100k usage keys, at most a token and a page", () =>
    Effect.gen(function* () {
      const counts: Array<ReadonlyArray<number>> = []
      for (const size of [1_000, 10_000, 100_000]) {
        const made = countingStorage(PAGE)
        for (const record of bulk(size)) made.entries.set(keyOf(record), encodeRecord(record))
        const counted = yield* Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(worthOver(made.storage, MemorySpends.empty()))
            yield* UsageStore.use((usage) => usage.record(WORLD.readings)).pipe(Effect.provideContext(context))
            yield* SpendStore.use((kept) => kept.record(WORLD.spends)).pipe(Effect.provideContext(context))
            const worth = Context.get(context, Worth)
            const first = yield* standingsOf(worth)
            const each: Array<number> = []
            for (let read = 0; read < 2; read++) {
              made.state.touched = 0
              expect(yield* standingsOf(worth)).toEqual(first)
              each.push(made.state.touched)
            }
            return each
          }),
        )
        for (const touched of counted) expect(touched).toBeLessThanOrEqual(PAGE + 1)
        counts.push(counted)
      }
      expect(counts[1]).toEqual(counts[0])
      expect(counts[2]).toEqual(counts[0])
    }), 120_000)
})

// A login's usage is read about once a minute on every directory's copy, and each reading is written: what a status or
// a placement reads after a write, and what a directory opened later reads at all, must not grow with the history.
describe("a worth read after a write touches a bounded count of keys, on every copy in the process", () => {
  const measured = (size: number) =>
    Effect.scoped(Effect.gen(function* () {
      const made = countingStorage(PAGE)
      for (const record of bulk(size)) made.entries.set(keyOf(record), encodeRecord(record))
      const touches = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.gen(function* () {
        made.state.touched = 0
        yield* work
        return made.state.touched
      })
      const spends = MemorySpends.empty()
      const copy = () => Layer.build(Layer.provideMerge(WorthLayer.layer([WORTH_PROVIDER], () => Effect.succeed([]), NO_PROBE), Layer.merge(UsageStoreLive.layer(made.storage, { shared: true }), MemorySpends.layer(spends))))
      const reading = (minute: number): UsageRecord => ({ provider: WORTH_PROVIDER.id, account: BULK, window: WORTH_WINDOW, reading: { used: (minute % 50) / 100 }, at: NOW + minute * 60_000 })
      yield* TestClock.setTime(NOW)
      const first = yield* copy()
      const usage = Context.get(first, UsageStore)
      yield* usage.record(WORLD.readings)
      yield* SpendStore.use((kept) => kept.record(WORLD.spends)).pipe(Effect.provideContext(first))
      yield* standingsOf(Context.get(first, Worth))
      const minutes: Array<number> = []
      for (let minute = 1; minute <= 10; minute++) {
        yield* TestClock.setTime(NOW + minute * 60_000)
        yield* usage.record([reading(minute)])
        minutes.push(yield* touches(standingsOf(Context.get(first, Worth))))
      }
      const second = yield* copy()
      const opened = yield* touches(standingsOf(Context.get(second, Worth)))
      const written = yield* touches(Context.get(second, UsageStore).record([reading(11)]))
      // What both answer is what a copy that lists every key answers.
      const answers = yield* Effect.all([standingsOf(Context.get(first, Worth)), standingsOf(Context.get(second, Worth))])
      const whole = yield* fullScan(made.storage, spends)
      expect(answers).toEqual([whole, whole])
      return { most: Math.max(...minutes), opened, written }
    }))
  it.effect("at 1k and 100k samples alike", () =>
    Effect.gen(function* () {
      const few = yield* measured(1_000)
      const many = yield* measured(100_000)
      expect(many).toEqual(few)
      expect(many.most).toBeLessThanOrEqual(PAGE + 40)
      expect(many.opened).toBeLessThanOrEqual(PAGE + 8)
      expect(many.written).toBeLessThanOrEqual(120)
    }), 120_000)
})

describe("what Worth answers is the full scan's answer", () => {
  for (const seed of [1, 2, 3, 4]) {
    it.effect(`writes and trims through a store, keys set and removed straight (seed ${seed})`, () =>
      Effect.gen(function* () {
        const next = seeded(seed)
        const pick = <A>(items: ReadonlyArray<A>) => items[Math.floor(next() * items.length)]
        const page = 3
        const made = countingStorage(page)
        const spends = MemorySpends.empty()
        yield* Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(worthOver(made.storage, spends))
            const worth = Context.get(context, Worth)
            const usage = Context.get(context, UsageStore)
            yield* usage.record(WORLD.readings.slice(0, 6))
            yield* SpendStore.use((kept) => kept.record(WORLD.spends)).pipe(Effect.provideContext(context))
            const someRecord = (): UsageRecord => {
              // Now and then one older than the retention: a read leaves it out, and the window's next sweep removes it.
              const old = next() < 0.2
              const at = Option.match(Option.liftPredicate(old, Boolean), {
                onSome: () => NOW - USAGE_RETAIN_MS - Math.round(next() * 10) * HOUR,
                onNone: () => WORLD.readings[0].at + Math.floor(next() * ((NOW - WORLD.readings[0].at) / (HOUR / 2))) * (HOUR / 2),
              })
              return { provider: WORTH_PROVIDER.id, account: ACCOUNT, window: WORTH_WINDOW, reading: { used: Math.round(next() * 100) / 100, resetsAt: at + 6 * HOUR }, at }
            }
            expect(yield* standingsOf(worth)).toEqual(yield* fullScan(made.storage, spends))
            for (let step = 0; step < 24; step++) {
              const roll = next()
              if (roll < 0.4) {
                // Through a store: a reading of the world, or another.
                yield* usage.record([Option.getOrElse(Option.liftPredicate(pick(WORLD.readings), () => next() < 0.5), someRecord)])
                expect(yield* standingsOf(worth)).toEqual(yield* fullScan(made.storage, spends))
                continue
              }
              const before = yield* fullScan(made.storage, spends)
              const keys = made.usageKeys()
              if (roll < 0.7 || keys.length === 0) {
                const record = someRecord()
                yield* made.storage.set(keyOf(record), encodeRecord(record))
              } else yield* made.storage.remove(pick(keys))
              const after = yield* fullScan(made.storage, spends)
              const bound = Math.max(1, Math.ceil(made.usageKeys().length / page))
              let answer = yield* standingsOf(worth)
              for (let read = 1; read < bound && !Bun.deepEquals(answer, after); read++) {
                expect([before, after]).toContainEqual(answer)
                answer = yield* standingsOf(worth)
              }
              expect(answer).toEqual(after)
            }
          }),
        )
      }), 120_000)
  }
})
