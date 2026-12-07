// LV-3: the scanner's own laws beside the spec's (mods/log-view/SPEC.md, section LV-3): what the spec's laws do not
// reach. A cache whose cursor stands behind its records (as a scan that wrote the records and not yet the cursor would
// leave it) reads to the same cache a full scan gives: the fold is idempotent by a record's retry key. A turn whose
// call still runs holds the cursor before it, so its records are read once it settles. A cursor that is no turn any
// more reads its session again from the start. A session the listing missed is read, not dropped. A swept root keeps
// a summary of its closed units that changes no store. And the retention sweep asks the archive orchestrate answers.
import { describe } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import * as MemoryRetention from "../memory/opencode/retention.ts"
import * as Cache from "./cache.ts"
import { cacheBytes, expected, generated, makeForkLog, makeStore, makeWriter, observed, type RawReader, tombstoneBytes } from "./lv3-laws.ts"
import * as Scanner from "./scanner.ts"

const SESSIONS = ["ses_scan_a", "ses_scan_b"]
const decodeSnapshot = Schema.decodeUnknownSync(Scanner.ScanSnapshot)
const asJson = Schema.decodeUnknownSync(Schema.Json)
const Page = Schema.Struct({ messages: Schema.Array(Schema.StructWithRest(Schema.Struct({ messageID: Schema.String, calls: Schema.optionalKey(Schema.Array(Schema.Json)) }), [Schema.Record(Schema.String, Schema.Json)])) })
const decodePage = Schema.decodeUnknownOption(Page)
const decodeCall = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** reader, but the calls of the turn held answer "running", as a call the fork has not finished. */
const holding = (reader: RawReader, held: { readonly messageID: Option.Option<string> }): RawReader => ({
  ...reader,
  sessionReadRaw: (input) =>
    Effect.map(reader.sessionReadRaw(input), (answer) =>
      Option.match(decodePage(answer), {
        onNone: () => answer,
        onSome: (page) =>
          asJson({
            ...decodeCall(answer).pipe(Option.getOrElse(() => ({}))),
            messages: page.messages.map((turn) => ({
              ...turn,
              ...Option.match(Option.filter(Option.fromUndefinedOr(turn.calls), () => Option.contains(held.messageID, turn.messageID)), {
                onNone: () => ({}),
                onSome: (calls) => ({ calls: calls.map((call) => ({ ...Option.getOrElse(decodeCall(call), () => ({})), status: "running", metadata: {} })) }),
              }),
            })),
          }),
      }),
    ),
})

describe("LV-3 scanner", () => {
  it.live("a cache whose cursor stands behind its records reads to the cache a full scan gives: the fold is idempotent", () =>
    Effect.gen(function* () {
      for (const seed of [1, 2, 3, 4]) {
        const { log, writer } = generated(seed, SESSIONS, 40)
        const { entries, store } = makeStore()
        expect(yield* Scanner.scanLog(store, log.reader)).toEqual({ ok: true })
        // Every cursor set back to the session's first turn: the records after it are in the cache already.
        const entry = yield* store.get(Scanner.SCAN_RUN, Scanner.SCAN_KEY)
        const snapshot = decodeSnapshot(Option.getOrThrow(entry.value))
        const firsts = new Map<string, string>()
        for (const sessionID of SESSIONS) {
          const page = decodePage(yield* Effect.orDie(log.reader.sessionReadRaw({ sessionID, direction: "after", limit: 1 })))
          Option.map(Option.flatMap(page, (each) => Option.map(Option.fromUndefinedOr(each.messages.at(0)), (turn) => turn.messageID)), (first) => firsts.set(sessionID, first))
        }
        const behind = { ...snapshot, sessions: Object.fromEntries(Object.entries(snapshot.sessions).map(([sessionID, session]) => [sessionID, { ...session, cursor: Option.getOrElse(Option.fromUndefinedOr(firsts.get(sessionID)), () => session.cursor) }])) }
        const wrote = yield* store.setIf(Scanner.SCAN_RUN, Scanner.SCAN_KEY, Schema.decodeUnknownSync(Schema.Json)(Schema.encodeSync(Scanner.ScanSnapshot)(behind)), entry.rev)
        expect(wrote.ok).toBe(true)
        writer.more(5)
        expect(yield* Scanner.scanLog(store, log.reader)).toEqual({ ok: true })
        const fresh = makeStore()
        expect(yield* Scanner.scanLog(fresh.store, log.reader)).toEqual({ ok: true })
        expect({ seed, bytes: cacheBytes(entries) }).toEqual({ seed, bytes: cacheBytes(fresh.entries) })
        expect({ seed, ...(yield* observed(store)) }).toEqual({ seed, ...expected(log) })
      }
    }),
  )

  it.live("a turn whose call still runs holds the cursor before it; settled, its records are read", () =>
    Effect.gen(function* () {
      const log = makeForkLog()
      log.open("ses_scan_run")
      const writer = makeWriter(log, 3, ["ses_scan_run"])
      writer.lane("ses_scan_run", "unit-run")
      const before = log.last("ses_scan_run")
      writer.queue("ses_scan_run")
      const held = { messageID: log.last("ses_scan_run") }
      log.say("ses_scan_run", "Carry on.")
      const { store } = makeStore()
      expect(yield* Scanner.scanLog(store, holding(log.reader, held))).toEqual({ ok: true })
      const cached = yield* Scanner.cachedStores(store)
      expect(Option.map(cached, (each) => each.cursors)).toEqual(Option.some({ ses_scan_run: Option.getOrThrow(before) }))
      expect(Option.map(cached, (each) => Object.keys(each.stores.queues))).toEqual(Option.some([]))
      expect(yield* Scanner.scanLog(store, log.reader)).toEqual({ ok: true })
      expect(yield* observed(store)).toEqual(expected(log))
    }),
  )

  it.live("a cursor that is no turn of its session any more reads the session again from its first turn", () =>
    Effect.gen(function* () {
      const { log } = generated(5, SESSIONS, 20)
      const { entries, store } = makeStore()
      yield* Scanner.scanLog(store, log.reader)
      const entry = yield* store.get(Scanner.SCAN_RUN, Scanner.SCAN_KEY)
      const snapshot = decodeSnapshot(Option.getOrThrow(entry.value))
      const lost = { ...snapshot, sessions: Object.fromEntries(Object.entries(snapshot.sessions).map(([sessionID, session]) => [sessionID, { ...session, cursor: "msg_gone", records: [] }])) }
      yield* store.setIf(Scanner.SCAN_RUN, Scanner.SCAN_KEY, asJson(Schema.encodeSync(Scanner.ScanSnapshot)(lost)), entry.rev)
      expect(yield* Scanner.scanLog(store, log.reader)).toEqual({ ok: true })
      const fresh = makeStore()
      yield* Scanner.scanLog(fresh.store, log.reader)
      expect(cacheBytes(entries)).toBe(cacheBytes(fresh.entries))
    }),
  )

  it.live("a session the listing missed is read from its cursor, not dropped; a session the log no longer holds is", () =>
    Effect.gen(function* () {
      const { log, writer } = generated(6, SESSIONS, 20)
      const { store } = makeStore()
      yield* Scanner.scanLog(store, log.reader)
      writer.more(10)
      const missing: RawReader = { ...log.reader, sessionSearchRaw: () => Effect.succeed(asJson({ sessions: [] })) }
      expect(yield* Scanner.scanLog(store, missing)).toEqual({ ok: true })
      expect(yield* observed(store)).toEqual(expected(log))
      // Gone from the log, a session leaves the cache with the next scan: its cursor and queue go (its live units, if
      // any, to its tombstone).
      log.remove("ses_scan_b")
      expect(yield* Scanner.scanLog(store, log.reader)).toEqual({ ok: true })
      const cached = yield* Scanner.cachedStores(store)
      expect(Option.map(cached, (each) => ({ cursors: each.cursors, queues: Object.keys(each.stores.queues) }))).toEqual(Option.some({ cursors: { ses_scan_a: Option.getOrThrow(log.last("ses_scan_a")) }, queues: ["ses_scan_a"] }))
    }),
  )

  it.live("a swept root whose units are all closed keeps their ids, phases and closing times, and no store changes", () =>
    Effect.gen(function* () {
      const log = makeForkLog()
      log.open("ses_scan_closed")
      const writer = makeWriter(log, 8, ["ses_scan_closed"])
      writer.lane("ses_scan_closed", "unit-closed")
      writer.move("ses_scan_closed", "unit-closed", "landed", "landed", 2)
      const { entries, store } = makeStore()
      yield* Scanner.scanLog(store, log.reader)
      const before = yield* observed(store)
      expect(yield* Scanner.archiveSession(store, "ses_scan_closed", { reader: log.reader, swept: true })).toEqual({ kept: true, readable: true })
      log.remove("ses_scan_closed")
      const kept = yield* store.get(Cache.TOMBSTONE_RUN, "ses_scan_closed")
      const tombstone = Schema.decodeUnknownSync(Scanner.SessionTombstone)(Option.getOrThrow(kept.value))
      expect({ units: tombstone.units, closed: Option.map(Option.fromUndefinedOr(tombstone.closed), (closed) => closed.map((each) => [each.id, each.phase])) }).toEqual({ units: [], closed: Option.some([["unit-closed", "landed"]]) })
      expect(tombstoneBytes(entries, "ses_scan_closed")).toBeLessThanOrEqual(1024)
      // Removed by its owner instead, the same root keeps nothing: only a live unit needs a tombstone.
      expect(yield* Scanner.archiveSession(makeStore().store, "ses_scan_closed")).toEqual({ kept: false, readable: false })
      expect((yield* observed(store)).stores).toBe(before.stores)
    }),
  )

  it.live("a session removed with no archive asked keeps its live unit: the scan that finds it gone archives it first", () =>
    Effect.gen(function* () {
      const log = makeForkLog()
      log.open("ses_scan_lost")
      const writer = makeWriter(log, 9, ["ses_scan_lost"])
      writer.lane("ses_scan_lost", "unit-lost")
      const { store } = makeStore()
      yield* Scanner.scanLog(store, log.reader)
      const before = Option.map(yield* Scanner.cachedStores(store), (each) => each.stores.units)
      log.remove("ses_scan_lost")
      expect(yield* Scanner.scanLog(store, log.reader)).toEqual({ ok: true })
      const after = yield* Scanner.cachedStores(store)
      expect({ cursors: Option.map(after, (each) => each.cursors), units: Option.map(after, (each) => each.stores.units) }).toEqual({ cursors: Option.some({}), units: before })
      expect(yield* store.list(Cache.TOMBSTONE_RUN)).toEqual(["ses_scan_lost"])
    }),
  )

  it.live("the retention sweep asks the archive orchestrate answers, by its id and method", () =>
    Effect.sync(() => {
      expect(MemoryRetention.ARCHIVE.id).toBe(Scanner.ARCHIVE.id)
      expect(Object.keys(MemoryRetention.ARCHIVE.methods)).toEqual(Object.keys(Scanner.ARCHIVE.methods))
    }),
  )
})
