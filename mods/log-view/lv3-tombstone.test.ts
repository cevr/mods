// LV-3 T3, the removed session (mods/log-view/SPEC.md, section LV-3; plan 7.4 i and ii).
//
// A session's log goes with the session: the owner's delete, or retention's sweep of a tree quiet for 30 days. The
// product's archiveSession is what the session.deleted subscriber calls once the session is gone (it has only the
// cache to cut a tombstone from) and what the sweep calls just before its remove. The laws, over the real
// compare-and-set store and the fork-log stand-in of lv3-laws.ts:
//
// - a session holding a live unit leaves a tombstone, and the unit is in the cache after any later scan, cache wipe
//   and rebuild, its row as it was (the plan's orphan case); the same for a session the sweep removes;
// - while the unit is live the tombstone stays: no scan, wipe or rebuild removes it;
// - a later record that closes the unit wins: the tombstone never brings a closed unit back as open;
// - a tombstone is one key per session and small (at most 1 KiB) however long the session's log was, since it may
//   stay for ever.
// When a tombstone is deleted, and the summary a swept root with only closed units keeps, are open: test.todo below.
import { describe, test } from "bun:test"
import { Array as Arr, Effect, Option, type Schema } from "effect"
import { expect, it } from "effect-bun-test"
import * as Cache from "./cache.ts"
import { foldStores } from "./fold.ts"
import { archiveObserved, cachedObserved, makeForkLog, makeStore, makeWriter, REPO, scanObserved, tombstoneBytes, wipeCache } from "./lv3-laws.ts"
import { bytesOf } from "./lv2b-laws.ts"

const ORPHAN = "ses_lv3_orphan"
const KEPT = "ses_lv3_kept"
const UNIT = "unit-orphan"

/** The most bytes one session's tombstone may take (the orchestrator's ruling on q1: one per session, a fixed small size). */
const TOMBSTONE_MAX = 1024

type Rows = ReturnType<typeof foldStores>["units"][string]

/** The row of unit in rows as bytes, or that it is absent. */
const rowOf = (rows: Option.Option<Rows>, unit: string): string =>
  Option.match(Option.flatMap(rows, (each) => Arr.findFirst(each, (row) => row.id === unit)), { onNone: () => "no row for " + unit, onSome: bytesOf })

/** The cached row of unit, or that there is no cache. */
const cachedRow = Effect.fn("Lv3Tombstone.cachedRow")(function* (store: Cache.SharedStore, unit: string) {
  const cached = yield* cachedObserved(store)
  return Option.match(cached, { onNone: () => "no cache", onSome: (each) => rowOf(Option.fromUndefinedOr(each.stores.units[REPO]), unit) })
})

/** The orphan root with a live unit beside a root that stays, both scanned into the cache. filler: more turns of the orphan's. */
const open = Effect.fn("Lv3Tombstone.open")(function* (seed: number, filler: number) {
  const log = makeForkLog()
  log.open(ORPHAN)
  log.open(KEPT)
  const orphan = makeWriter(log, seed, [ORPHAN])
  const kept = makeWriter(log, seed + 1000, [KEPT])
  orphan.lane(ORPHAN, UNIT)
  orphan.move(ORPHAN, UNIT, "open", "implement", 1)
  for (const _ of Arr.makeBy(filler, (each) => each)) {
    orphan.queue(ORPHAN)
    orphan.job(ORPHAN)
  }
  kept.lane(KEPT, "unit-kept")
  kept.more(10)
  const made = makeStore()
  const scan = yield* scanObserved(made.store, log.reader)
  // The row the ledger had of the orphan's unit when its session went: what must survive.
  const before = rowOf(Option.fromUndefinedOr(foldStores(log.records()).units[REPO]), UNIT)
  return { log, kept, scan, before, ...made }
})

type Opened = Effect.Success<ReturnType<typeof open>>

/** How a session goes, and when the product is told. */
interface Removal {
  readonly name: string
  readonly remove: (run: Opened) => Effect.Effect<void>
}

/** session.deleted arrives after the delete: the log is gone when the product hears of it. */
const OWNER: Removal = {
  name: "removed by its owner",
  remove: (run) => Effect.andThen(Effect.sync(() => run.log.remove(ORPHAN)), archiveObserved(run.store, ORPHAN)),
}

/** The sweep tells the product just before the host's remove. */
const SWEEP: Removal = {
  name: "swept by retention",
  remove: (run) => Effect.andThen(archiveObserved(run.store, ORPHAN), Effect.sync(() => run.log.remove(ORPHAN))),
}

const REMOVALS: ReadonlyArray<Removal> = [OWNER, SWEEP]

const tombstones = (store: Cache.SharedStore) => store.list(Cache.TOMBSTONE_RUN)

/** The live units' rows of the sessions that stay, as bytes: a removal must not change them. */
const keptRow = (records: ReadonlyArray<Schema.Json>) => rowOf(Option.fromUndefinedOr(foldStores(records).units[REPO]), "unit-kept")

describe("LV-3 T3: a removed session's live unit is not lost", () => {
  for (const removal of REMOVALS) {
    it.live("a session holding a live unit, " + removal.name + ", leaves a tombstone: the unit is in the cache after every scan, wipe and rebuild", () =>
      Effect.gen(function* () {
        for (const seed of [1, 2, 3]) {
          const run = yield* open(seed, 3)
          expect({ seed, scan: run.scan, row: yield* cachedRow(run.store, UNIT) }).toEqual({ seed, scan: { ok: true }, row: run.before })
          yield* removal.remove(run)
          expect({ seed, tombstones: yield* tombstones(run.store) }).toEqual({ seed, tombstones: [ORPHAN] })

          // The cache right after, then through later scans, a wipe and a rebuild: the unit stays, its row as it was.
          for (const round of [0, 1, 2, 3]) {
            run.kept.more(5)
            if (round % 2 === 1) wipeCache(run.entries)
            const scan = yield* scanObserved(run.store, run.log.reader)
            expect({ seed, round, scan, row: yield* cachedRow(run.store, UNIT), tombstones: yield* tombstones(run.store) }).toEqual({ seed, round, scan: { ok: true }, row: run.before, tombstones: [ORPHAN] })
            // The sessions that stay read as their own log says.
            expect({ seed, round, kept: yield* cachedRow(run.store, "unit-kept") }).toEqual({ seed, round, kept: keptRow(run.log.records()) })
          }
        }
      }),
    )
  }

  it.live("a later record that closes the unit wins over the tombstone: the unit is never brought back as open", () =>
    Effect.gen(function* () {
      for (const removal of REMOVALS) {
        const run = yield* open(7, 3)
        yield* removal.remove(run)
        yield* scanObserved(run.store, run.log.reader)
        expect({ removal: removal.name, row: yield* cachedRow(run.store, UNIT) }).toEqual({ removal: removal.name, row: run.before })
        // Another root lands the orphan's unit: the row the ledger has after, written into that root's log.
        run.kept.move(KEPT, UNIT, "landed", "landed", 2)
        const landed = rowOf(Option.fromUndefinedOr(foldStores(run.log.records()).units[REPO]), UNIT)
        expect(landed).toContain('"status":"landed"')
        for (const wipe of [false, true, false]) {
          if (wipe) wipeCache(run.entries)
          const scan = yield* scanObserved(run.store, run.log.reader)
          expect({ removal: removal.name, wipe, scan, row: yield* cachedRow(run.store, UNIT) }).toEqual({ removal: removal.name, wipe, scan: { ok: true }, row: landed })
        }
      }
    }),
  )

  it.live("a tombstone is one key for its session and at most 1 KiB, however long the session's log was and however often it is archived", () =>
    Effect.gen(function* () {
      for (const filler of [0, 150]) {
        const run = yield* open(9, filler)
        yield* OWNER.remove(run)
        yield* archiveObserved(run.store, ORPHAN)
        yield* scanObserved(run.store, run.log.reader)
        yield* archiveObserved(run.store, ORPHAN)
        const bytes = tombstoneBytes(run.entries, ORPHAN)
        expect({ filler, tombstones: yield* tombstones(run.store), held: bytes > 0, small: bytes <= TOMBSTONE_MAX }).toEqual({ filler, tombstones: [ORPHAN], held: true, small: true })
        expect({ filler, row: yield* cachedRow(run.store, UNIT) }).toEqual({ filler, row: run.before })
      }
    }),
  )

  it.live("a removed session with no live unit loses nothing the sessions that stay hold", () =>
    Effect.gen(function* () {
      const run = yield* open(5, 2)
      // The orphan's unit lands before the session goes: nothing of it is live.
      run.kept.move(KEPT, UNIT, "landed", "landed", 2)
      yield* scanObserved(run.store, run.log.reader)
      run.log.remove(ORPHAN)
      yield* archiveObserved(run.store, ORPHAN)
      wipeCache(run.entries)
      const scan = yield* scanObserved(run.store, run.log.reader)
      expect({ scan, kept: yield* cachedRow(run.store, "unit-kept") }).toEqual({ scan: { ok: true }, kept: keptRow(run.log.records()) })
      expect(yield* cachedRow(run.store, UNIT)).toContain('"status":"landed"')
    }),
  )

  test.todo("OPEN (q1): when is a tombstone deleted? The plan (7.4 ii) lets it stay for ever; the safety half above only forbids deleting it while a unit of it is live")
  test.todo("OPEN (plan 7.4 ii): what does the summary tombstone of a swept root whose units are all closed hold, so that 'unit-closed-30d rebuilds intact' after a cache wipe, within 1 KiB?")
  test.todo("OPEN (plan 7.4 i): does a removed session's tombstone also keep its open questions and open commitments (the plan's 'folded delta'), or its live units only (the brief's T3)?")
  test.todo("OPEN: a record written after the last scan and before its session is removed is in no cache when session.deleted arrives: is it lost (the tombstone is cut from the cache), or must a removal be preceded by a scan?")
})
