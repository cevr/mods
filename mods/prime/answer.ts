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
//
// The transcript is read once, not per question: each part, each message and
// each transcript keeps what was found in it (keep.ts `kept`) until
// the host's store changes a field that finding read. So a part is decoded
// once per version of it, a new asking call reaches the letters it is for
// whichever arrived first, and a row that asks for its answers walks nothing.
import { fit } from "@dotfiles/opencode-subagents/line"
import { Array as Arr, Equal, Option, Predicate, Schema } from "effect"
import { canonical } from "./call.ts"
import { keepOf, kept, sameItems, type Keep } from "./keep.ts"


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

/** The tools that ask in the background: the owner, or the orchestrator. */
const OWNER_ASK = "ask_user_async"
const ORCHESTRATOR_ASK = "ask_orchestrator"

const NO_ANSWERS: ReadonlyArray<OwnerAnswer> = []

const ownIn = (message: Letterlike): ReadonlyArray<OwnerAnswer> =>
  Option.match(
    Option.filter(letterOf(message.metadata), (letter) => Predicate.isUndefined(letter.notice) && letter.answers.every((each) => Predicate.isUndefined(each.to))),
    {
      onNone: () => NO_ANSWERS,
      onSome: (letter) =>
        letter.answers.map(
          (each): OwnerAnswer => ({ id: each.id, question: each.question, options: each.options ?? [], assume: each.assume, answer: each.answer, matches: each.matches }),
        ),
    },
  )

/**
 * The owner's answers a message carries, by its metadata alone, in the order given; empty for any other message: a
 * notice to the root of a subagent's answered questions, a letter whose questions were put to a session (an
 * orchestrator answered them), a letter of dismissals alone, a withdrawn question's notice.
 */
export function letterAnswers(message: Letterlike): ReadonlyArray<OwnerAnswer> {
  if (message.type !== "synthetic") return NO_ANSWERS
  return ownIn(message)
}

const keptLetter = kept(ownIn, Equal.equals)
/** `letterAnswers` of a message a transcript holds, kept as that transcript is. */
const letterIn = (message: Letterlike, keep: Keep): ReadonlyArray<OwnerAnswer> => {
  if (message.type !== "synthetic") return NO_ANSWERS
  return keptLetter(message, keep)
}

/** A question an asking call put: the call's canonical tool and the choices it gave. */
type Asked = readonly [question: string, by: { readonly tool: string; readonly options: ReadonlyArray<Choice> }]
const NO_ASKED: ReadonlyArray<Asked> = []

/** The questions a call put, its first of two alike last, so the one that is set last is the one it means. */
const askedByCall = kept<object, ReadonlyArray<Asked>>((part) => {
  // Only a call whose input holds questions is decoded, so no other part, nor one whose input still streams, costs one.
  if (!Predicate.hasProperty(part, "state") || !Predicate.hasProperty(part.state, "input") || !Predicate.hasProperty(part.state.input, "questions")) return NO_ASKED
  return Option.match(askCallOf(part), {
    onNone: () => NO_ASKED,
    onSome: (call) =>
      call.state.input.questions.map((each): Asked => [each.question, { tool: canonical(call.name), options: each.options ?? [] }]).toReversed(),
  })
}, Equal.equals)

/** The questions a step's calls put, oldest first. */
const askedByStep = kept((message: Letterlike, keep): ReadonlyArray<Asked> => {
  if (!Array.isArray(message.content)) return NO_ASKED
  return message.content.flatMap((part): ReadonlyArray<Asked> => {
    if (!Predicate.hasProperty(part, "type") || part.type !== "tool") return NO_ASKED
    return askedByCall(part, keep)
  })
}, sameItems)

const sameEntries = <K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>) => a.size === b.size && [...a].every(([key, value]) => b.has(key) && Equal.equals(value, b.get(key)))

/** Each question a transcript's calls asked in the background, with the newest call that asked it. */
const askedIn = kept(
  (messages: ReadonlyArray<Letterlike>, keep): ReadonlyMap<string, Asked[1]> =>
    new Map(
      messages.flatMap((message) => {
        if (message.type !== "assistant") return NO_ASKED
        return askedByStep(message, keep)
      }),
    ),
  sameEntries,
)

/** A letter's own answers read against the transcript's asking calls (`ownerAnswers`). */
const answersAgainst = (asked: ReadonlyMap<string, Asked[1]>, answers: ReadonlyArray<OwnerAnswer>): ReadonlyArray<OwnerAnswer> => {
  const calls = answers.map((each) => Option.fromUndefinedOr(asked.get(each.question)))
  if (calls.some((call) => Option.exists(call, (found) => found.tool === ORCHESTRATOR_ASK))) return NO_ANSWERS
  // The letter's own choices win; else the choices of the call that asked the owner.
  return Arr.zipWith(answers, calls, (each, call): OwnerAnswer => ({
    ...each,
    options: Arr.match(each.options, {
      onEmpty: () => Option.match(Option.filter(call, (found) => found.tool === OWNER_ASK), { onNone: () => [], onSome: (found) => found.options }),
      onNonEmpty: (own) => own,
    }),
  }))
}

/** The answers of each letter a transcript holds, by the letter. */
const answersIn = kept(
  (messages: ReadonlyArray<Letterlike>, keep): ReadonlyMap<Letterlike, ReadonlyArray<OwnerAnswer>> => {
    const asked = askedIn(messages, keep)
    return new Map(
      messages.flatMap((message) => {
        const own = letterIn(message, keep)
        if (own.length === 0) return []
        return [[message, answersAgainst(asked, own)] as const]
      }),
    )
  },
  sameEntries,
)

/**
 * The owner's answers message `messages` holds as `message` carries them (`letterAnswers`), read against the
 * transcript: none when a question was asked with `ask_orchestrator` (a letter from before the questions mod named
 * whom it was put to), and each answer's choices from the call that asked it when the letter did not keep them.
 */
export function ownerAnswers(messages: ReadonlyArray<Letterlike>, message: Letterlike): ReadonlyArray<OwnerAnswer> {
  const keep = keepOf(messages)
  const own = letterIn(message, keep)
  if (own.length === 0) return NO_ANSWERS
  return Option.getOrElse(Option.fromUndefinedOr(answersIn(messages, keep).get(message)), () => answersAgainst(askedIn(messages, keep), own))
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
