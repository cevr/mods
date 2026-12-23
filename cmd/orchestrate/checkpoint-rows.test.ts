// What a checkpoint is read from (checkpoint-rows.ts): every read under one shared budget, a read that did not answer
// standing UNREAD in its own section, and each store's answer mapped to the rows of the section no fold exists for. The
// view's own laws (what the log holds open, his turns, the bounds) are mods/log-view/checkpoint-view.test.ts; the hook's,
// cmd/orchestrate/checkpoint-log.sim.test.ts.
import { describe, expect, test } from "bun:test"
import { Boolean as Bool, Deferred, Effect, Fiber, Option, Result, Schema } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { BOUNDS, LOG_SECTIONS, linesUnder, NONE, SECTIONS, storedHeading, UNREAD } from "../../mods/log-view/checkpoint-grammar.ts"
import type { SharedStore } from "../../mods/log-view/cache.ts"
import type { RawReader } from "../../mods/log-view/scanner.ts"
import * as SessionLog from "../../mods/log-view/session-log.ts"
import type { Commitment } from "@dotfiles/opencode-orchestrate/record"
import {
  BUDGET_MS,
  checkpointWay,
  commitmentRowsOf,
  decodeFirstTurns,
  decodePending,
  decodeQuery,
  gatherStored,
  handBackRowsOf,
  leavesTask,
  logCheckpoint,
  ruleRowsOf,
  type StoredSource,
  taskRowsOf,
  wakeRowsOf,
} from "./checkpoint-rows.ts"

const source = (name: string, read: StoredSource["read"]): StoredSource => ({ name, how: `read ${name}`, read })

describe("gatherStored", () => {
  it.effect("one budget for all: a store that never answers is UNREAD at exactly the budget, the rest kept", () =>
    Effect.gen(function* () {
      // The rules answer late but inside the budget: when the clock has moved a second short of it.
      const late = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(
        gatherStored([
          source("alarms", Effect.never),
          source("rules", Effect.as(Deferred.await(late), [{ id: "D1", words: "never on Friday" }])),
          source("hand-backs", Effect.fail("the ledger is missing")),
          source("commitments", Effect.die("boom")),
        ]),
      )
      yield* TestClock.adjust(BUDGET_MS - 1_000)
      yield* Deferred.complete(late, Effect.void)
      yield* TestClock.adjust(999)
      const before = Option.isSome(Option.fromUndefinedOr(fiber.pollUnsafe()))
      yield* TestClock.adjust(1)
      const after = Option.isSome(Option.fromUndefinedOr(fiber.pollUnsafe()))
      const sections = yield* Fiber.join(fiber)
      expect([before, after]).toEqual([false, true])
      expect(sections.map((each) => [each.name, Result.match(each.rows, { onFailure: (why) => "unread: " + why, onSuccess: (rows) => rows.map((row) => row.id).join(",") })])).toEqual([
        ["alarms", "unread: no answer in 5 s"],
        ["rules", "D1"],
        ["hand-backs", "unread: the ledger is missing"],
        ["commitments", "unread: it failed"],
      ])
    }),
  )
})

describe("the task a subagent was given", () => {
  it.effect("its first message is one row that cites its turn; a long one is cut within the section's bound and says by how much", () =>
    Effect.gen(function* () {
      const rowsOf = (text: string) =>
        Effect.flatMap(decodeFirstTurns({ messages: [{ messageID: "msg_0", type: "system", text: "rules" }, { messageID: "msg_1", type: "user", text }, { messageID: "msg_2", type: "user", text: "later" }] }), taskRowsOf("ses_r"))
      expect(yield* rowsOf("build the row")).toEqual([{ id: "[ses_r/msg_1]", words: "build the row" }])
      const [long] = yield* rowsOf("x".repeat(BOUNDS.stored * 2))
      expect(long?.words.length).toBeLessThan(BOUNDS.stored)
      expect(long?.words).toContain("2500 more characters")
      expect(yield* Effect.flip(Effect.flatMap(decodeFirstTurns({ messages: [] }), taskRowsOf("ses_r")))).toBe("its first turns hold no message")
    }),
  )

  test("the turns section leaves it out once a checkpoint stands before it, or his turns pass their bound", () => {
    const user = (text: string) => ({ id: "msg_1", type: "user", text })
    expect(leavesTask([user("build the row")])).toBe(false)
    expect(leavesTask([user("x".repeat(BOUNDS.turns + 1))])).toBe(true)
    expect(leavesTask([{ id: "msg_0", type: "compaction", text: "a checkpoint" }, user("go on")])).toBe(true)
  })
})

/** The questions' and the queue's stores, for a test whose log vouches for both: a read of either fails the test. */
const unread = { questions: Effect.die("the questions store was read"), queue: Effect.die("the queue store was read") }

/** A queue.set the pair before this one wrote for a cell (its id the call id), and one of this pair's (the id carrying the revision). */
const queueSetOf = (id: string, rev: number, state: string) => ({
  turn: "m" + rev,
  record: { v: 1, t: "queue.set", id, callID: "call_1", seq: rev, sessionID: "ses_r", rev, items: [{ id: "old-done", title: "Old built", state }], at: "2026-11-04T15:00:0" + rev + ".000Z" },
})

describe("logCheckpoint", () => {
  it.effect("a session too long to read whole in the budget, none of it kept yet: at the budget, what ended since the checkpoint before is named, and only the sections of what is open stand UNREAD", () =>
    Effect.gen(function* () {
      const turn = (id: string, metadata: Schema.Json): Schema.Json => ({ messageID: id, type: "synthetic", time: "2026-11-04 15:00", metadata })
      const letter = { source: "subagent", childID: "child-late", agent: "worker", state: "completed" }
      // Each page of 50 turns answers 100 ms after it is asked: 100,000 turns take 200 s, the two after the checkpoint 100 ms.
      const reader: RawReader = {
        sessionReadRaw: (input) => {
          const since = [turn("m_say", {}), turn("m_report", { digest: ["a", "b"], results: [{ id: "a", metadata: { source: "wake" } }, { id: "b", metadata: letter }] })]
          const from = Number(Option.getOrElse(Option.fromUndefinedOr(input.messageID), () => "m_0").slice("m_".length))
          const old = { messages: Array.from({ length: 50 }, (_, at) => turn("m_" + (from + at + 1), {})), newer: "m_" + (from + 50) }
          return Effect.as(Effect.sleep("100 millis"), Bool.match(input.messageID === "m_100000", { onTrue: (): Schema.Json => ({ messages: since }), onFalse: (): Schema.Json => old }))
        },
        sessionSearchRaw: () => Effect.succeed({}),
      }
      const store: SharedStore = {
        get: () => Effect.succeed({ found: false, rev: 0, value: Option.none() }),
        setIf: () => Effect.die("a checkpoint wrote"),
        list: () => Effect.succeed([]),
        remove: () => Effect.void,
      }
      const turns = [{ id: "m_100000", type: "compaction", text: "" }, { id: "m_say", type: "assistant", text: "" }, { id: "m_report", type: "synthetic", text: "" }]
      const fiber = yield* Effect.forkChild(
        Effect.scoped(Effect.flatMap(SessionLog.open(store, reader, "ses_r"), (log) => logCheckpoint({ sessionID: "ses_r", turns: Effect.succeed(turns), records: log.records, since: log.since, stored: [], fromStore: unread }))),
      )
      yield* TestClock.adjust(BUDGET_MS)
      const text = yield* Fiber.join(fiber)
      expect(linesUnder(text, SECTIONS.handed)).toEqual(["- subagent:child-late [ses_r/m_report] worker completed"])
      expect(LOG_SECTIONS.filter((heading) => linesUnder(text, heading).some((line) => line.startsWith(UNREAD)))).toEqual([SECTIONS.questions, SECTIONS.queue, SECTIONS.units, SECTIONS.running])
    }),
  )

  it.effect("a log the pair before this one began, no record of this pair's since: the queue's store is read, in what is left of the one budget, and stands labelled; the questions' store, which the log vouches for, is not read", () =>
    Effect.gen(function* () {
      const reads = { queue: 0 }
      const log = yield* Deferred.make<ReadonlyArray<{ readonly turn: string; readonly record: Schema.Json }>>()
      const fiber = yield* Effect.forkChild(
        logCheckpoint({
          sessionID: "ses_r",
          turns: Effect.succeed([{ id: "m1", type: "assistant", text: "" }]),
          records: Deferred.await(log),
          stored: [],
          fromStore: {
            questions: unread.questions,
            queue: Effect.suspend(() => {
              reads.queue += 1
              return Effect.never
            }),
          },
        }),
      )
      // The log answers with a second of the budget left, all of it the store's.
      yield* TestClock.adjust(BUDGET_MS - 1_000)
      yield* Deferred.succeed(log, [queueSetOf("call_1", 1, "running")])
      yield* TestClock.adjust(999)
      expect(Option.isSome(Option.fromUndefinedOr(fiber.pollUnsafe()))).toBe(false)
      yield* TestClock.adjust(1)
      const text = yield* Fiber.join(fiber)
      expect(reads.queue).toBe(1)
      expect(text.split("\n")).not.toContain(SECTIONS.queue)
      expect(linesUnder(text, storedHeading(SECTIONS.queue.slice(3)))).toEqual([UNREAD + ": Queue: items not done did not read (no answer in 1 s), so this section does not say what is there; read it before acting: the queue"])
    }),
  )

  it.effect("a record of this pair's after it vouches for the queue again: no store is read and the log's own section lists it", () =>
    Effect.map(
      logCheckpoint({
        sessionID: "ses_r",
        turns: Effect.succeed([{ id: "m1", type: "assistant", text: "" }, { id: "m2", type: "assistant", text: "" }]),
        records: Effect.succeed([queueSetOf("call_1", 1, "running"), queueSetOf("call_1:r2", 2, "done")]),
        stored: [],
        fromStore: unread,
      }),
      (text) => expect(linesUnder(text, SECTIONS.queue)).toEqual([NONE]),
    ),
  )


  it.effect("nothing answers: done at exactly the budget; every folded section, his turns and each store UNREAD in its own section, never none", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(logCheckpoint({ sessionID: "ses_r", turns: Effect.never, records: Effect.never, stored: [source("Alarms", Effect.never)], fromStore: unread }))
      yield* TestClock.adjust(BUDGET_MS - 1)
      expect(Option.isSome(Option.fromUndefinedOr(fiber.pollUnsafe()))).toBe(false)
      yield* TestClock.adjust(1)
      const text = yield* Fiber.join(fiber)
      const sections = [...LOG_SECTIONS, storedHeading("Alarms"), SECTIONS.turns]
      expect(sections.map((heading) => linesUnder(text, heading).map((line) => line.startsWith(UNREAD) && line.includes("no answer in 5 s")))).toEqual(sections.map(() => [true]))
      expect(sections.some((heading) => linesUnder(text, heading).includes(NONE))).toBe(false)
    }),
  )

  it.effect("all read: his turn word for word citing itself, the store's rows under its label", () =>
    Effect.map(
      logCheckpoint({
        sessionID: "ses_r",
        turns: Effect.succeed([{ id: "m1", type: "user", text: "ship it" }, { id: "m2", type: "assistant", text: "" }]),
        records: Effect.succeed([]),
        stored: [source("Standing rules and rulings", Effect.succeed([{ id: "D1", words: "never on Friday" }]))],
        fromStore: unread,
      }),
      (text) => {
        expect(text).toStartWith("Checkpoint of ses_r: ")
        expect(linesUnder(text, SECTIONS.turns)).toEqual(["- [ses_r/m1] ship it"])
        expect(linesUnder(text, storedHeading("Standing rules and rulings"))).toEqual(["- D1 never on Friday"])
      },
    ),
  )
})

describe("checkpointWay", () => {
  test("the option absent: the orchestrator's compaction is the view of its log, every other agent's the model's summary; a named way wins either way", () => {
    expect([
      checkpointWay(Option.none(), "orchestrator", "orchestrator"),
      checkpointWay(Option.some({}), "orchestrator", "orchestrator"),
      checkpointWay(Option.none(), "implementor", "orchestrator"),
      checkpointWay(Option.some({ orchestrator: "summary" }), "orchestrator", "orchestrator"),
      checkpointWay(Option.some({ implementor: "derived" }), "implementor", "orchestrator"),
      checkpointWay(Option.some({ implementor: "derived" }), "orchestrator", "orchestrator"),
    ]).toEqual(["derived", "derived", "summary", "summary", "derived", "derived"])
  })
})

const commitment = (id: string, change: Partial<Commitment>): Commitment => {
  const base: Commitment = {
    id,
    run: "r",
    title: `title ${id}`,
    sourceKind: "owner-ask",
    sourceRef: `ses_r/msg_${id}`,
    quote: Option.none(),
    plan: Option.none(),
    part: Option.none(),
    rank: Option.none(),
    ownerLane: Option.none(),
    ownerSession: Option.none(),
    state: "open",
    startedAt: Option.none(),
    reviewBy: Option.none(),
    wokeAt: Option.none(),
    startHead: Option.none(),
    lanePath: Option.none(),
    head: Option.none(),
    requestPath: Option.none(),
    landedCommit: Option.none(),
    decidedWhy: Option.none(),
    noticeUntil: Option.none(),
    noticeBy: Option.none(),
    noticeOutsideRun: false,
    reason: Option.none(),
    unreasonedClose: Option.none(),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    after: [],
  }
  return { ...base, ...change }
}

describe("the stores' rows", () => {
  test("commitments: the open ones only; the owner's as his directive citing his turn with his words, the rest as work by lane", () => {
    const commitments = new Map([
      ["a", commitment("a", { quote: Option.some("his words") })],
      ["b", commitment("b", { state: "landed" })],
      ["c", commitment("c", { state: "decided" })],
      ["d", commitment("d", { sourceKind: "plan-part", ownerLane: Option.some("lane-1"), after: [{ kind: "commitment-closed", ref: "a", metAt: Option.none() }] })],
      ["e", commitment("e", { sourceKind: "plan-part", state: "landed" })],
    ])
    expect(commitmentRowsOf({ commitments }).map((each) => [each.id, each.words])).toEqual([
      ["a", "[ses_r/msg_a]: his words"],
      ["d", "work [lane-1] title d (waits on a)"],
    ])
  })

  it.effect("ledger: every unrouted hand-back and the open rules with the turns they cite, read from query answers", () => {
    // The binary's answers as it writes them: JSON text, each cell tagged.
    const cell = (value: string) => `{"_tag":"CellText","value":"${value.replaceAll('"', '\\"')}"}`
    const int = (value: number) => `{"_tag":"CellInt","value":${value}}`
    const answer = (rows: ReadonlyArray<ReadonlyArray<string>>) => `{"columns":[],"rows":[${rows.map((each) => `[${each.join(",")}]`).join(",")}],"truncated":false}`
    const read = (text: string) => Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text), decodeQuery)
    return Effect.gen(function* () {
      const hands = handBackRowsOf(yield* read(answer([[cell("run1"), cell("u1"), cell("implementor"), int(2), cell("ready"), cell("/tmp/x.md")]])))
      const rules = ruleRowsOf(yield* read(answer([[cell("D1"), cell("never deploy friday"), cell('["ses_r/msg_9"]')]])))
      expect(hands.map((each) => [each.id, each.words])).toEqual([["hand-back:run1/u1", "implementor r2 unrouted ready: /tmp/x.md"]])
      expect(rules.map((each) => [each.id, each.words])).toEqual([["D1", "never deploy friday [ses_r/msg_9]"]])
    })
  })

  it.effect("wakes: this session's alarms, monitors and latches with when each is due; an answer its store did not vouch for is unread", () => {
    const entry = (id: string, sessionID: string) => ({ id, kind: "alarm", sessionID, note: "look at the dock", dueAt: Date.UTC(2026, 0, 2), mode: "wake" })
    return Effect.gen(function* () {
      const rows = yield* Effect.flatMap(decodePending({ now: 0, entries: [entry("w1", "ses_r"), entry("w2", "ses_other")], notices: [], complete: true }), wakeRowsOf("ses_r"))
      expect(rows.map((each) => [each.id, each.words])).toEqual([["w1", "alarm due 2026-01-02T00:00:00.000Z: look at the dock"]])
      expect(yield* Effect.flip(Effect.flatMap(decodePending({ now: 0, entries: [], notices: [] }), wakeRowsOf("ses_r")))).toBe("its store did not read")
    })
  })
})
