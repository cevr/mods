// Worth over the host's live stores sees a write whoever made it: a spend
// written into the SQLite file by a writer that moves no revision of ours (an
// older plugin, a hand's INSERT or DELETE), and a reading set or removed in
// the plugin's storage straight, are seen at the next call of a Worth that
// kept its earlier answer. Over unchanged stores a call still reads no spend
// and fits nothing.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { it } from "effect-bun-test"
import * as MemoryLedger from "../memory/ledger.ts"
import { AccountId, type UsageRecord, UsageRecord as UsageRecordSchema } from "../provider/domain.ts"
import { PRICED, WORTH_PROVIDER, WORTH_WINDOW, worldOf } from "../provider/laws.ts"
import { SpendStore, UsageStore, Worth } from "../provider/service.ts"
import { NO_PROBE } from "../provider/worth.ts"
import * as WorthLayer from "../provider/worth-layer.ts"
import type { Storage } from "./ledger.ts"
import * as SpendStoreLive from "./spend-store.ts"
import * as UsageStoreLive from "./usage-store.ts"

const HOUR = 3_600_000
const ACCOUNT = AccountId.make("law-account-a")
const WORLD = worldOf({ seed: 5, periods: 2, truth: PRICED, whole: true, account: ACCOUNT })
const LAST = Option.getOrThrow(Option.fromUndefinedOr(WORLD.readings.at(-1)))
const NOW = LAST.at + HOUR / 2

interface Counts {
  rows: number
  refits: number
}

/** Worth over the live stores at `path` and `storage`, counting the spend rows it reads and the fits it makes. */
const worthOver = (path: string, storage: Storage, counts: Counts) => {
  const spends = SpendStoreLive.layer(path).pipe(Layer.provide(BunServices.layer))
  const counted = Layer.effect(
    SpendStore,
    SpendStore.use((inner) =>
      Effect.succeed(SpendStore.of({ ...inner, since: (provider, since) => Effect.tap(inner.since(provider, since), (rows) => Effect.sync(() => void (counts.rows += rows.length))) })),
    ),
  ).pipe(Layer.provide(spends))
  return Layer.provideMerge(
    WorthLayer.layer([WORTH_PROVIDER], () => Effect.succeed([]), { ...NO_PROBE, refit: () => void (counts.refits += 1) }),
    Layer.merge(UsageStoreLive.layer(storage), counted),
  )
}

const standingsOf = (worth: Worth["Service"]) => worth.standings(WORTH_PROVIDER.id, [ACCOUNT], [WORTH_WINDOW], NOW)

/** What a Worth built now answers over the same stores. */
const freshAnswer = (path: string, storage: Storage) =>
  Effect.scoped(Effect.flatMap(Layer.build(worthOver(path, storage, { rows: 0, refits: 0 })), (context) => standingsOf(Context.get(context, Worth))))

/** A spend row as an older writer puts it: straight into the file, moving nothing else. */
const insertRaw = (path: string) => {
  const db = new Database(path)
  db.run(
    "INSERT INTO spends (id, provider, account, family, at, input, cache_write, cache_read, output, total) VALUES (?, ?, ?, 'big', ?, 3000000, 0, 40000000, 500000, 43500000)",
    ["old-writer-1", WORTH_PROVIDER.id, ACCOUNT, LAST.at + HOUR / 4],
  )
  db.close()
}
const deleteRaw = (path: string) => {
  const db = new Database(path)
  db.run("DELETE FROM spends WHERE id = 'old-writer-1'")
  db.close()
}

const part = (text: string | number) => encodeURIComponent(String(text))
const encodeRecord = Schema.encodeSync(Schema.toCodecJson(UsageRecordSchema))
/** A reading as another copy keys it in the plugin's storage, set there straight. */
const LATER: UsageRecord = { ...LAST, at: LAST.at + HOUR / 3, reading: { ...LAST.reading, used: LAST.reading.used + 0.04 } }
const laterKey = `usage/${part(LATER.provider)}/${part(LATER.account)}/${part(LATER.window)}/${part(LATER.at)}/${part(LATER.reading.used)}/${part(Option.getOrElse(Option.fromUndefinedOr(LATER.reading.resetsAt), () => "-"))}`

describe("a running Worth sees every writer's write at its next call", () => {
  it.effect("a spend inserted and deleted by hand in the file, and a reading set and removed straight in the storage", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped({ prefix: "pool-worth-writers-" }), SpendStoreLive.FILE)
        const entries = new Map<string, Schema.Json>()
        const storage = MemoryLedger.storage(entries)
        const counts: Counts = { rows: 0, refits: 0 }
        const context = yield* Layer.build(worthOver(path, storage, counts))
        const worth = Context.get(context, Worth)
        yield* UsageStore.use((usage) => usage.record(WORLD.readings)).pipe(Effect.provideContext(context))
        yield* SpendStore.use((kept) => kept.record(WORLD.spends)).pipe(Effect.provideContext(context))
        const first = yield* standingsOf(worth)
        Object.assign(counts, { rows: 0, refits: 0 })
        expect(yield* standingsOf(worth)).toEqual(first)
        expect(counts).toEqual({ rows: 0, refits: 0 })

        insertRaw(path)
        const inserted = yield* standingsOf(worth)
        expect(inserted).not.toEqual(first)
        expect(inserted).toEqual(yield* freshAnswer(path, storage))

        deleteRaw(path)
        expect(yield* standingsOf(worth)).toEqual(first)

        yield* storage.set(laterKey, encodeRecord(LATER))
        const read = yield* standingsOf(worth)
        expect(read).not.toEqual(first)
        expect(read).toEqual(yield* freshAnswer(path, storage))

        yield* storage.remove(laterKey)
        expect(yield* standingsOf(worth)).toEqual(first)
        Object.assign(counts, { rows: 0, refits: 0 })
        expect(yield* standingsOf(worth)).toEqual(first)
        expect(counts).toEqual({ rows: 0, refits: 0 })
      }).pipe(Effect.provide(BunServices.layer)),
    ))
})
