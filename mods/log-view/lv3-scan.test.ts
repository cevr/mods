// LV-3, the scanner on the fork's log (mods/log-view/SPEC.md, section LV-3; laws T1, T2, T5, T6, T7).
//
// The product's scanLog runs here over the real compare-and-set store (mods/kernel/opencode/shared.ts on a key-value
// storage in memory) and a stand-in for the fork's session log that answers as the installed read path does
// (lv3-laws.ts makeForkLog: pages after a cursor, a call's and a message's metadata on a full read). The oracle of
// every law is foldStores over the records the log holds.
//
// - T1 rebuild: after generated activity with compactions, the cache keys are wiped; the rebuilt cache is the same
//   bytes (hash) as before the wipe, and its stores are foldStores over the whole log.
// - T2 incremental: a scan from the stored cursors after N more records equals a full scan of the same log; and a scan
//   cut at any of its writes, before or after the store takes it, then run again, neither loses nor doubles a record.
// - T5 two scanners: two scans of one cache, their store and log calls interleaved in generated orders, lose no update:
//   the cache they leave is the fold of the log.
// - T6 a fork without the read patch (no metadata on any call or message): the scan answers "cannot rebuild" and
//   leaves the cache as it was; it never writes an empty one.
// - T7 cost: a scan of a 50,000-turn log from cursors at its end reads the new turns and no more, by count.
import { describe } from "bun:test"
import { Array as Arr, Boolean as Bool, Effect, Option, type Schema } from "effect"
import { expect, it } from "effect-bun-test"
import * as Cache from "./cache.ts"
import { foldStores } from "./fold.ts"
import { cacheBytes, crashing, expected, gated, gatedReader, generated, hashOf, interleaved, makeForkLog, makeStore, makeWriter, observed, PAGE_MAX, REPO, scanObserved, wipeCache } from "./lv3-laws.ts"

const SEEDS = Arr.makeBy(8, (seed) => seed + 1)
const SESSIONS = ["ses_lv3_a", "ses_lv3_b", "ses_lv3_c"]

/** The hash of the cache's bytes, or that there is none: what "byte-identical" compares. */
const cacheHash = (entries: ReadonlyMap<string, Schema.Json>): string =>
  Option.match(Option.liftPredicate(cacheBytes(entries), (bytes) => bytes !== "[]"), { onNone: () => "no cache", onSome: hashOf })

describe("LV-3 T1: rebuild", () => {
  it.live("after generated activity with compactions the cache is foldStores over the whole log, and wiped and rebuilt it is the same bytes", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        const { log } = generated(seed, SESSIONS, 60)
        const { entries, store } = makeStore()
        // The history is not empty: units, queues and jobs fold from it.
        const folded = foldStores(log.records())
        expect({ seed, units: Option.getOrElse(Option.map(Option.fromUndefinedOr(folded.units[REPO]), (rows) => rows.length), () => 0) >= 3, queues: Object.keys(folded.queues).length }).toEqual({ seed, units: true, queues: 3 })

        const first = yield* scanObserved(store, log.reader)
        expect({ seed, scan: first }).toEqual({ seed, scan: { ok: true } })
        expect({ seed, ...(yield* observed(store)) }).toEqual({ seed, ...expected(log) })
        const before = cacheHash(entries)

        expect({ seed, wiped: wipeCache(entries) > 0 }).toEqual({ seed, wiped: true })
        const again = yield* scanObserved(store, log.reader)
        expect({ seed, scan: again }).toEqual({ seed, scan: { ok: true } })
        expect({ seed, ...(yield* observed(store)) }).toEqual({ seed, ...expected(log) })
        expect({ seed, hash: cacheHash(entries) }).toEqual({ seed, hash: before })
      }
    }),
  )
})

describe("LV-3 T2: incremental", () => {
  it.live("a scan from the stored cursors after N more records leaves the cache a full scan of the same log leaves", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        const { log, writer } = generated(seed, SESSIONS, 30)
        const { entries, store } = makeStore()
        yield* scanObserved(store, log.reader)
        for (const more of [1, 7, 0, 25]) {
          writer.more(more)
          const scan = yield* scanObserved(store, log.reader)
          expect({ seed, more, scan }).toEqual({ seed, more, scan: { ok: true } })
          expect({ seed, more, ...(yield* observed(store)) }).toEqual({ seed, more, ...expected(log) })
          // The full scan: the same log into a store that never held a cache.
          const fresh = makeStore()
          yield* scanObserved(fresh.store, log.reader)
          expect({ seed, more, hash: cacheHash(entries) }).toEqual({ seed, more, hash: cacheHash(fresh.entries) })
        }
      }
    }),
  )

  it.live("a scan cut at any of its writes, before or after the store takes it, then run again, neither loses nor doubles a record", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS.slice(0, 4)) {
        // How many writes an uncut scan of the increment makes: every one of them is a place to cut.
        const counted = generated(seed, SESSIONS, 30)
        const whole = makeStore()
        yield* scanObserved(whole.store, counted.log.reader)
        counted.writer.more(20)
        const uncut = crashing(whole.store, Option.none())
        yield* scanObserved(uncut.store, counted.log.reader)
        expect({ seed, writes: uncut.count.writes >= 1 }).toEqual({ seed, writes: true })

        for (const at of Arr.makeBy(uncut.count.writes, (each) => each + 1)) {
          for (const when of ["before", "after"] as const) {
            const { log, writer } = generated(seed, SESSIONS, 30)
            const { store } = makeStore()
            yield* scanObserved(store, log.reader)
            writer.more(20)
            const cut = crashing(store, Option.some({ at, when }))
            yield* Effect.exit(scanObserved(cut.store, log.reader))
            // The server comes back: the next scan starts from whatever the cut one left.
            const scan = yield* scanObserved(store, log.reader)
            expect({ seed, at, when, scan }).toEqual({ seed, at, when, scan: { ok: true } })
            expect({ seed, at, when, ...(yield* observed(store)) }).toEqual({ seed, at, when, ...expected(log) })
          }
        }
      }
    }),
  )
})

describe("LV-3 T5: two scanners", () => {
  it.live("two scans of one cache, interleaved call by call in generated orders, lose no update: the cache is the fold of the log", () =>
    Effect.gen(function* () {
      for (const seed of Arr.makeBy(40, (each) => each + 1)) {
        const { log, writer } = generated(seed, SESSIONS, 20)
        const { store } = makeStore()
        // The cache holds a first scan; then the log grows, so both scanners have work and the later one has more.
        yield* scanObserved(store, log.reader)
        writer.more(10)
        const early = (gate: Effect.Effect<void>) => scanObserved(gated(store, gate), gatedReader(log.reader, gate))
        // The second scanner starts after more is written, at a point the schedule picks: it reads a log the first did not.
        const late = (gate: Effect.Effect<void>) =>
          Effect.gen(function* () {
            yield* gate
            writer.more(10)
            return yield* scanObserved(gated(store, gate), gatedReader(log.reader, gate))
          })
        const scans = yield* interleaved(seed, [early, late])
        // The later scanner read the whole log, and its write was acknowledged: nothing of it may be lost.
        expect({ seed, late: Arr.get(scans, 1) }).toEqual({ seed, late: Option.some({ ok: true }) })
        expect({ seed, ...(yield* observed(store)) }).toEqual({ seed, ...expected(log) })
        // And one more scan with nothing new changes nothing.
        yield* scanObserved(store, log.reader)
        expect({ seed, ...(yield* observed(store)) }).toEqual({ seed, ...expected(log) })
      }
    }),
  )
})

describe("LV-3 T6: a fork without the read patch", () => {
  it.live("with no metadata on any call or message the scan answers cannot rebuild and leaves the cache as it was", () =>
    Effect.gen(function* () {
      const { log, writer } = generated(11, SESSIONS, 30)
      const { entries, store } = makeStore()
      const patched = yield* scanObserved(store, log.reader)
      expect(patched).toEqual({ ok: true })
      const before = cacheHash(entries)
      expect(before).not.toBe("no cache")

      // The fork is rolled back to one without the read patch; the sessions go on.
      log.patch(false)
      writer.more(15)
      const unpatched = yield* scanObserved(store, log.reader)
      expect({ ok: unpatched.ok, reason: Option.getOrElse(Option.fromUndefinedOr(unpatched.reason), () => "") }).toEqual({ ok: false, reason: expect.stringMatching(/cannot rebuild/i) })
      expect(cacheHash(entries)).toBe(before)
    }),
  )

  it.live("with no cache and no metadata the scan writes none: never an empty cache", () =>
    Effect.gen(function* () {
      const { log } = generated(12, SESSIONS, 30)
      log.patch(false)
      const { entries, store } = makeStore()
      const unpatched = yield* scanObserved(store, log.reader)
      expect({ ok: unpatched.ok, reason: Option.getOrElse(Option.fromUndefinedOr(unpatched.reason), () => "") }).toEqual({ ok: false, reason: expect.stringMatching(/cannot rebuild/i) })
      expect(yield* store.list(Cache.CACHE_RUN)).toEqual([])
      expect(cacheHash(entries)).toBe("no cache")

      // The control: the same log on a fork with the patch does rebuild, so the refusal above is the missing metadata's.
      log.patch(true)
      expect(yield* scanObserved(store, log.reader)).toEqual({ ok: true })
      expect(yield* observed(store)).toEqual(expected(log))
    }),
  )

  it.live("a log with calls and no record at all, on a fork with the patch, is a cache of empty stores, not a refusal", () =>
    Effect.gen(function* () {
      const log = makeForkLog()
      log.open("ses_lv3_quiet")
      log.say("ses_lv3_quiet", "List the files.")
      log.plainCall("ses_lv3_quiet", "shell")
      const { store } = makeStore()
      expect(yield* scanObserved(store, log.reader)).toEqual({ ok: true })
      expect(yield* observed(store)).toEqual(expected(log))
    }),
  )
})

describe("LV-3 T7: cost", () => {
  it.live(
    "a scan of a 50,000-turn log from cursors at its end reads the new turns and no more: a quiet session costs no message body",
    () =>
      Effect.gen(function* () {
        const sessions = ["ses_lv3_w", "ses_lv3_x", "ses_lv3_y", "ses_lv3_z"]
        const log = makeForkLog()
        for (const sessionID of sessions) log.open(sessionID)
        const writer = makeWriter(log, 21, sessions)
        // 50,000 turns: one in a hundred a state-carrying call, the rest prompts and plain calls.
        for (const round of Arr.makeBy(500, (each) => each)) {
          const sessionID = Option.getOrElse(Arr.get(sessions, round % sessions.length), () => "")
          writer.queue(sessionID)
          for (const turn of Arr.makeBy(99, (each) => each)) Bool.match(turn % 2 === 0, { onTrue: () => log.say(sessionID, "Carry on."), onFalse: () => log.plainCall(sessionID, "shell") })
        }
        expect(log.turns()).toBe(50_000)
        const { store } = makeStore()
        expect(yield* scanObserved(store, log.reader)).toEqual({ ok: true })
        expect(yield* observed(store)).toEqual(expected(log))

        // Nothing new: each session costs at most its cursor check, and no message body is read.
        const quiet = { ...log.cost }
        expect(yield* scanObserved(store, log.reader)).toEqual({ ok: true })
        expect({ rows: log.cost.rows - quiet.rows, readsWithin: log.cost.reads - quiet.reads <= sessions.length }).toEqual({ rows: 0, readsWithin: true })

        // 30 new turns in one session, the other three quiet: the scan reads those 30 turns, in pages, and no other.
        const active = "ses_lv3_y"
        const fresh = Arr.makeBy(30, (turn) => Bool.match(turn % 10 === 0, { onTrue: () => writer.queue(active), onFalse: () => log.say(active, "Carry on.") })).length
        const from = { ...log.cost }
        expect(yield* scanObserved(store, log.reader)).toEqual({ ok: true })
        expect(yield* observed(store)).toEqual(expected(log))
        const spent = { rows: log.cost.rows - from.rows, reads: log.cost.reads - from.reads }
        // Reads: a cursor check for each quiet session, and for the active one a page per PAGE_MAX turns at worst one turn a page, plus the page that finds the end.
        expect({ rows: spent.rows, readsWithin: spent.reads <= sessions.length + fresh + 1, pageMax: PAGE_MAX }).toEqual({ rows: fresh, readsWithin: true, pageMax: 50 })
      }),
    60_000,
  )
})
