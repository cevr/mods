// The owner's answer to a background question (the questions mod's answer
// letter, mods/questions/reply.ts `letterOf`) as the transcript shows it: a
// row of its own drawn as the owner's typed prompt is, with a reply header
// above it that quotes the question it answers, as a chat app quotes the
// message a reply answers. Derived from the stored notice alone: its
// metadata's `answers`, and, for a letter written before it said so, the
// call in the transcript that asked the question. Only the owner's answers
// qualify: the root's notice that a subagent's question was answered
// (`notice`), an orchestrator's answer to its subagent (an answer whose
// question was put to a session, `to`, or asked with `ask_orchestrator`),
// a withdrawn question's notice and a letter of dismissals alone stay
// notices.
import { fit } from "@dotfiles/opencode-subagents/line"
import { Array as Arr, Option, Predicate, Schema } from "effect"
import { canonical } from "./call.ts"


/** One answer the owner gave, with the question it answers. */
export type OwnerAnswer = {
  readonly id: string
  readonly question: string
  readonly options: ReadonlyArray<Choice>
  readonly assume: string
  readonly answer: string
  /** Whether the answer is what the asker assumed. */
  readonly matches: boolean
}

/** The fields of a transcript message the derivation reads; the host's messages carry them as they are. */
export type Letterlike = { readonly id: string; readonly type: string; readonly metadata?: unknown; readonly content?: unknown }

const ChoiceSchema = Schema.Struct({ label: Schema.String, description: Schema.optional(Schema.String) })
/** A choice the question offered. */
export type Choice = typeof ChoiceSchema.Type
const AnswerSchema = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  options: Schema.optional(Schema.Array(ChoiceSchema)),
  assume: Schema.String,
  answer: Schema.String,
  matches: Schema.Boolean,
  to: Schema.optional(Schema.String),
})
const LetterSchema = Schema.Struct({
  source: Schema.Literal("questions"),
  notice: Schema.optional(Schema.Unknown),
  answers: Schema.Array(AnswerSchema),
})
const letterOf = Schema.decodeUnknownOption(LetterSchema)

const AskCall = Schema.Struct({
  type: Schema.Literal("tool"),
  name: Schema.String,
  state: Schema.Struct({
    input: Schema.Struct({
      questions: Schema.Array(Schema.Struct({ question: Schema.String, options: Schema.optional(Schema.Array(ChoiceSchema)) })),
    }),
  }),
})
const askCallOf = Schema.decodeUnknownOption(AskCall)
const partsOf = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal("assistant"), content: Schema.Array(Schema.Unknown) }))

/** The tools that ask in the background: the owner, or the orchestrator. */
const OWNER_ASK = "ask_user_async"
const ORCHESTRATOR_ASK = "ask_orchestrator"

/**
 * The owner's answers a message carries, by its metadata alone, in the order given; empty for any other message: a
 * notice to the root of a subagent's answered questions, a letter whose questions were put to a session (an
 * orchestrator answered them), a letter of dismissals alone, a withdrawn question's notice.
 */
export function letterAnswers(message: Letterlike): ReadonlyArray<OwnerAnswer> {
  if (message.type !== "synthetic") return []
  return Option.getOrElse(
    Option.map(
      Option.filter(letterOf(message.metadata), (letter) => Predicate.isUndefined(letter.notice) && letter.answers.every((each) => Predicate.isUndefined(each.to))),
      (letter) =>
        letter.answers.map(
          (each): OwnerAnswer => ({ id: each.id, question: each.question, options: each.options ?? [], assume: each.assume, answer: each.answer, matches: each.matches }),
        ),
    ),
    (): ReadonlyArray<OwnerAnswer> => [],
  )
}

/** The newest call in `messages` that asked `question` in the background: its canonical tool and the choices it gave. */
function askingCall(messages: ReadonlyArray<Letterlike>, question: string) {
  return Arr.findLast(
    messages.flatMap((message) => Option.getOrElse(Option.map(partsOf(message), (step) => step.content), () => [])),
    (part) => Option.exists(askCallOf(part), (call) => call.state.input.questions.some((each) => each.question === question)),
  ).pipe(
    Option.flatMap(askCallOf),
    Option.map((call) => ({
      tool: canonical(call.name),
      options: Option.getOrElse(
        Option.flatMap(Arr.findFirst(call.state.input.questions, (each) => each.question === question), (each) => Option.fromUndefinedOr(each.options)),
        (): ReadonlyArray<Choice> => [],
      ),
    })),
  )
}

/**
 * The owner's answers message `messages` holds as `message` carries them (`letterAnswers`), read against the
 * transcript: none when a question was asked with `ask_orchestrator` (a letter from before the questions mod named
 * whom it was put to), and each answer's choices from the call that asked it when the letter did not keep them.
 */
export function ownerAnswers(messages: ReadonlyArray<Letterlike>, message: Letterlike): ReadonlyArray<OwnerAnswer> {
  const answers = letterAnswers(message)
  if (answers.length === 0) return []
  const calls = answers.map((each) => askingCall(messages, each.question))
  if (calls.some((call) => Option.exists(call, (found) => found.tool === ORCHESTRATOR_ASK))) return []
  // The letter's own choices win; else the choices of the call that asked the owner.
  const asked = (at: number): ReadonlyArray<Choice> =>
    Option.getOrElse(
      Option.map(
        Option.filter(Option.flatten(Option.fromUndefinedOr(calls[at])), (call) => call.tool === OWNER_ASK),
        (call) => call.options,
      ),
      (): ReadonlyArray<Choice> => [],
    )
  return answers.map((each, at): OwnerAnswer => ({ ...each, options: Arr.match(each.options, { onEmpty: () => asked(at), onNonEmpty: (own) => own }) }))
}

/** Whether `message` is a letter of the owner's answers (`ownerAnswers`): an ask, as the owner's typed prompt is. */
export function isOwnerAnswer(messages: ReadonlyArray<Letterlike>, message: Letterlike): boolean {
  return ownerAnswers(messages, message).length > 0
}

/** The glyph a reply header starts with: the line a chat app draws from a reply up to the message it answers. */
export const REPLY_GLYPH = "╭─"

/** The word the header adds when the answer differs from what the asker assumed. */
export const DIFFERS = "differs"

const flat = (text: string) => text.replace(/\s+/g, " ").trim()

/** The header's words before the question: the glyph, the question's id, and `differs` when the answer differs. */
export function replyLead(answer: Pick<OwnerAnswer, "id" | "matches">): string {
  return [REPLY_GLYPH, [answer.id, ...Arr.filter([DIFFERS], () => !answer.matches)].join(" · ")].join(" ")
}

/** The reply header closed: one line of at most `width` columns, the question cut with an ellipsis where it ends. */
export function replyHeader(answer: Pick<OwnerAnswer, "id" | "matches" | "question">, width: number): string {
  return fit(`${replyLead(answer)} · ${flat(answer.question)}`, width)
}

/**
 * The reply header opened: its lead, then the question whole, the choices it offered, and what the asker assumed,
 * one item a line (each wraps under itself).
 */
export function replyOpened(answer: Pick<OwnerAnswer, "id" | "matches" | "question" | "options" | "assume">): ReadonlyArray<string> {
  return [
    replyLead(answer),
    flat(answer.question),
    ...Arr.filter([`options: ${answer.options.map((choice) => choice.label).join(" · ")}`], () => answer.options.length > 0),
    `assumed: ${flat(answer.assume)}`,
  ]
}
