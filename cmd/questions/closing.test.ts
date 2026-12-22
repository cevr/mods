// The law of a question that names a commitment, at the questions' decider: only a pick of an option marked `closes`
// keeps an answer that closes it, words typed never do, and the two fields come together or the question is refused.
import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { fold } from "../../decider/decider.ts"
import * as Story from "../../decider/story.ts"
import { AnswerQuestions, Ask, Delivered, EMPTY, InvalidQuestion, Questions, type Sheet } from "@dotfiles/opencode-questions/question"

const AT = Date.parse("2026-11-05T15:00:00Z")
const story = Story.make(Questions)
const ask = (questions: Ask["questions"]) => Ask.make({ sessionID: "ses_a", questions, withdraw: [] })

const DROP = { question: "Still wanted?", commitment: " dock-row ", options: [{ label: "Drop it", closes: true }, { label: "Keep it", closes: false }], assume: "Keep it" }
const PICKED = { closes: true } as const
for (const { given, kept, closes } of [
  { given: { answer: "Drop it", picked: 0 }, kept: "Drop it", closes: PICKED },
  { given: { answer: "Drop it (note: thanks)", picked: 0 }, kept: "Drop it (note: thanks)", closes: PICKED },
  { given: { answer: "Keep it", picked: 1 }, kept: "Keep it", closes: {} },
  { given: { answer: "Drop it" }, kept: "Drop it", closes: {} },
  { given: { answer: "Drop it", picked: 7 }, kept: "Drop it", closes: {} },
  { given: { answer: "Drop it", picked: Number.NaN }, kept: "Drop it", closes: {} },
  { given: { answer: "for now", picked: 0, keep: true }, kept: "Keep it (note: for now)", closes: {} },
])
  it.effect(`a question that names a commitment closes it only by a pick of the option marked for it: ${kept}, picked ${given.picked}`, () =>
    Effect.gen(function* () {
      let sheet: Sheet = EMPTY
      for (const command of [ask([DROP]), AnswerQuestions.make({ answers: [{ id: "q1", ...given }], delivery: "msg_1" }), Delivered.make({ delivery: "msg_1" })])
        sheet = fold(Questions, yield* Questions.decide(sheet, command, AT), sheet)
      expect(sheet.kept).toEqual([{ id: "q1", question: "Still wanted?", answer: kept, at: AT, commitment: "dock-row", ...closes }])
    }),
  )

it.effect("a commitment with no closing option, or a closing option with no commitment, is refused", () =>
  story(
    Story.when(ask([{ question: "Still wanted?", commitment: "dock-row", options: [{ label: "Drop it" }], assume: "no" }])),
    Story.rejected(new InvalidQuestion({ index: 1, reason: "it names a commitment and no option closes it: put closes: true on the option that does (an answer the user types never closes one)" })),
    Story.when(ask([{ question: "Still wanted?", options: [{ label: "Drop it", closes: true }], assume: "no" }])),
    Story.rejected(new InvalidQuestion({ index: 1, reason: "an option closes a commitment the question does not name: put its id in commitment" })),
  ),
)
