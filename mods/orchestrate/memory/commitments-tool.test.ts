// The commitments handler over a memory record: a field its verb does not use is ignored and named in the answer; a
// missing source_ref of an owner add is the session's newest user turn; a value that would
// change meaning (an id the record does not hold, a reason_class it does not know) is still refused.
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { answerOf, type CommitmentsInput, CommitmentsInput as CommitmentsSchema, type MessageSeen, type Reads, userTurnOf } from "../commitments-tool.ts"
import type { Actor } from "../record.ts"
import { Evidence } from "../service.ts"
import * as MemoryRecord from "./record.ts"

const T0 = Date.parse("2026-11-22T10:00:00.000Z")
const ROOT: Actor = { id: "ses_root", role: "root" }

const EVIDENCE = Layer.succeed(Evidence, Evidence.of({ receipt: () => Effect.die("no receipt in these calls"), document: () => Effect.die("no document in these calls") }))
const readsOf = (messages: ReadonlyArray<MessageSeen>): Reads => ({
  facts: () => Effect.succeed({ now: T0, onMain: new Set(), gone: new Set() }),
  register: () => Effect.die("no import in these calls"),
  checkout: "/nonexistent/commitments-probe",
  question: () => Effect.succeed(Option.none()),
  turn: (ref) => Effect.succeed(userTurnOf(messages, ROOT.id, ref)),
})

/** Each call's answer (ok) or refusal, in order, on one fresh record. */
const calls = (inputs: ReadonlyArray<CommitmentsInput>, messages: ReadonlyArray<MessageSeen> = []) =>
  Effect.forEach(inputs, (input, at) =>
    Effect.map(Effect.exit(answerOf(input, ROOT, T0 + at * 1000, readsOf(messages))), (exit) =>
      Exit.match(exit, { onSuccess: (text) => ({ ok: true, text: String(text) }), onFailure: () => ({ ok: false, text: String(Option.getOrElse(Exit.findErrorOption(exit), () => "")) }) }),
    ),
  ).pipe(Effect.provide(Layer.merge(MemoryRecord.layer, EVIDENCE)))

const parts = (ids: ReadonlyArray<string>) => ids.map((id) => ({ id, title: `the ${id} part` }))
const OWNED: ReadonlyArray<CommitmentsInput> = [
  { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: parts(["a1"]) },
  { action: "assign", id: "a1", owner_lane: "lane-a" },
]
const message = (id: string, type: MessageSeen["type"] = "user"): MessageSeen => ({ id, type, text: `his words in ${id}`, at: T0 })

describe("harmless extras", () => {
  it.effect("a field the verb does not use (order with why) is ignored: the call succeeds and its answer names the field", () =>
    Effect.gen(function* () {
      const answers = yield* calls([...OWNED, { action: "order", owner_lane: "lane-a", ids: ["a1"], why: "start it" }])
      expect(answers.map((each) => each.ok)).toEqual([true, true, true])
      expect(answers[2]?.text).toContain("ignored why")
      expect(answers[2]?.text).not.toContain("start it")
    }),
  )

  it.effect("a field that would change meaning is still refused: an id the record does not hold, a reason_class it does not know", () =>
    Effect.gen(function* () {
      const answers = yield* calls([...OWNED, { action: "order", owner_lane: "lane-a", ids: ["no-such-id"], why: "start it" }])
      expect(answers.map((each) => each.ok)).toEqual([true, true, false])
      const decide = { action: "decide", id: "a1", why: "the work is done", reason_class: "because-i-said-so", referent: { kind: "invariant", id: "one-writer" } }
      expect(Exit.isFailure(Schema.decodeUnknownExit(CommitmentsSchema)(decide))).toBe(true)
    }),
  )

  it.effect("a missing source_ref is the session's newest user turn; with no user turn, or for a plan's add, the field is refused", () =>
    Effect.gen(function* () {
      const add: CommitmentsInput = { action: "add", source_kind: "owner-ask", parts: parts(["o1"]) }
      const one = yield* calls([add], [message("msg_1"), message("msg_2", "synthetic"), message("msg_3", "assistant")])
      expect(one.map((each) => each.ok)).toEqual([true])
      expect(one[0]?.text).toContain("source_ref ses_root/msg_1")
      const newest = yield* calls([add], [message("msg_1"), message("msg_2")])
      expect(newest[0]?.text).toContain("source_ref ses_root/msg_2")
      const refused = (answers: ReadonlyArray<{ readonly ok: boolean; readonly text: string }>) => expect(answers.map((each) => [each.ok, each.text.split(" Field: ")[0]])).toEqual([[false, "commitments: add needs source_ref."]])
      refused(yield* calls([add], []))
      refused(yield* calls([{ ...add, source_kind: "plan-part" }], [message("msg_1")]))
    }),
  )
})
