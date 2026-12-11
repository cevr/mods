// A subagent's question to its orchestrator and the orchestrator's answer, as
// both transcripts draw them, without rendering. The asker's transcript holds
// its `ask_orchestrator` call and the answer letter (a notice); the
// answerer's holds the question letter (a notice) and its `answer_subagent`
// call. Each question and each answer is one row, its words whole, hung
// from its glyph: who asks or answers on its first line, muted as a row's
// title (`? implementor asks  ▸`, `↳ answered implementor's q1  ▸`), then
// the question or the answer in the text colour (`<answer>  ≠ assumed`).
// Opened (a click, or All) a row shows what was asked under it: the
// question, its options, the assumption the asker proposes, and either that
// the asker is blocked waiting for the answer (its call waits on it) or
// whether the answer differs from the assumption. Only a differing answer's mark takes the warning tone.
import { Array as Arr, Equivalence, Match, Option, Schema } from "effect"
import { canonical, toolInput, toolOutput } from "./call.ts"
import type { Detail } from "./detail.ts"
import type { Run } from "./group.ts"
import { expand } from "./kernel.ts"
import type { Message, ToolPart } from "./session.ts"

const Choice = Schema.Struct({ label: Schema.String, description: Schema.optional(Schema.String) })
const Asked = Schema.Struct({ question: Schema.String, options: Schema.optional(Schema.Array(Choice)), assume: Schema.String })
const AskInput = Schema.Struct({ questions: Schema.Array(Asked) })
const AnswerInput = Schema.Struct({ answers: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })) })
const AnswerLetter = Schema.Struct({
  source: Schema.Literal("questions"),
  answers: Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String, answer: Schema.String, matches: Schema.Boolean })),
})
const QuestionLetter = Schema.Struct({
  source: Schema.Literal("questions"),
  asked: Schema.Struct({ asker: Schema.String, questions: Schema.Array(Schema.Struct({ ref: Schema.String, id: Schema.String, ...Asked.fields })) }),
})

/** What was asked: the question's id (`q1`), its words, its options and the assumption the asker proposes. */
export type Ask = {
  readonly id: string
  readonly question: string
  readonly options: ReadonlyArray<typeof Choice.Type>
  readonly assume: string
}

/**
 * Whether an answer says what the asker assumed: the questions mod's rule
 * (questions/question.ts `matches`), which the composition root hands in. The
 * asker's answer letter carries its verdict; the answerer's own call does not.
 */
export type Same = (answer: string, ask: Ask) => boolean

/** An answer, and whether it is what the asker assumed. */
export type Given = { readonly text: string; readonly same: boolean }

/** One row of an exchange in a transcript: what it says, and the message (and call, when a call draws it) it belongs to. */
export type ExchangeRow = {
  readonly kind: "question" | "answer"
  readonly messageID: string
  /** The call that draws the row; none for a row a notice carries. */
  readonly partID: Option.Option<string>
  /** Who asks or answers: `asked the orchestrator`, `implementor asks`, `answered implementor's q1`. */
  readonly who: string
  /** What was asked, when the transcript holds it. */
  readonly ask: Option.Option<Ask>
  readonly answer: Option.Option<Given>
}

const askOf = Schema.decodeUnknownOption(AskInput)
const answersOf = Schema.decodeUnknownOption(AnswerInput)
const answerLetterOf = Schema.decodeUnknownOption(AnswerLetter)
const questionLetterOf = Schema.decodeUnknownOption(QuestionLetter)

/** The ids an ask's receipt gives its questions, in order (`- q1: …`). */
const receiptIds = (part: ToolPart): string[] => Array.from(toolOutput(part).matchAll(/^- (q\d+): /gm), (match) => match.at(1) ?? "")

/** The key an ask's question goes by: the id its receipt gave it, else its place in the call. */
const keyOf = (call: ToolPart, ids: ReadonlyArray<string>, at: number) => Option.getOrElse(Arr.get(ids, at), () => `${call.id}:${at}`)

/** A call a step made, its tool, and the step's part it was made in: itself, or the kernel cell that made it. */
type Made = { readonly tool: string; readonly call: ToolPart; readonly in: string }

/** A message's calls in the order it made them, a kernel cell's among them. */
const made = (message: Message): Made[] => {
  if (message.type !== "assistant") return []
  return message.content
    .filter((part): part is ToolPart => part.type === "tool")
    .flatMap((part) => expand({ tool: canonical(part.name), part }, canonical).map((call) => ({ tool: call.tool, call: call.part, in: part.id })))
}

/** A message's calls of tool `name`. */
const calls = (message: Message, name: string): Made[] => made(message).filter((call) => call.tool === name)

/**
 * Whether a call draws question or answer rows: an `ask_orchestrator` call
 * that asks (one that only withdraws does not) or an `answer_subagent` call
 * that answers. Such a call stands in no group (group.ts).
 */
export function exchanges(part: ToolPart): boolean {
  const tool = canonical(part.name)
  if (tool === "ask_orchestrator") return Option.exists(askOf(toolInput(part)), (input) => input.questions.length > 0)
  if (tool === "answer_subagent") return Option.exists(answersOf(toolInput(part)), (input) => input.answers.length > 0)
  return false
}

/** An ask's question, its options listed even when it gave none. */
const askFrom = (id: string, question: typeof Asked.Type): Ask => ({ id, question: question.question, options: question.options ?? [], assume: question.assume })

/**
 * The question and answer rows of a transcript, in its order: the asker's
 * (its `ask_orchestrator` calls and the answer letters to them) and the
 * answerer's (the question letters and its `answer_subagent` calls). An answer
 * letter to a question the transcript did not put to its orchestrator (the
 * owner's answer) is no row of it.
 */
export function exchangeRows(messages: ReadonlyArray<Message>, same: Same): ExchangeRow[] {
  // The asker's questions, by id, and the answerer's, by ref.
  const asked = new Map<string, Ask>()
  const letters = new Map<string, { readonly asker: string; readonly ask: Ask }>()
  // The answers: the letters to the asker, by id, and the answerer's calls, by ref.
  const given = new Map<string, Given>()
  for (const message of messages) {
    for (const { call } of calls(message, "ask_orchestrator")) {
      const ids = receiptIds(call)
      Option.map(askOf(toolInput(call)), (input) => input.questions.forEach((question, at) => asked.set(keyOf(call, ids, at), askFrom(Option.getOrElse(Arr.get(ids, at), () => ""), question))))
    }
    if (message.type === "synthetic") {
      Option.map(questionLetterOf(message.metadata), (letter) =>
        letter.asked.questions.forEach((question) => letters.set(question.ref, { asker: letter.asked.asker, ask: askFrom(question.id, question) })),
      )
      Option.map(answerLetterOf(message.metadata), (letter) => letter.answers.forEach((answer) => given.set(answer.id, { text: answer.answer, same: answer.matches })))
    }
  }
  for (const message of messages)
    for (const { call } of calls(message, "answer_subagent"))
      Option.map(answersOf(toolInput(call)), (input) =>
        input.answers.forEach((answer) =>
          given.set(answer.id, { text: answer.text, same: Option.exists(Option.fromUndefinedOr(letters.get(answer.id)), ({ ask }) => same(answer.text, ask)) }),
        ),
      )
  const answerOf = (key: string) => Option.fromUndefinedOr(given.get(key))
  return messages.flatMap((message): ExchangeRow[] => {
    if (message.type === "synthetic") {
      const answers = Option.match(answerLetterOf(message.metadata), {
        onNone: () => [],
        onSome: (letter) =>
          letter.answers
            .filter((answer) => asked.has(answer.id))
            .map((answer): ExchangeRow => ({
              kind: "answer",
              messageID: message.id,
              partID: Option.none(),
              who: `the orchestrator answered ${answer.id}`,
              ask: Option.fromUndefinedOr(asked.get(answer.id)),
              answer: answerOf(answer.id),
            })),
      })
      const questions = Option.match(questionLetterOf(message.metadata), {
        onNone: () => [],
        onSome: (letter) =>
          letter.asked.questions.map((question): ExchangeRow => ({
            kind: "question",
            messageID: message.id,
            partID: Option.none(),
            who: `${askerName(letter.asked.asker)} asks`,
            ask: Option.some(askFrom(question.id, question)),
            answer: answerOf(question.ref),
          })),
      })
      return [...answers, ...questions]
    }
    return made(message).flatMap(({ tool, call, in: partID }): ExchangeRow[] => {
      if (tool === "ask_orchestrator") {
        const ids = receiptIds(call)
        return Option.match(askOf(toolInput(call)), {
          onNone: () => [],
          onSome: (input) =>
            input.questions.map((_, at): ExchangeRow => {
              const key = keyOf(call, ids, at)
              return { kind: "question", messageID: message.id, partID: Option.some(partID), who: "asked the orchestrator", ask: Option.fromUndefinedOr(asked.get(key)), answer: answerOf(key) }
            }),
        })
      }
      if (tool !== "answer_subagent") return []
      return Option.match(answersOf(toolInput(call)), {
        onNone: () => [],
        onSome: (input) =>
          input.answers.map((answer): ExchangeRow => {
            const letter = Option.fromUndefinedOr(letters.get(answer.id))
            const who = Option.match(letter, { onNone: () => `answered ${answer.id}`, onSome: ({ asker, ask }) => `answered ${asker}'s ${ask.id}` })
            return { kind: "answer", messageID: message.id, partID: Option.some(partID), who, ask: Option.map(letter, ({ ask }) => ask), answer: answerOf(answer.id) }
          }),
      })
    })
  })
}

/** The rows a message draws: a notice's (`partID` none), or one call's. */
export function exchangeRowsOf(messages: ReadonlyArray<Message>, same: Same, messageID: string, partID: Option.Option<string>): ExchangeRow[] {
  return exchangeRows(messages, same).filter((row) => row.messageID === messageID && Option.makeEquivalence(Equivalence.String)(row.partID, partID))
}

/**
 * Who asks, as a question row names them: the asker's description without its `(lane: …)` tail and without a
 * clause after a dash (` — …`), so the row's title is short and holds no path.
 */
export const askerName = (asker: string): string => {
  const bare = asker.replace(/\s*\(lane:[^)]*\)\s*$/, "")
  return (bare.split(/\s+[—–]\s+/)[0] ?? bare).trim()
}

/** The glyph a row hangs its lines from: `? ` a question, `↳ ` an answer. */
export const exchangeLead = (row: ExchangeRow): string =>
  Match.value(row.kind).pipe(Match.when("question", () => "? "), Match.orElse(() => "↳ "))

const SAME = "= as assumed"
const DIFFERS = "≠ differs from the assumption"
const DIFFERS_SHORT = "≠ assumed"
/** An unanswered question to the orchestrator: the asker's call waits on it, so the asker does not go on (an owner question's asker does, and no row here draws one). */
const WAITING = "waiting · the asker is blocked until it is answered"

/** A choice as the body lists it: its label, and what it means when it says. */
const choice = (option: Ask["options"][number]) =>
  Option.match(Option.fromUndefinedOr(option.description), { onNone: () => option.label, onSome: (description) => `${option.label} (${description})` })

/** Whether an answer is what the asker assumed, as a mark: short on the row's line, whole in its body. */
const mark = (given: Given, short: boolean): Run => {
  if (given.same) return { text: SAME, tone: "faint" }
  return { text: Match.value(short).pipe(Match.when(true, () => DIFFERS_SHORT), Match.orElse(() => DIFFERS)), tone: "warning" }
}

const RAIL: Run = { text: "│ ", tone: "faint" }

/** One line of a row's body: the rail, a label and its words. */
const bodyLine = (label: string, words: string): Run[] => [RAIL, { text: `${label}  `, tone: "faint" }, { text: words, tone: "muted" }]

/** What an ask's body shows of it: its options when it has any, and the assumption. */
const askLines = (ask: Ask): Run[][] => [
  ...Arr.match(ask.options, { onEmpty: () => [], onNonEmpty: (options) => [bodyLine("options", options.map(choice).join(" · "))] }),
  bodyLine("assumes", ask.assume),
]

/**
 * A row's lines at a level, hung from its glyph (`exchangeLead`): who asks
 * or answers and the fold mark, then its words whole (a question its
 * question, an answer its answer and, when the question is known, a short
 * mark of whether it is what the asker assumed), and opened (at All, or by a
 * click) its body under them. A question's body: its options, the assumption,
 * then the answer and its mark, or that the asker is blocked waiting for
 * it. An answer's: the question, its options, the assumption and the
 * mark.
 */
export function exchangeLines(row: ExchangeRow, detail: Detail, clicked = false): Run[][] {
  const open = detail === "all" || clicked
  const fold: Run = { text: Match.value(open).pipe(Match.when(true, () => "  ▾"), Match.orElse(() => "  ▸")), tone: "faint" }
  const asks = Option.toArray(row.ask)
  const known = Option.flatMap(row.answer, (given) => Option.as(row.ask, given))
  // Who asks or answers on a line of its own, muted as a row's title, with the fold mark.
  const title: Run[] = [{ text: row.who, tone: "muted" }, fold]
  if (row.kind === "question") {
    const said = asks.map((ask): Run[] => [{ text: ask.question, tone: "base" }])
    if (!open) return [title, ...said]
    const outcome = Option.match(row.answer, {
      onNone: () => [RAIL, { text: WAITING, tone: "muted" } satisfies Run],
      onSome: (given) => [...bodyLine("answered", given.text), { text: "  ", tone: "faint" } satisfies Run, mark(given, false)],
    })
    return [title, ...said, ...asks.flatMap(askLines), outcome]
  }
  const said = Option.toArray(row.answer).map((given): Run[] => [
    { text: given.text, tone: "base" },
    ...Option.toArray(known).flatMap((each): Run[] => [{ text: "  ", tone: "faint" }, mark(each, true)]),
  ])
  if (!open) return [title, ...said]
  return [
    title,
    ...said,
    ...asks.flatMap((ask) => [bodyLine("Q", ask.question), ...askLines(ask)]),
    ...Option.toArray(known).map((given) => [RAIL, mark(given, false)]),
  ]
}
