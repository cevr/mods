// The checkpoint from the log: the orchestrator's rulings on the spec's open questions (mods/log-view/SPEC.md, section
// "Checkpoint from the log") that the laws do not hold, each as a test of the view (checkpoint.ts checkpointOfLog).
// The laws, rulings 4, 5 and 8 among them, are checkpoint-view.test.ts.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Effect, Match, Option, Result, type Schema } from "effect"
import { it } from "effect-bun-test"
import { checkpointOfLog } from "./checkpoint.ts"
import { headOf } from "./lv3-laws.ts"
import { logOf, type RawReader } from "./scanner.ts"
import {
  citedIn,
  inputOf,
  lineOf,
  linesUnder,
  makeLog,
  questionAsk,
  queueSet,
  saidUnder,
  subagentStart,
  SECTIONS,
  viewOf,
} from "./checkpoint-laws.ts"


describe("rulings", () => {
  test("7: a line cites the turn of the newest record naming its row", () => {
    const log = makeLog("ses_ckpt_r7")
    log.call((head) => questionAsk(head, "q1", "Land it?"))
    const asked = log.call((head) => questionAsk(head, "q1", "Land it?"))
    log.call((head) => queueSet(head, 1, [{ id: "dock", title: "the dock", state: "running" }]))
    const set = log.call((head) => queueSet(head, 2, [{ id: "dock", title: "the dock", state: "waiting" }]))
    log.say()
    const text = viewOf(inputOf(log.session, log.turns()))
    expect([citedIn(lineOf(text, SECTIONS.questions, "question:q1"), log.session), citedIn(lineOf(text, SECTIONS.queue, "queue:dock"), log.session)]).toEqual([[asked], [set]])
  })

  test("3: jobs still running are not carried; what is never carried says how to list them", () => {
    const log = makeLog("ses_ckpt_r3")
    log.user("go")
    expect(linesUnder(viewOf(inputOf(log.session, log.turns())), SECTIONS.never)).toContain('- jobs still running (the log records a job only when it ends): job({ action: "list" })')
  })
})

describe("a subagent's end is its letter in the log (orchestrator's ruling on q4)", () => {
  const session = "ses_ckpt_letters"
  /** The fork's raw read of one page: a call starting four children, a letter for three of them, one in each end state. */
  const heads = ["a", "b", "c", "d"].map((child, at) => ({ child, head: headOf("rec-" + at, at + 1, session, at + 1) }))
  /** The fork's time of a message: to the minute, as its raw read gives it; the starts' minute. */
  const minute = Option.getOrElse(Option.map(Arr.last(heads), (last) => last.head.at.slice(0, 16).replace("T", " ")), () => "")
  const messages: ReadonlyArray<Schema.Json> = [
    { messageID: "msg_1", type: "assistant", time: minute, calls: heads.map(({ child, head }) => ({ name: "subagent", status: "completed", metadata: { record: subagentStart(head, "child-" + child) } })) },
    ...[
      ["a", "completed"],
      ["b", "error"],
      ["c", "cancelled"],
    ].map(([child, state], at): Schema.Json => ({ messageID: "msg_" + (at + 2), type: "synthetic", time: minute, text: "<background-result>", metadata: { source: "subagent", childID: "child-" + child, agent: "worker", state } })),
  ]
  const reader: RawReader = { sessionReadRaw: () => Effect.succeed({ messages: [...messages] }), sessionSearchRaw: () => Effect.succeed({ sessions: [] }) }

  it.effect("each end state the fork sends takes the child from running to handed back, citing the letter's turn; a child with no letter stays running with its start's citation and how to check it", () =>
    Effect.map(logOf(reader, session), (records) => {
      const turns = Result.succeed(messages.map((_, at) => ({ id: "msg_" + (at + 1), type: Match.value(at).pipe(Match.when(0, () => "assistant"), Match.orElse(() => "synthetic")), text: "" })))
      const text = checkpointOfLog({ session, turns, records: Result.succeed(records), stored: [] })
      expect(saidUnder(text, SECTIONS.running, session)).toEqual([{ row: "subagent:child-d", cites: ["msg_1"] }])
      expect(lineOf(text, SECTIONS.running, "subagent:child-d")).toContain("tools.subagents")
      expect(saidUnder(text, SECTIONS.handed, session)).toEqual([
        { row: "subagent:child-a", cites: ["msg_2"] },
        { row: "subagent:child-b", cites: ["msg_3"] },
        { row: "subagent:child-c", cites: ["msg_4"] },
      ])
      expect(["completed", "error", "cancelled"].map((state) => linesUnder(text, SECTIONS.handed).some((line) => line.endsWith("worker " + state)))).toEqual([true, true, true])
    }),
  )
})

describe("a compaction's checkpoint names every child whose report reached the parent since the checkpoint before", () => {
  const session = "ses_ckpt_reports"
  const at = "2026-11-04 15:00"
  const letter = (child: string): Schema.Json => ({ source: "subagent", childID: child, agent: "worker", state: "completed", background: true })
  const turn = (id: string, metadata: Schema.Json): Schema.Json => ({ messageID: id, type: "synthetic", time: at, text: "", metadata })
  /** The fork's raw read over turns, 50 a page, counting the pages it answered. */
  const readerOf = (turns: ReadonlyArray<{ readonly id: string; readonly raw: Schema.Json }>) => {
    const pages = { count: 0 }
    const reader: RawReader = {
      sessionReadRaw: (input) =>
        Effect.sync(() => {
          pages.count += 1
          const from = turns.findIndex((each) => each.id === input.messageID) + 1
          const page = turns.slice(from, from + 50)
          const newer = Option.filter(Option.map(Arr.last(page), (each) => each.id), () => from + 50 < turns.length)
          return { messages: page.map((each) => each.raw), ...Option.match(newer, { onNone: () => ({}), onSome: (id) => ({ newer: id }) }) }
        }),
      sessionSearchRaw: () => Effect.succeed({ sessions: [] }),
    }
    return { reader, pages }
  }

  it.effect("alone, and as one of several results in a <background-digest>, each citing the turn it came in", () =>
    Effect.gen(function* () {
      const turns = [
        { id: "msg_1", raw: turn("msg_1", letter("child-alone")) },
        { id: "msg_2", raw: turn("msg_2", { digest: ["msg_a", "msg_b", "msg_c"], results: [{ id: "msg_a", metadata: { source: "wake" } }, { id: "msg_b", metadata: letter("child-b") }, { id: "msg_c", metadata: letter("child-c") }] }) },
      ]
      const records = yield* logOf(readerOf(turns).reader, session)
      const text = checkpointOfLog({ session, turns: Result.succeed(turns.map((each) => ({ id: each.id, type: "synthetic", text: "" }))), records: Result.succeed(records), stored: [] })
      expect(saidUnder(text, SECTIONS.handed, session)).toEqual([
        { row: "subagent:child-alone", cites: ["msg_1"] },
        { row: "subagent:child-b", cites: ["msg_2"] },
        { row: "subagent:child-c", cites: ["msg_2"] },
      ])
    }),
  )

  it.effect("however long the session is: the read starts at the checkpoint before, so 40 turns after it cost one page behind 10 turns or 20,000", () =>
    Effect.gen(function* () {
      const costs = yield* Effect.forEach([10, 20_000], (before) =>
        Effect.gen(function* () {
          const turns = [
            ...Arr.makeBy(before, (index) => ({ id: "msg_old_" + index, raw: turn("msg_old_" + index, {}) })),
            { id: "msg_cut", raw: turn("msg_cut", {}) },
            ...Arr.makeBy(39, (index) => ({ id: "msg_new_" + index, raw: turn("msg_new_" + index, {}) })),
            { id: "msg_report", raw: turn("msg_report", letter("child-late")) },
          ]
          const { reader, pages } = readerOf(turns)
          const records = yield* logOf(reader, session, Option.some("msg_cut"))
          return { pages: pages.count, turns: records.map((each) => each.turn) }
        }),
      )
      expect(costs).toEqual([{ pages: 1, turns: ["msg_report"] }, { pages: 1, turns: ["msg_report"] }])
    }),
  )
})
