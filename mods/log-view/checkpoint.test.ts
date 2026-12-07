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
