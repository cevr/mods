// The owner's answer to a background question as its own row with a reply header (answer.ts), counted in no
// activity row (notices.ts), an ask as a typed prompt is (ask.ts), and the turn it wakes (pending.ts).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { isOwnerAnswer, letterAnswers, ownerAnswers, replyHeader, replyOpened } from "./answer.ts"
import { governingAsk, isAsk, pinnedAsk, promptOf, EMPTY_INDEX, withLoaded, withPage } from "./ask.ts"
import { activityWords, noticeFold, noticeRun } from "./notices.ts"
import { loader } from "./pending.ts"
import type { Fields, Message, Part, SyntheticMessage } from "./session.ts"

let made = 0
const at = () => ++made
const PORT = { id: "q1", question: "Which port should the dev server use for the preview build on the box?", assume: "8080", answer: "3000", matches: false }
const FLAG = { id: "q2", question: "Keep the --legacy flag?", assume: "yes", answer: "yes", matches: true }
/** A notice as the questions mod delivers it (its letterOf), the metadata as stored. */
const letter = (metadata: Fields, description = "answered q1 · 3000 · ≠ differs from the assumption"): SyntheticMessage => {
  const time = at()
  return { id: `msg_${time}`, type: "synthetic", time: { created: time }, text: "Answer to your background question q1 (asked …):", description, metadata }
}
const answered = (...answers: ReadonlyArray<Fields>) => letter({ source: "questions", answers })
const user = (text: string): Message => {
  const time = at()
  return { id: `msg_${time}`, type: "user", time: { created: time }, text }
}
const step = (...content: ReadonlyArray<Part>): Message => {
  const time = at()
  return { id: `msg_${time}`, type: "assistant", time: { created: time }, content }
}
const asked = (tool: string, questions: ReadonlyArray<Fields>): Part => ({
  type: "tool",
  id: `call_${at()}`,
  name: tool,
  state: { status: "completed", input: { questions }, content: [] },
  time: { created: 1 },
})
const shell: Part = { type: "tool", id: "call_sh", name: "shell", state: { status: "completed", input: {}, content: [] }, time: { created: 1 } }
const handles = () => letter({ source: "handles", handles: [], more: 0 }, "1 handle settled")

describe("the owner's answer to a background question", () => {
  test("is told from every other questions notice by its stored metadata", () => {
    expect(letterAnswers(answered(PORT)).map((each) => [each.id, each.answer])).toEqual([["q1", "3000"]])
    // The root's notice of a subagent's answered question, an orchestrator's answer, a withdrawal, dismissals alone.
    expect(letterAnswers(letter({ source: "questions", answers: [PORT], notice: { sessionID: "ses_child", asker: "worker" } }))).toEqual([])
    expect(letterAnswers(answered({ ...PORT, to: "ses_root" }))).toEqual([])
    expect(letterAnswers(letter({ source: "questions", withdrawn: { sessionID: "s", asker: "w", ref: "s:q1", reason: "withdrawn" } }, "question withdrew · w · s:q1"))).toEqual([])
    expect(letterAnswers(letter({ source: "questions", dismissed: ["q1"], answers: [] }, " · q1 dismissed"))).toEqual([])
    expect(letterAnswers(user("3000"))).toEqual([])
  })

  test("an old letter whose question the transcript shows asked of the orchestrator stays a notice; the owner's gets the call's choices", () => {
    const old = answered(PORT)
    const toOrchestrator = [step(asked("ask_orchestrator", [{ question: PORT.question, assume: "8080" }])), old]
    expect(isOwnerAnswer(toOrchestrator, old)).toBe(false)
    const toOwner = [step(asked("ask_user_async", [{ question: PORT.question, options: [{ label: "8080" }, { label: "3000" }], assume: "8080" }])), old]
    expect(ownerAnswers(toOwner, old).map((each) => each.options.map((choice) => choice.label))).toEqual([["8080", "3000"]])
    // The letter's own choices win; with no asking call in the window it is still the owner's, with none.
    expect(ownerAnswers([old], answered({ ...PORT, options: [{ label: "a" }] }))[0]?.options).toEqual([{ label: "a" }])
    expect(ownerAnswers([old], old)[0]?.options).toEqual([])
  })

  test("its reply header is one line, the question cut with an ellipsis at the width, and says when the answer differs", () => {
    const [port] = letterAnswers(answered(PORT))
    expect(replyHeader(port!, 120)).toBe(`╭─ q1 · differs · ${PORT.question}`)
    expect(replyHeader(port!, 37)).toBe("╭─ q1 · differs · Which port should…")
    expect([...replyHeader(port!, 37)].length).toBeLessThanOrEqual(37)
    const [flag] = letterAnswers(answered(FLAG))
    expect(replyHeader(flag!, 37)).toBe("╭─ q2 · Keep the --legacy flag?")
    // Opened: the whole question, the choices it offered, and the assumption.
    expect(replyOpened({ ...port!, options: [{ label: "8080" }, { label: "3000" }] })).toEqual([
      "╭─ q1 · differs",
      PORT.question,
      "options: 8080 · 3000",
      "assumed: 8080",
    ])
    expect(replyOpened(flag!)).toEqual(["╭─ q2", "Keep the --legacy flag?", "assumed: yes"])
  })

  test("two answers arriving together are two answers of one row, each with its own question", () => {
    expect(letterAnswers(answered(PORT, FLAG)).map((each) => replyHeader(each, 37))).toEqual(["╭─ q1 · differs · Which port should…", "╭─ q2 · Keep the --legacy flag?"])
  })
})

describe("in the activity row and the notice runs", () => {
  test("it counts in no activity row; a subagent's answered question still counts as one question", () => {
    expect(Option.isNone(activityWords(answered(PORT)))).toBe(true)
    const root = letter({ source: "questions", answers: [PORT], notice: { sessionID: "ses_child", asker: "worker" } })
    expect(activityWords(root)).toEqual(Option.some([{ one: "question", other: "questions", count: 1 }]))
    expect(activityWords(answered({ ...PORT, to: "ses_root" }))).toEqual(Option.some([{ one: "question", other: "questions", count: 1 }]))
  })

  test("stepping along a run of notices stops at it as at a prompt: it is no member, and the runs either side are two", () => {
    const before = handles()
    const answer = answered(PORT)
    const after = handles()
    const messages = [before, answer, after]
    expect(noticeRun(messages, before.id).map((each) => each.id)).toEqual([before.id])
    expect(noticeRun(messages, answer.id)).toEqual([])
    expect(Option.isNone(noticeFold(messages, answer.id))).toBe(true)
    expect(noticeRun(messages, after.id).map((each) => each.id)).toEqual([after.id])
    // A typed prompt in its place splits the run the same way.
    const typed = [before, user("3000"), after]
    expect(noticeRun(typed, before.id).map((each) => each.id)).toEqual([before.id])
  })
})

describe("as an ask", () => {
  test("it is an ask as a typed prompt is; an orchestrator's answer is not", () => {
    expect(isAsk(answered(PORT))).toBe(true)
    expect(isAsk(answered({ ...PORT, to: "ses_root" }))).toBe(false)
    expect(isAsk(letter({ source: "questions", answers: [PORT], notice: { sessionID: "c", asker: "w" } }))).toBe(false)
  })

  test("scrolled below it, it is the pin with its reply header; a later typed prompt takes the pin over", () => {
    const first = user("ship the preview")
    const answer = answered(PORT)
    const work = step(shell)
    const later = user("now the docs")
    const more = step(shell)
    const messages = [first, step(asked("ask_user_async", [{ question: PORT.question, assume: "8080" }])), answer, work, later, more]
    const below = [
      { messageID: answer.id, row: -6 },
      { messageID: work.id, row: -2 },
      { messageID: later.id, row: 8 },
    ]
    expect(governingAsk(messages, below)?.id).toBe(answer.id)
    expect(pinnedAsk(messages, below, EMPTY_INDEX)).toEqual({
      ask: Option.some({ id: answer.id, time: answer.time.created, text: "3000", reply: { id: "q1", question: PORT.question, matches: false } }),
      wants: false,
    })
    const past = [
      { messageID: later.id, row: -3 },
      { messageID: more.id, row: -1 },
    ]
    expect(pinnedAsk(messages, past, EMPTY_INDEX)).toEqual({ ask: Option.some({ id: later.id, time: later.time.created, text: "now the docs" }), wants: false })
  })

  test("with the top row inside a letter of two answers, the pin is its first answer, scrolled out above; past it, its last", () => {
    const answer = answered(PORT, FLAG)
    const reply = step(shell)
    const messages = [user("ship it"), answer, reply]
    const inside = [
      { messageID: answer.id, row: -2 },
      { messageID: reply.id, row: 4 },
    ]
    expect(pinnedAsk(messages, inside, EMPTY_INDEX).ask).toEqual(
      Option.some({ id: answer.id, time: answer.time.created, text: "3000", reply: { id: "q1", question: PORT.question, matches: false } }),
    )
    const past = [
      { messageID: answer.id, row: -8 },
      { messageID: reply.id, row: -1 },
    ]
    expect(pinnedAsk(messages, past, EMPTY_INDEX).ask).toEqual(Option.some({ id: answer.id, time: answer.time.created, text: "yes", reply: { id: "q2", question: FLAG.question, matches: true } }))
  })

  test("the side channel keeps it with its reply, so the pin holds it once the window moves on", () => {
    const answer = { ...answered(PORT, FLAG), time: { created: 50 } }
    expect(promptOf(answer)).toEqual(Option.some({ id: answer.id, time: 50, text: "yes", reply: { id: "q2", question: FLAG.question, matches: true } }))
    const index = withLoaded(withPage(EMPTY_INDEX, [], Option.none()), [answer])
    expect(index.prompts.map((each) => each.id)).toEqual([answer.id])
    const window = [step(shell)]
    expect(pinnedAsk(window, [{ messageID: window[0]!.id, row: -1 }], index).ask).toEqual(
      Option.some({ id: answer.id, time: answer.time.created, text: "yes", reply: { id: "q2", question: FLAG.question, matches: true } }),
    )
  })

  test("the loader of the turn it wakes counts from it, as from a prompt", () => {
    const answer = answered(PORT)
    expect(loader([answer], [])?.since).toBe(answer.time.created)
  })
})
