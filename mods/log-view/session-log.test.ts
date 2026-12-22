// The session's log as a checkpoint reads it (session-log.ts): what a log left open at one checkpoint, with the log since
// put behind it, gives the checkpoint the whole log gives; its cost is the turns since, not the session's; and a read
// that fails says why in the server's log.
import { describe, expect } from "bun:test"
import { Array as Arr, Cause, Effect, Logger, Option, Predicate, Result, Schema } from "effect"
import { it } from "effect-bun-test"
import { carriedOf, checkpointOfLog, previousOf } from "./checkpoint.ts"
import { generatedLog, inputOf, type LogTurn, queueSet, makeLog, questionAsk, seenOf, SMALL, subagentStart } from "./checkpoint-laws.ts"
import { makeStore } from "./lv3-laws.ts"
import { logOf, type RawReader } from "./scanner.ts"
import * as SessionLog from "./session-log.ts"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** The fork's raw read over a log's turns, counting the pages it answered; a turn no longer held is not found. */
const readerOf = (turns: () => ReadonlyArray<LogTurn>) => {
  const pages = { count: 0 }
  const reader: RawReader = {
    sessionReadRaw: (input) =>
      Effect.suspend(() => {
        pages.count += 1
        const all = turns()
        const from = all.findIndex((turn) => turn.id === input.messageID) + 1
        if (from === 0 && Predicate.isNotUndefined(input.messageID)) return Effect.fail({ type: "message.not_found" })
        const page = all.slice(from, from + 50)
        const newer = Option.filter(Option.map(Arr.last(page), (turn) => turn.id), () => from + 50 < all.length)
        const messages = page.map((turn): Schema.Json => ({ messageID: turn.id, type: turn.type, time: "2026-11-04 15:00", metadata: { records: [...turn.records] } }))
        return Effect.succeed({ messages, ...Option.match(newer, { onNone: () => ({}), onSome: (id) => ({ newer: id }) }) })
      }),
    sessionSearchRaw: () => Effect.succeed({ sessions: [] }),
  }
  return { reader, pages }
}

/** The checkpoint of a session read through SessionLog.open. */
const readThrough = (store: ReturnType<typeof makeStore>["store"], reader: RawReader, session: string, turns: ReadonlyArray<LogTurn>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const log = yield* SessionLog.open(store, reader, session)
      const seen = seenOf(turns)
      const [records, since] = yield* Effect.all([Effect.result(log.records), Effect.result(log.since(previousOf(seen)))])
      return checkpointOfLog({ session, turns: Result.succeed(seen), records, since, stored: [] })
    }),
  )

describe("a session's log kept from checkpoint to checkpoint", () => {
  it.effect("every checkpoint of a session is the one its whole log gives, byte for byte, kept at each compaction before", () =>
    Effect.gen(function* () {
      for (const seed of Arr.makeBy(20, (index) => index + 1)) {
        const { log } = generatedLog(seed, { ...SMALL, steps: 110 })
        const all = log.turns()
        const { store } = makeStore()
        const cuts = [...all.flatMap((turn, at) => Option.toArray(Option.liftPredicate(at, () => turn.type === "compaction"))), all.length]
        for (const [index, cut] of cuts.entries()) {
          const turns = all.slice(0, cut)
          const { reader } = readerOf(() => turns)
          if (index > 0) yield* SessionLog.advance(store, reader, log.session, Option.getOrThrow(previousOf(seenOf(turns))))
          expect({ seed, cut, text: yield* readThrough(store, reader, log.session, turns) }).toEqual({ seed, cut, text: checkpointOfLog(inputOf(log.session, turns)) })
        }
      }
    }),
  )

  it.effect("questions asked together of which one closed, with the sheet stored in every record, and a queue put in another order, read as the whole log reads them", () =>
    Effect.gen(function* () {
      const log = makeLog("ses_sheets")
      const row = (id: string) => ({ id, sessionID: log.session, question: "Land " + id + "?", assume: "yes", askedAt: 0 })
      const sheet = (ids: ReadonlyArray<string>) => ({ next: 9, rows: ids.map(row) })
      const asked = (ids: ReadonlyArray<string>) => ids.map((id) => ({ id, question: "Land " + id + "?", assume: "yes", askedAt: "2026-11-04T15:00:00.000Z" }))
      const item = (id: string) => ({ id, title: "the " + id, state: "running" })
      log.call((head) => ({ ...head, t: "question.ask", asked: asked(["q1", "q2"]), sheet: sheet(["q1", "q2"]) }))
      log.call((head) => queueSet(head, 1, [item("dock")]))
      log.letter((head) => ({ ...head, t: "question.answer", answers: { q1: "yes" }, via: "letter", sheet: sheet(["q2"]) }))
      log.call((head) => ({ ...head, t: "question.ask", asked: asked(["q3"]), sheet: sheet(["q2", "q3"]) }))
      log.call((head) => queueSet(head, 2, [item("pool"), item("dock")]))
      const cut = log.compaction("an earlier checkpoint")
      log.say()
      const { store } = makeStore()
      const { reader } = readerOf(log.turns)
      yield* SessionLog.advance(store, reader, log.session, cut)
      const text = yield* readThrough(store, reader, log.session, log.turns())
      expect(text).toBe(checkpointOfLog(inputOf(log.session, log.turns())))
      expect(["question:q1", "question:q2", "question:q3"].map((id) => text.includes("- " + id + " ["))).toEqual([false, true, true])
    }),
  )

  it.effect("behind 10 turns or 20,000 a kept session's checkpoint costs one page and still lists what the first turns opened; what is kept is what is open", () =>
    Effect.gen(function* () {
      const read = yield* Effect.forEach([10, 20_000], (before) =>
        Effect.gen(function* () {
          const log = makeLog("ses_long")
          log.call((head) => questionAsk(head, "q1", "Land it?"))
          log.call((head) => subagentStart(head, "child-old"))
          for (const rev of Arr.makeBy(before, (index) => index + 1)) log.call((head) => queueSet(head, rev, [{ id: "dock", title: "the dock", state: "running" }]))
          const cut = log.compaction("an earlier checkpoint")
          log.say()
          const { store, entries } = makeStore()
          const { pages, reader } = readerOf(log.turns)
          yield* SessionLog.advance(store, reader, log.session, cut)
          pages.count = 0
          const text = yield* readThrough(store, reader, log.session, log.turns())
          return { pages: pages.count, open: ["question:q1", "queue:dock", "subagent:child-old"].map((row) => text.includes("- " + row + " [")), small: encodeJson([...entries]).length < 4_000 }
        }),
      )
      const wanted = { pages: 1, open: [true, true, true], small: true }
      expect(read).toEqual([wanted, wanted])
    }),
  )

  it.effect("a read cut short goes on from the batches it wrote, and a kept turn the session no longer has is read from the first turn", () =>
    Effect.gen(function* () {
      const log = makeLog("ses_cut")
      for (const rev of Arr.makeBy(1_500, (index) => index + 1)) log.call((head) => queueSet(head, rev, [{ id: "dock", title: "the dock", state: "running" }]))
      const cut = log.compaction("an earlier checkpoint")
      const { store } = makeStore()
      const { pages, reader } = readerOf(log.turns)
      const failing: RawReader = { ...reader, sessionReadRaw: (input) => Effect.suspend(() => {
          if (pages.count >= 25) return Effect.fail({ type: "read.failed" })
          return reader.sessionReadRaw(input)
        }) }
      expect(Result.isFailure(yield* Effect.result(SessionLog.advance(store, failing, log.session, cut)))).toBe(true)
      pages.count = 0
      yield* SessionLog.advance(store, reader, log.session, cut)
      expect(pages.count).toBe(11)
      const reverted = log.turns().slice(0, 30)
      expect(yield* readThrough(store, readerOf(() => reverted).reader, log.session, reverted)).toBe(checkpointOfLog(inputOf(log.session, reverted)))
    }),
  )
})

describe("what a log up to a checkpoint leaves", () => {
  it.effect("is the same left once or again", () =>
    Effect.sync(() => {
      for (const seed of [3, 7, 11]) {
        const { log } = generatedLog(seed)
        const once = carriedOf(log.session, log.turns().flatMap((turn) => turn.records.map((record) => ({ turn: turn.id, record }))))
        expect(carriedOf(log.session, once)).toEqual(once)
      }
    }),
  )
})

describe("a raw read that fails", () => {
  it.effect("is logged once with its cause, whether it failed or its plugin threw, and the section's line names it", () =>
    Effect.gen(function* () {
      const logged: Array<string> = []
      const logger = Logger.make((options) => void logged.push(Cause.pretty(options.cause)))
      const failed: RawReader = { sessionReadRaw: () => Effect.fail({ type: "rpc.unavailable", message: "RPC is unavailable: memory" }), sessionSearchRaw: () => Effect.succeed({}) }
      const threw: RawReader = {
        ...failed,
        sessionReadRaw: () => Option.getOrThrowWith(Option.none<Effect.Effect<Schema.Json>>(), () => "no such plugin"),
      }
      const run = (reader: RawReader) => Effect.exit(logOf(reader, "ses_failed")).pipe(Effect.provide(Logger.layer([logger])))
      expect(yield* Effect.flip(logOf(failed, "ses_failed"))).toBe("the raw read of the session failed (rpc.unavailable)")
      yield* run(failed)
      yield* run(threw)
      expect(logged.map((line) => [line.includes("RPC is unavailable: memory"), line.includes("no such plugin")])).toEqual([[true, false], [false, true]])
    }),
  )
})
