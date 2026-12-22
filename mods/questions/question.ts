// The Questions aggregate: one session's background questions, the sheet the
// `ask_user_async` tool writes and the /answer pane reads. A question opens
// with the assumption the agent works on until an answer comes; it closes when
// the agent withdraws it, asks it again (superseded), asks past the cap
// (dropped), the user dismisses it, or its answer was delivered. The answers
// of one submit are recorded on their rows at once, all with the id of the one
// message that carries them, before it is sent, so a send that stopped short
// goes again under the same id and the session reads it once. A submit may
// dismiss questions too: with no answer beside them they close at once and
// nothing is sent (the assumption already stands); beside answers they ride
// in the same message, named as dismissed, and close when it is delivered.
// Also the questions' RPC, which the TUI reads.
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect"
import type { Decider } from "@dotfiles/decider/decider"
import { Ancestry } from "./ancestry.ts"
import { type Ask as OwedAsk, Closing, closes, owedOf } from "@dotfiles/decider/owed"

/** One choice the agent offers. */
export const Choice = Schema.Struct({
  label: Schema.String.annotate({ description: "The choice, as the user picks it (1-5 words)" }),
  description: Schema.optional(Schema.String).annotate({ description: "What the choice means, if the label does not say" }),
  closes: Schema.optional(Schema.Boolean).annotate({ description: "true on a choice that closes the question's commitment: the user picking it is what lets that commitment close" }),
})
export type Choice = typeof Choice.Type

/**
 * A question another plugin asked on the owner's behalf, by its own `key`
 * (the pool's hold): its answer is not a message to the session but waits on
 * the row for that plugin to read (`asked`) and settle (`withdrawFor`).
 */
export const From = Schema.Struct({ plugin: Schema.String, key: Schema.String })
export type From = typeof From.Type

/** An open question as the sheet keeps it and the tray and pane read it. */
export const Question = Schema.Struct({
  /** `q<n>`, unique within its session. */
  id: Schema.String,
  /** The session that asked; its answer goes there. */
  sessionID: Schema.String,
  question: Schema.String,
  header: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Choice)),
  /** The commitment the question asks to close, by its id: only a pick of an option marked `closes` closes it. */
  commitment: Schema.optional(Schema.String),
  /** What the agent does until an answer arrives. */
  assume: Schema.String,
  /** Epoch ms. */
  askedAt: Schema.Number,
  /** The plugin that asked, when a plugin did; the agent's own questions have none. */
  from: Schema.optional(From),
  /**
   * The session the question is put to (a subagent's orchestrator), which answers it in the owner's place; none: the
   * owner's. Set when it is asked, never changed; a sheet stored before routing has none, so its questions stay the owner's.
   */
  to: Schema.optional(Schema.String),
  /** Where its asker stood in its tree when it asked, for a question put to a session (the root of the tree): ancestry.ts. */
  ancestry: Schema.optional(Ancestry),
  /**
   * Epoch ms: when it was last put to the owner. A sheet stored before re-asking has none: it was last asked at
   * `askedAt` (`lastAskedOf`). Optional, so a server that predates it reads the row and ignores the field.
   */
  lastAskedAt: Schema.optional(Schema.Number),
  /** How many times it has been put to the owner; none: once (`asksOf`). */
  asks: Schema.optional(Schema.Number),
})
export type Question = typeof Question.Type

/** When `question` was last put to the owner: a row stored before re-asking, at its first ask. */
export const lastAskedOf = (question: Pick<Question, "askedAt" | "lastAskedAt">): number => Option.getOrElse(Option.fromUndefinedOr(question.lastAskedAt), () => question.askedAt)

/** How many times `question` has been put to the owner: a row stored before re-asking, once. */
export const asksOf = (question: Pick<Question, "asks">): number => Option.getOrElse(Option.fromUndefinedOr(question.asks), () => 1)

/**
 * A recorded answer and the id of the message that carries it. Written once;
 * the first answer wins. `dismissed`: the user dismissed the question beside
 * other answers, so the message names it as dismissed and `answer` is the assumption.
 */
/** Where the owner answered: the TUI's tray and /answer form, or the digest page. */
export const Via = Schema.Literals(["tray", "page"])
export type Via = typeof Via.Type

/**
 * A recorded answer and the id of the message that carries it, and (recorded since the digest page answers too) where
 * it was given and when, so a second answer from the other place is told who closed it.
 */
export const Answer = Schema.Struct({
  answer: Schema.String,
  delivery: Schema.String,
  dismissed: Schema.optional(Schema.Literal(true)),
  via: Schema.optional(Via),
  /** Epoch ms. */
  at: Schema.optional(Schema.Number),
  /** The user picked an option marked `closes`; none: another option, or words of their own. */
  closes: Schema.optional(Schema.Literal(true)),
})
export type Answer = typeof Answer.Type

/**
 * The message that puts a question to the session it is `to`: its id, recorded with the question before it is sent, so
 * a send that stopped short goes again under the same id and the session holds it once; whether it went; and the
 * asker's nudge it carries (the documents to answer from), kept so a resend says the same.
 */
export const Letter = Schema.Struct({ delivery: Schema.String, sent: Schema.Boolean, nudge: Schema.String })
export type Letter = typeof Letter.Type

/** A question as the sheet keeps it: open until `answered` is recorded, then waiting for its delivery. */
export const Row = Schema.Struct({ ...Question.fields, answered: Schema.optional(Answer), letter: Schema.optional(Letter) })
export type Row = typeof Row.Type

/**
 * One session's questions, oldest first, and the number the next one takes. `rev` counts the writes of a stored sheet
 * (a sheet stored before it counts as 0; one not stored has none): the store writes a sheet only over the rev it was
 * read at, so two writers (the tray's copy and the page's, or two servers) never both close a question.
 */
/**
 * An owner's answer the sheet keeps after its question closes (the row goes once its answer is delivered): the
 * question's id and text, the answer and when it was given, the commitment it names and whether the answer is the pick
 * that closes it; nothing else of the session. Only the owner's own
 * questions (put to no session, asked by no plugin) answered, not dismissed; the newest `MAX_KEPT` per session.
 * A decision that rests on the owner's word reads it here (`ownerQuestionOf`), however long after the answer.
 */
export const Kept = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  answer: Schema.String,
  at: Schema.Number,
  commitment: Schema.optional(Schema.String),
  closes: Schema.optional(Schema.Literal(true)),
})
export type Kept = typeof Kept.Type

export const Sheet = Schema.Struct({ next: Schema.Number, rows: Schema.Array(Row), rev: Schema.optional(Schema.Number), kept: Schema.optional(Schema.Array(Kept)) })
export type Sheet = typeof Sheet.Type

export const EMPTY: Sheet = { next: 1, rows: [] }

/** At most this many owner's answers a session's sheet keeps (`Kept`); a newer one drops the oldest. */
export const MAX_KEPT = 200

/** At most this many questions stay open in a session; a new one past it drops the oldest. */
export const MAX_OPEN = 8
/** At most this many questions in one call. */
export const MAX_ASKED = 3
/** A header's most characters. */
export const MAX_HEADER = 30
/** A question's most choices. */
export const MAX_OPTIONS = 4

/** The rows the user can still answer. */
export const openOf = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => rows.filter((row) => row.answered === undefined)

/** The agent's own rows: a plugin's questions are not the agent's to withdraw, replace or drop, and their answers are no message. */
export const ownOf = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => rows.filter((row) => row.from === undefined)

/** The rows `plugin` asked. */
export const fromOf = (rows: ReadonlyArray<Row>, plugin: string): ReadonlyArray<Row> => rows.filter((row) => row.from?.plugin === plugin)

/** The owner's rows: those put to no session. */
export const ownersOf = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => rows.filter((row) => Predicate.isUndefined(row.to))

/** The rows put to a session, whichever. */
export const heldOf = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => rows.filter((row) => Predicate.isNotUndefined(row.to))

/** The open rows whose letter has not gone yet. */
export const unsentOf = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => openOf(rows).filter((row) => row.letter?.sent === false)

/** A row as the reader sees it, without its recorded answer or its letter. */
export const questionOf = (row: Row): Question => {
  const { answered: _answered, letter: _letter, ...question } = row
  return question
}

/** A question's ref, as the session it is put to names it: `<asking session>:<id>`. */
export const refOf = (question: Pick<Question, "sessionID" | "id">): string => `${question.sessionID}:${question.id}`

/** The asking session and the question id a ref names, split at its last `:`; none when it holds no `:`. */
export const parseRef = (ref: string): Option.Option<{ readonly sessionID: string; readonly id: string }> => {
  const at = ref.trim().lastIndexOf(":")
  return Option.liftPredicate({ sessionID: ref.trim().slice(0, Math.max(0, at)), id: ref.trim().slice(at + 1) }, (parsed) => at > 0 && parsed.id !== "")
}

/** Text compared as the user means it: case and spacing do not count. */
export const normalize = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase()

/** The question form sends an option chosen with a note as `<option> (note: <note>)`. */
const withoutNote = (answer: string): string => answer.replace(/ \(note: [\s\S]*\)$/, "")

/** A label's "(Recommended)" mark at its end, as the built-in question tool asks models to write it. */
const RECOMMENDED = /\s*\(recommended\)\s*$/i

/** Whether a choice's label carries the "(Recommended)" mark. */
export const isRecommended = (label: string): boolean => RECOMMENDED.test(label)

/** A label as the assumption would name it: without its "(Recommended)" mark, compared as the user means it. */
const bare = (label: string): string => normalize(label.replace(RECOMMENDED, ""))

/**
 * The choice the assumption names, if any: the one whose label, without a
 * "(Recommended)" mark, is the assumption, or with which the assumption starts
 * as whole words ("8080" in "8080, the dev default"). The longest such label
 * wins; with none, the assumption is no choice.
 */
export const assumedChoice = (question: { readonly options?: ReadonlyArray<Choice> | undefined; readonly assume: string }): Choice | undefined => {
  const assume = normalize(question.assume)
  const named = (question.options ?? []).filter((choice) => {
    const label = bare(choice.label)
    if (label === "") return false
    if (assume === label || assume === normalize(choice.label)) return true
    return assume.startsWith(label) && !/[\p{L}\p{N}_]/u.test(assume.charAt(label.length))
  })
  return named.toSorted((left, right) => bare(right.label).length - bare(left.label).length)[0]
}

/**
 * Whether an answer says what the agent assumed: the assumption itself, or the
 * choice it names (what the form records when that choice is picked).
 */
export const matches = (answer: string, question: { readonly options?: ReadonlyArray<Choice> | undefined; readonly assume: string }): boolean => {
  const given = normalize(withoutNote(answer))
  if (given === normalize(question.assume)) return true
  const choice = assumedChoice(question)
  return choice !== undefined && given === normalize(choice.label)
}

// ── Commands ──

/** A question as the agent asks it. */
export interface Asked {
  readonly question: string
  readonly header?: string | undefined
  readonly options?: ReadonlyArray<Choice> | undefined
  readonly commitment?: Question["commitment"]
  readonly assume: string
}

/**
 * Where a subagent's ask goes: the session its questions are put to, the id of the message that puts them there
 * (minted before it is sent), and the nudge that message carries.
 */
export const Route = Schema.Struct({ to: Schema.String, letter: Schema.String, nudge: Schema.String, ancestry: Schema.optional(Ancestry) })
export type Route = typeof Route.Type

/**
 * What waits on each open question of the sheet, by its id: the open queue items and commitments that name it, as the
 * asker's sources answered at the call. `UNREAD` stands for every question when a source did not answer: each is then
 * held owed, so nothing closes it that only an answer or a withdrawal with a reason may. None: nothing waits on any.
 */
export const Waiting = Schema.Record(Schema.String, Schema.Array(Schema.String))
export type Waiting = typeof Waiting.Type

/** The key of `Waiting` that stands for every question: a source did not answer, so any of them may be owed. */
export const UNREAD = "*"

/** Ask questions in `sessionID` and withdraw open ones, in one change; with a `route`, the questions opened are put to its session. */
export const Ask = Schema.TaggedStruct("Ask", {
  sessionID: Schema.String,
  questions: Schema.Array(
    Schema.Struct({
      question: Schema.String,
      header: Schema.optional(Schema.String),
      options: Schema.optional(Schema.Array(Choice)),
      commitment: Schema.optional(Schema.String),
      assume: Schema.String,
    }),
  ),
  withdraw: Schema.Array(Schema.String),
  /** Why the withdrawn questions no longer matter: a question work waits on is withdrawn only with it (`closes`). */
  why: Schema.optional(Schema.String),
  route: Schema.optional(Route),
  waiting: Schema.optional(Waiting),
})
export interface Ask extends Schema.Schema.Type<typeof Ask> {}

/**
 * One question's answer as the user gave it. `keep`: the user kept the
 * assumption and `answer` is their note on it, so the answer recorded is the
 * assumption with that note (`<assumption> (note: <note>)`). `picked`: the
 * user picked the question's option at that place (from 0), said by the form
 * or page that showed it; none: words of their own, whatever they say.
 */
export const Given = Schema.Struct({ id: Schema.String, answer: Schema.String, keep: Schema.optional(Schema.Boolean), picked: Schema.optional(Schema.Number) })
export type Given = typeof Given.Type

/**
 * Record the answers the user gave in one submit, all under the one message id
 * that carries them, and the questions they dismissed in it. Written at once,
 * so the batch is closed before it is sent: a later submit takes a new id.
 */
export const AnswerQuestions = Schema.TaggedStruct("AnswerQuestions", {
  answers: Schema.Array(Given),
  dismissed: Schema.optional(Schema.Array(Schema.String)),
  delivery: Schema.String,
  /** The session that answers, when one does in the owner's place: only questions put to it. None: the owner, who may answer any. */
  by: Schema.optional(Schema.String),
  /** Where the owner gave them; none for a session answering in his place. */
  via: Schema.optional(Via),
  waiting: Schema.optional(Waiting),
})
export interface AnswerQuestions extends Schema.Schema.Type<typeof AnswerQuestions> {}

/** Drop an open question without telling the agent. */
export const Dismiss = Schema.TaggedStruct("Dismiss", { id: Schema.String, waiting: Schema.optional(Waiting) })
export interface Dismiss extends Schema.Schema.Type<typeof Dismiss> {}

/** The message `delivery` reached the session: the questions it answers close. */
export const Delivered = Schema.TaggedStruct("Delivered", { delivery: Schema.String })
export interface Delivered extends Schema.Schema.Type<typeof Delivered> {}

/**
 * A plugin asks one question in `sessionID` under its own key. Asked again
 * under a key it already has a row for (open or answered), nothing changes:
 * a plugin asks once per key.
 */
export const AskFor = Schema.TaggedStruct("AskFor", {
  sessionID: Schema.String,
  from: From,
  question: Schema.String,
  header: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Choice)),
  assume: Schema.String,
})
export interface AskFor extends Schema.Schema.Type<typeof AskFor> {}

/** A plugin withdraws its question under `key`, open or answered: it no longer matters, or its answer was read. */
export const WithdrawFor = Schema.TaggedStruct("WithdrawFor", { from: From })
export interface WithdrawFor extends Schema.Schema.Type<typeof WithdrawFor> {}

/** The message `delivery` put its questions to their session: their letter is sent. */
export const LetterDelivered = Schema.TaggedStruct("LetterDelivered", { delivery: Schema.String })
export interface LetterDelivered extends Schema.Schema.Type<typeof LetterDelivered> {}

/**
 * The due pass at the clock: every open owner question work waits on (`waiting`), last put to the owner REASK_MS ago
 * or more, is put to him again; none during the rest.
 */
export const Reask = Schema.TaggedStruct("Reask", { waiting: Waiting, resting: Schema.Boolean })
export interface Reask extends Schema.Schema.Type<typeof Reask> {}

export type Command = Ask | AnswerQuestions | Dismiss | Delivered | AskFor | WithdrawFor | LetterDelivered | Reask

// ── Events ──

/** A question opened; one put to a session carries its letter, not yet sent. */
export const QuestionOpened = Schema.TaggedStruct("QuestionOpened", { question: Question, letter: Schema.optional(Letter) })
export interface QuestionOpened extends Schema.Schema.Type<typeof QuestionOpened> {}

export const LetterSent = Schema.TaggedStruct("LetterSent", { delivery: Schema.String })
export interface LetterSent extends Schema.Schema.Type<typeof LetterSent> {}

/** Why a question closed. */
export const Reason = Schema.Literals(["withdrawn", "superseded", "dropped", "dismissed", "delivered"])
export type Reason = typeof Reason.Type

/** A question closed; `to`, the session it was put to, for one that was, so that session can be told. */
export const QuestionClosed = Schema.TaggedStruct("QuestionClosed", { id: Schema.String, reason: Reason, to: Schema.optional(Schema.String) })
export interface QuestionClosed extends Schema.Schema.Type<typeof QuestionClosed> {}

export const QuestionAnswered = Schema.TaggedStruct("QuestionAnswered", {
  id: Schema.String,
  answer: Schema.String,
  delivery: Schema.String,
  /** Dismissed beside other answers: the message names it, and it closes as dismissed. */
  dismissed: Schema.optional(Schema.Literal(true)),
  via: Schema.optional(Via),
  /** Epoch ms. */
  at: Schema.optional(Schema.Number),
  /** The user picked an option marked `closes`. */
  closes: Schema.optional(Schema.Literal(true)),
})
export interface QuestionAnswered extends Schema.Schema.Type<typeof QuestionAnswered> {}

/** An owed question was put to the owner again at `at` (epoch ms). */
export const QuestionReasked = Schema.TaggedStruct("QuestionReasked", { id: Schema.String, at: Schema.Number })
export interface QuestionReasked extends Schema.Schema.Type<typeof QuestionReasked> {}

export type Event = QuestionOpened | QuestionClosed | QuestionAnswered | LetterSent | QuestionReasked

// ── Rejections ──

/** The call asks nothing and withdraws nothing, or asks more than MAX_ASKED. */
export class NothingAsked extends Schema.TaggedError<NothingAsked>()("NothingAsked", { reason: Schema.String }) {}

/** One asked question breaks a rule; `index` counts from 1. */
export class InvalidQuestion extends Schema.TaggedError<InvalidQuestion>()("InvalidQuestion", { index: Schema.Number, reason: Schema.String }) {}

/** A withdraw names questions that are not open. */
export class UnknownQuestion extends Schema.TaggedError<UnknownQuestion>()("UnknownQuestion", {
  ids: Schema.Array(Schema.String),
  open: Schema.Array(Schema.String),
}) {}

/** The question is not open: answered already, dismissed, withdrawn or never asked. */
export class NotOpen extends Schema.TaggedError<NotOpen>()("NotOpen", { id: Schema.String }) {}

/** An answer with no text. */
export class EmptyAnswer extends Schema.TaggedError<EmptyAnswer>()("EmptyAnswer", { id: Schema.String }) {}

/** A session answered questions not put to it, or not open: `ids` those, `held` the ones it may answer here. */
export class NotHeld extends Schema.TaggedError<NotHeld>()("NotHeld", { ids: Schema.Array(Schema.String), held: Schema.Array(Schema.String) }) {}

/**
 * Work waits on the questions `ids` (`waits`: what waits, or that it could not be read), so `how` does not close
 * them: only the owner's answer does, or the asker's withdrawal that says why.
 */
export class Owed extends Schema.TaggedError<Owed>()("Owed", {
  ids: Schema.Array(Schema.String),
  waits: Schema.Array(Schema.String),
  how: Schema.Literals(["withdrawn", "dismissed"]),
}) {}

export type AskRejection = NothingAsked | InvalidQuestion | UnknownQuestion | Owed
export type ReplyRejection = NotOpen | EmptyAnswer | NotHeld | Owed
export type Rejection = AskRejection | ReplyRejection

const flat = (text: string) => text.replace(/\s+/g, " ").trim()

/** `closes: true` when `is`, else no key. */
const closing = (is: boolean): { readonly closes?: true } => Option.match(Option.liftPredicate(is, (mark) => mark), { onNone: () => ({}), onSome: () => ({ closes: true }) })

/** The commitment a question names, else no key. */
const naming = (commitment: Option.Option<string>): { readonly commitment?: string } => Option.match(commitment, { onNone: () => ({}), onSome: (id) => ({ commitment: id }) })

/** The question as the sheet keeps it, or why it cannot be asked. */
const validated = (asked: Asked, index: number): Effect.Effect<Omit<Question, "id" | "sessionID" | "askedAt">, InvalidQuestion> => {
  const fail = (reason: string) => Effect.fail(new InvalidQuestion({ index: index + 1, reason }))
  const question = asked.question.trim()
  const assume = flat(asked.assume)
  const header = asked.header === undefined ? "" : flat(asked.header)
  if (question === "") return fail("the question is empty")
  if (assume === "") return fail("assume is empty: say what you do until an answer arrives")
  if ([...header].length > MAX_HEADER) return fail(`the header is longer than ${MAX_HEADER} characters`)
  const options = (asked.options ?? []).map((option) => ({
    label: flat(option.label),
    ...(option.description === undefined || flat(option.description) === "" ? {} : { description: flat(option.description) }),
    ...closing(option.closes === true),
  }))
  const commitment = Option.filter(Option.map(Option.fromUndefinedOr(asked.commitment), flat), (id) => id !== "")
  const closable = options.some((option) => option.closes === true)
  if (options.length > MAX_OPTIONS) return fail(`more than ${MAX_OPTIONS} options`)
  if (options.some((option) => option.label === "")) return fail("an option has no label")
  const labels = options.map((option) => normalize(option.label))
  if (labels.some((label, at) => labels.indexOf(label) !== at)) return fail("two options share a label")
  if (Option.isSome(commitment) && !closable) return fail("it names a commitment and no option closes it: put closes: true on the option that does (an answer the user types never closes one)")
  if (Option.isNone(commitment) && closable) return fail("an option closes a commitment the question does not name: put its id in commitment")
  return Effect.succeed({
    question,
    ...(header === "" ? {} : { header }),
    ...(options.length === 0 ? {} : { options }),
    ...naming(commitment),
    assume,
  })
}

/** What waits on `row` as `waiting` says: its own entry, else every question's when a source did not answer; else nothing. */
const waitsOn = (row: Row, waiting: Option.Option<Waiting>): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.flatMap(waiting, (named) => Option.orElse(Option.fromUndefinedOr(named[row.id]), () => Option.fromUndefinedOr(named[UNREAD]))),
    (): ReadonlyArray<string> => [],
  )

/** `row` as an ask the owed rule reads (@dotfiles/decider/owed), with what waits on it. */
export const owedAskOf = (row: Row, waiting: Option.Option<Waiting>): OwedAsk => ({
  id: row.id,
  prompt: row.question,
  assume: row.assume,
  askedAt: row.askedAt,
  lastAskedAt: lastAskedOf(row),
  asks: asksOf(row),
  blocks: waitsOn(row, waiting),
  refs: [refOf(row)],
})

/** Whether `how` closes `row`: every close path of the decider asks here, the one rule (owed.ts `closes`). */
export const closesRow = (row: Row, how: Closing, waiting: Option.Option<Waiting>): boolean => closes(owedAskOf(row, waiting), how)

/** The refusal of closing `rows` by `how`: what waits on them, once each. */
const owedOfRows = (rows: ReadonlyArray<Row>, how: Owed["how"], waiting: Option.Option<Waiting>): Owed =>
  new Owed({ ids: rows.map((row) => row.id), waits: Arr.dedupe(rows.flatMap((row) => waitsOn(row, waiting))), how })

/** What an Ask records, or why it is refused. */
export const decideAsk = (state: Sheet, command: Ask, now: number): Effect.Effect<ReadonlyArray<Event>, AskRejection> =>
  Effect.gen(function* () {
    if (command.questions.length === 0 && command.withdraw.length === 0)
      return yield* new NothingAsked({ reason: "give questions to ask, or ids to withdraw" })
    if (command.questions.length > MAX_ASKED) return yield* new NothingAsked({ reason: `ask at most ${MAX_ASKED} questions in one call` })
    const asked = yield* Effect.forEach(command.questions, validated)
    const texts = asked.map((question) => normalize(question.question))
    const twice = texts.findIndex((text, at) => texts.indexOf(text) !== at)
    if (twice >= 0) return yield* new InvalidQuestion({ index: twice + 1, reason: "the same question is asked twice in one call" })
    const open = openOf(ownOf(state.rows))
    const withdraw = [...new Set(command.withdraw.map((id) => id.trim()))]
    const unknown = withdraw.filter((id) => !open.some((row) => row.id === id))
    if (unknown.length > 0) return yield* new UnknownQuestion({ ids: unknown, open: open.map((row) => row.id) })
    const waiting = Option.fromUndefinedOr(command.waiting)
    const why = Option.getOrElse(Option.fromUndefinedOr(command.why), () => "")
    const withdrawing = withdraw.flatMap((id) => open.filter((row) => row.id === id))
    // A question work waits on is withdrawn only with a reason: the call says why, or nothing changes.
    const owed = withdrawing.filter((row) => !closesRow(row, Closing.cases.withdrawn.make({ why }), waiting))
    if (owed.length > 0) return yield* owedOfRows(owed, "withdrawn", waiting)
    const withdrawn = withdrawing.map((row) => closedOf(row, "withdrawn"))
    const left = open.filter((row) => !withdraw.includes(row.id))
    const route = Option.fromNullishOr(command.route)
    const opened = asked.map((question, at) => openedOf({ id: `q${state.next + at}`, sessionID: command.sessionID, ...question, askedAt: now }, route))
    // Asked again: the open question with the same text gives way to the new one, unless work waits on it.
    const superseded = left
      .flatMap((row) => Option.toArray(Option.map(Arr.findFirst(opened, (event) => normalize(event.question.question) === normalize(row.question)), (event) => ({ row, by: event.question.id }))))
      .filter(({ row, by }) => closesRow(row, Closing.cases.superseded.make({ by }), waiting))
      .map(({ row }) => closedOf(row, "superseded"))
    const kept = left.filter((row) => !superseded.some((event) => event.id === row.id))
    // Past the cap the oldest drops; one work waits on never does, so the cap may be passed by those.
    const over = Math.max(0, kept.length + opened.length - MAX_OPEN)
    const dropped = kept
      .filter((row) => closesRow(row, Closing.cases.capped.make({}), waiting))
      .slice(0, over)
      .map((row) => closedOf(row, "dropped"))
    return [...withdrawn, ...superseded, ...dropped, ...opened]
  })

/** The event that closes `row`, naming the session it was put to when it was. */
const closedOf = (row: Row, reason: Reason): QuestionClosed =>
  Option.match(Option.fromNullishOr(row.to), {
    onNone: () => QuestionClosed.make({ id: row.id, reason }),
    onSome: (to) => QuestionClosed.make({ id: row.id, reason, to }),
  })

/** The event that opens `question`: the owner's, or put to the route's session with its letter not yet sent. */
const openedOf = (question: Question, route: Option.Option<Route>): QuestionOpened =>
  Option.match(route, {
    onNone: () => QuestionOpened.make({ question }),
    onSome: ({ to, letter, nudge, ancestry }) =>
      QuestionOpened.make({
        question: { ...question, to, ...Option.match(Option.fromUndefinedOr(ancestry), { onNone: () => ({}), onSome: (each) => ({ ancestry: each }) }) },
        letter: { delivery: letter, sent: false, nudge } }),
  })

/** With `by`, the ids answered or dismissed that are not open questions put to `by`, and those that are; none without `by`. */
const unheld = (state: Sheet, command: AnswerQuestions): Option.Option<NotHeld> =>
  Option.flatMap(Option.fromNullishOr(command.by), (by) => {
    const held = openOf(state.rows)
      .filter((row) => row.to === by)
      .map((row) => row.id)
    const ids = [...command.answers.map((given) => given.id.trim()), ...(command.dismissed ?? []).map((id) => id.trim())].filter((id) => !held.includes(id))
    return Option.liftPredicate(new NotHeld({ ids, held }), () => ids.length > 0)
  })

/** Whether `given` is the pick of an option of `row` marked `closes`: its place says so, never its text. A note kept on the assumption is no pick. */
const closesBy = (row: Row, given: Given): boolean =>
  given.keep !== true && Option.exists(Option.fromUndefinedOr(row.options), (options) => options.some((option, at) => at === given.picked && option.closes === true))

/**
 * What a submit records: each answer and the one message id on its open row,
 * in the order asked. An answer to a question no longer open (withdrawn or
 * answered meanwhile) is left out, and an id given twice counts once; a submit
 * that answers and dismisses nothing open is refused, as is an empty answer.
 * A dismissal with no answer beside it closes its question at once, since no
 * message goes; beside answers it is recorded under the same message id, so
 * the message names it. A question both answered and dismissed is answered.
 */
export const decideAnswers = (state: Sheet, command: AnswerQuestions, now: number): Effect.Effect<ReadonlyArray<Event>, ReplyRejection> => {
  const recorded = { delivery: command.delivery, at: now, ...Option.getOrElse(Option.map(Option.fromUndefinedOr(command.via), (via) => ({ via })), () => ({})) }
  const empty = command.answers.find((given) => given.answer.trim() === "")
  if (empty !== undefined) return Effect.fail(new EmptyAnswer({ id: empty.id }))
  const refused = unheld(state, command)
  if (Option.isSome(refused)) return Effect.fail(refused.value)
  const open = openOf(state.rows)
  const givenOf = (row: Row) => command.answers.find((candidate) => candidate.id.trim() === row.id)
  const dismissed = command.dismissed ?? []
  const waiting = Option.fromUndefinedOr(command.waiting)
  const named = (row: Row) => givenOf(row) === undefined && dismissed.some((id) => id.trim() === row.id)
  // A dismissal does not close a question work waits on: it stays open, and is left out of the submit.
  const isDismissed = (row: Row) => named(row) && closesRow(row, Closing.cases.dismissed.make({}), waiting)
  const answered = open.filter((row) => givenOf(row) !== undefined)
  if (answered.length === 0) {
    const closed = open.filter(isDismissed).map((row) => QuestionClosed.make({ id: row.id, reason: "dismissed" }))
    const owed = open.filter((row) => named(row) && !isDismissed(row))
    if (closed.length === 0 && owed.length > 0) return Effect.fail(owedOfRows(owed, "dismissed", waiting))
    return closed.length === 0 ? Effect.fail(new NotOpen({ id: command.answers[0]?.id ?? dismissed[0] ?? "" })) : Effect.succeed(closed)
  }
  return Effect.succeed(
    open.flatMap((row) => {
      const given = givenOf(row)
      if (given !== undefined) {
        const answer = given.keep === true ? `${row.assume} (note: ${given.answer.trim()})` : given.answer.trim()
        return [QuestionAnswered.make({ id: row.id, answer, ...recorded, ...closing(closesBy(row, given)) })]
      }
      return isDismissed(row) ? [QuestionAnswered.make({ id: row.id, answer: row.assume, ...recorded, dismissed: true })] : []
    }),
  )
}

/** What a dismissal records: the open question closes. */
export const decideDismiss = (state: Sheet, command: Dismiss): Effect.Effect<ReadonlyArray<Event>, NotOpen | Owed> => {
  const row = openOf(state.rows).find((candidate) => candidate.id === command.id)
  if (row === undefined) return Effect.fail(new NotOpen({ id: command.id }))
  const waiting = Option.fromUndefinedOr(command.waiting)
  if (!closesRow(row, Closing.cases.dismissed.make({}), waiting)) return Effect.fail(owedOfRows([row], "dismissed", waiting))
  return Effect.succeed([QuestionClosed.make({ id: row.id, reason: "dismissed" })])
}

/** What a delivery records: the questions it answered close; a delivery seen before records nothing. */
export const decideDelivered = (state: Sheet, command: Delivered): Effect.Effect<ReadonlyArray<Event>> =>
  Effect.succeed(
    ownOf(state.rows)
      .filter((row) => row.answered?.delivery === command.delivery)
      // Its answer, or a dismissal the submit took (decideAnswers), was recorded: delivered, it closes.
      .filter((row) => closesRow(row, Closing.cases.answered.make({ answer: Option.getOrElse(Option.map(Option.fromUndefinedOr(row.answered), (given) => given.answer), () => "") }), Option.none()))
      .map((row) => QuestionClosed.make({ id: row.id, reason: row.answered?.dismissed === true ? "dismissed" : "delivered" })),
  )

/** What a plugin's question records: it opens, unless the plugin has a row under its key already. */
export const decideAskFor = (state: Sheet, command: AskFor, now: number): Effect.Effect<ReadonlyArray<Event>, InvalidQuestion> =>
  Effect.gen(function* () {
    if (fromOf(state.rows, command.from.plugin).some((row) => row.from?.key === command.from.key)) return []
    const question = yield* validated(command, 0)
    return [QuestionOpened.make({ question: { id: `q${state.next}`, sessionID: command.sessionID, ...question, askedAt: now, from: command.from } })]
  })

/** What a plugin's withdrawal records: its row under the key closes, whether answered or not; none, nothing. */
export const decideWithdrawFor = (state: Sheet, command: WithdrawFor): Effect.Effect<ReadonlyArray<Event>> =>
  Effect.succeed(
    fromOf(state.rows, command.from.plugin)
      .filter((row) => row.from?.key === command.from.key)
      .filter((row) => closesRow(row, Closing.cases.withdrawn.make({ why: `${command.from.plugin} withdrew its question` }), Option.none()))
      .map((row) => QuestionClosed.make({ id: row.id, reason: "withdrawn" })),
  )

/**
 * What the due pass records at `now`: each open owner question (the agent's own, put to no session) that work waits
 * on and that is due by the owed rule (owed.ts `owedOf`: REASK_MS since it was last put to the owner, never during
 * the rest) is put to the owner again; the rest record nothing. A pass that ran already at this due time finds it not due.
 */
export const decideReask = (state: Sheet, command: Reask, now: number): Effect.Effect<ReadonlyArray<Event>> =>
  Effect.succeed(
    owedOf(
      ownersOf(openOf(ownOf(state.rows))).map((row) => owedAskOf(row, Option.some(command.waiting))),
      { now, resting: command.resting },
    )
      .filter((owed) => owed.due)
      .map((owed) => QuestionReasked.make({ id: owed.id, at: now })),
  )

/** `row` put to the owner again at `at`: counted, its first ask's time kept. */
const reaskedRow = (row: Row, at: number): Row => ({ ...row, lastAskedAt: at, asks: asksOf(row) + 1 })

/** What a letter's delivery records: the questions it put are sent; one seen before, or none open, records nothing. */
export const decideLetterDelivered = (state: Sheet, command: LetterDelivered): Effect.Effect<ReadonlyArray<Event>> =>
  Effect.succeed(
    Arr.filter([LetterSent.make({ delivery: command.delivery })], () => unsentOf(state.rows).some((row) => row.letter?.delivery === command.delivery)),
  )

/** The row with its letter marked sent, when the letter is `delivery`'s. */
const sentOf = (row: Row, delivery: string): Row =>
  Option.match(
    Option.filter(Option.fromNullishOr(row.letter), (letter) => letter.delivery === delivery),
    { onNone: () => row, onSome: (letter) => ({ ...row, letter: { ...letter, sent: true } }) },
  )

/** The row an opened question starts as: with its letter, when it is put to a session. */
const rowOf = (event: QuestionOpened): Row =>
  Option.match(Option.fromNullishOr(event.letter), { onNone: () => event.question, onSome: (letter) => ({ ...event.question, letter }) })

/** The answer a row keeps of `event`: what, under which message, and where and when when the event says. */
const answerOf = (event: QuestionAnswered): Answer => {
  const { _tag, id: _id, ...answer } = event
  return answer
}

/** The owner's own question: put to no session, asked by no plugin. */
const isOwners = (row: Row): boolean => Predicate.isUndefined(row.to) && Predicate.isUndefined(row.from)

/** The answer `event` gives `row` at `at`, as the sheet keeps it. */
const keptAnswerOf = (row: Row, event: QuestionAnswered, at: number): Kept =>
  Kept.make({
    id: row.id,
    question: row.question,
    answer: event.answer,
    at,
    ...naming(Option.fromUndefinedOr(row.commitment)),
    ...closing(event.closes === true),
  })

/** The sheet's kept answers after `event`: the owner's own answer joins them, the newest `MAX_KEPT` kept; else no change. */
const keptOf = (state: Sheet, event: QuestionAnswered): Pick<Sheet, "kept"> =>
  Option.match(
    Option.all([
      Arr.findFirst(state.rows, (candidate) => candidate.id === event.id && isOwners(candidate) && event.dismissed !== true),
      Option.fromUndefinedOr(event.at),
    ]),
    {
      onNone: (): Pick<Sheet, "kept"> => ({}),
      onSome: ([row, at]): Pick<Sheet, "kept"> => ({
        kept: [...keptIn(state).filter((each) => each.id !== row.id), keptAnswerOf(row, event, at)].slice(-MAX_KEPT),
      }),
    },
  )

/** The sheet's kept answers, none for a sheet stored before it kept any. */
export const keptIn = (sheet: Sheet): ReadonlyArray<Kept> => Option.getOrElse(Option.fromUndefinedOr(sheet.kept), (): ReadonlyArray<Kept> => [])

/**
 * An owner question as a decision reads it (the RPC's `answered`): answered, as kept (`Kept`); open,
 * not answered yet; or unknown: never asked here, withdrawn, dismissed, put to a session, or past the kept bound.
 */
export const OwnerQuestion = Schema.Union([
  Schema.Struct({ state: Schema.Literal("answered"), ...Kept.fields }),
  Schema.Struct({ state: Schema.Literal("open"), id: Schema.String, question: Schema.String }),
  Schema.Struct({ state: Schema.Literal("unknown"), id: Schema.String }),
])
export type OwnerQuestion = typeof OwnerQuestion.Type

/** What the sheet says of the owner question `id`. */
export const ownerQuestionOf = (sheet: Sheet, id: string): OwnerQuestion =>
  Option.getOrElse(
    Option.orElse(
      Option.map(Arr.findFirst(keptIn(sheet), (each) => each.id === id), (kept): OwnerQuestion => ({ state: "answered", ...kept })),
      () => Option.map(Arr.findFirst(openOf(sheet.rows), (row) => row.id === id && isOwners(row)), (open): OwnerQuestion => ({ state: "open", id, question: open.question })),
    ),
    (): OwnerQuestion => ({ state: "unknown", id }),
  )

export const Questions: Decider<Sheet, Command, Event, Rejection> = {
  initial: EMPTY,
  decide: (state, command, now) => {
    switch (command._tag) {
      case "Ask":
        return decideAsk(state, command, now)
      case "AnswerQuestions":
        return decideAnswers(state, command, now)
      case "Dismiss":
        return decideDismiss(state, command)
      case "Delivered":
        return decideDelivered(state, command)
      case "AskFor":
        return decideAskFor(state, command, now)
      case "WithdrawFor":
        return decideWithdrawFor(state, command)
      case "LetterDelivered":
        return decideLetterDelivered(state, command)
      case "Reask":
        return decideReask(state, command, now)
    }
  },
  evolve: (state, event) => {
    switch (event._tag) {
      case "QuestionOpened": {
        const number = Number(event.question.id.slice(1))
        return { ...state, next: Math.max(state.next, Number.isInteger(number) ? number + 1 : state.next), rows: [...state.rows, rowOf(event)] }
      }
      case "QuestionClosed":
        return { ...state, rows: state.rows.filter((row) => row.id !== event.id) }
      case "QuestionAnswered":
        return {
          ...state,
          rows: state.rows.map((row) =>
            row.id === event.id
              ? { ...row, answered: answerOf(event) }
              : row,
          ),
          ...keptOf(state, event),
        }
      case "LetterSent":
        return { ...state, rows: state.rows.map((row) => sentOf(row, event.delivery)) }
      case "QuestionReasked":
        return { ...state, rows: state.rows.map((row) => Option.getOrElse(Option.as(Option.liftPredicate(row, (each) => each.id === event.id), reaskedRow(row, event.at)), () => row)) }
    }
  },
}

// ── The RPC the TUI reads ──

const object = (properties: Record<string, unknown>, required: ReadonlyArray<string>) => ({ type: "object", properties, required }) as const
const text = { type: "string" } as const

/**
 * The questions' RPC.
 * - `open({ sessionIDs })`: the open questions of those sessions, oldest first.
 * - `answer({ sessionID, answers: [{ id, answer, picked? }] })`: answer several of one
 *   session's questions as one message, `picked` the place of the option picked (`Given`); `Reply` says whether it reached the
 *   session. The TUI answers through the host's form instead (form.ts).
 * - `dismiss({ sessionID, id })`: drop one without telling the agent.
 * - `askFor({ sessionID, plugin, key, question, header?, options?, assume })`:
 *   another plugin asks the owner in `sessionID` (the tray of its tree's
 *   root shows it), once per key; `Reply`.
 * - `asked({ plugin })`: that plugin's questions, open and answered, each with
 *   its key and, once given, its answer (`Asked`).
 * - `answered({ sessionID, id })`: the owner question `id` of that session as
 *   a decision reads it, answered (kept after it closes), open or unknown
 *   (`OwnerQuestion`). The orchestrate plugin's `commitments` decide calls it.
 * - `kept({ sessionID })`: that session's answered owner questions, the kept
 *   answers oldest first (`{ answered: Kept[] }`). The orchestrate plugin's
 *   `commitments` refusals read it to offer the decide that cites one.
 * - `withdrawFor({ plugin, key })`: the plugin's question under `key` goes,
 *   open or answered (the plugin read its answer); `Reply`.
 * - `put({ sessionID, to, nudge, questions?, withdraw?, block? })`: a subagent
 *   asks, its questions (no options) put to the session `to` (its
 *   orchestrator), which gets one letter per call carrying `nudge`; `Put`.
 *   With `block` the call answers once every question asked is answered,
 *   closed or released, with how each ended (`settled`). The orchestrate
 *   plugin's `ask_orchestrator` calls it with `block`.
 * - `reply({ by, answers: [{ id, text }] })`: the session `by` answers questions
 *   put to it, each by its ref (`<asking session>:<id>`); each asker's go as one
 *   message, as the owner's would. A ref not open or not put to `by` refuses the
 *   whole call; `Reply`. The orchestrate plugin's `answer_subagent` calls it.
 * - `changed({ sessionID })`: published after every change to a session's questions.
 */
export const QUESTIONS = {
  id: "dotfiles-opencode.questions",
  methods: {
    askFor: {
      input: object(
        {
          sessionID: text,
          plugin: text,
          key: text,
          question: text,
          header: text,
          options: { type: "array", items: object({ label: text, description: text }, ["label"]) },
          assume: text,
        },
        ["sessionID", "plugin", "key", "question", "assume"],
      ),
      output: { type: "object" },
    },
    asked: { input: object({ plugin: text }, ["plugin"]), output: { type: "object" } },
    answered: { input: object({ sessionID: text, id: text }, ["sessionID", "id"]), output: { type: "object" } },
    kept: { input: object({ sessionID: text }, ["sessionID"]), output: { type: "object" } },
    withdrawFor: { input: object({ plugin: text, key: text }, ["plugin", "key"]), output: { type: "object" } },
    open: { input: object({ sessionIDs: { type: "array", items: text } }, ["sessionIDs"]), output: { type: "object" } },
    answer: {
      input: object(
        { sessionID: text, answers: { type: "array", items: object({ id: text, answer: text, picked: { type: "number" } }, ["id", "answer"]) }, via: { type: "string", enum: ["tray", "page"] } },
        ["sessionID", "answers"],
      ),
      output: { type: "object" },
    },
    dismiss: { input: object({ sessionID: text, id: text }, ["sessionID", "id"]), output: { type: "object" } },
    put: {
      input: object(
        {
          sessionID: text,
          to: text,
          nudge: text,
          questions: {
            type: "array",
            items: object(
              { question: text, header: text, options: { type: "array", items: object({ label: text, description: text }, ["label"]) }, assume: text },
              ["question", "assume"],
            ),
          },
          withdraw: { type: "array", items: text },
          block: { type: "boolean" },
        },
        ["sessionID", "to", "nudge"],
      ),
      output: { type: "object" },
    },
    reply: {
      input: object({ by: text, answers: { type: "array", items: object({ id: text, text }, ["id", "text"]) } }, ["by", "answers"]),
      output: { type: "object" },
    },
  },
  events: {
    changed: { schema: { type: "object", properties: { sessionID: text }, required: ["sessionID"] } },
  },
} as const

/**
 * What `open` answers: the owner's open questions, and beside them, `held`, the open ones put to a session (each
 * naming it, `to`), which the owner does not answer unless they choose to.
 */
export const Open = Schema.Struct({
  questions: Schema.Array(Question),
  held: Schema.optional(Schema.Array(Question)),
  /** Set only when the store's reads succeeded: retention (mods/memory/opencode/retention.ts) reads an answer without it as "cannot vouch", never as "none open". */
  complete: Schema.optional(Schema.Literal(true)),
  /** What the answer covers: "host", every session of this host (the questions are the plugin's storage, one per host). */
  covers: Schema.optional(Schema.Literal("host")),
})
export type Open = typeof Open.Type

/** The answer by which the session a question is put to accepts the assumption its asker proposed. */
export const ACCEPT = "accept"

/**
 * How one question of a blocking `put` ended: answered (`matches`: it is the assumption, accepted or written out),
 * closed unanswered, or released (no answer can come).
 */
export const Settled = Schema.Union([
  Schema.Struct({ id: Schema.String, question: Schema.String, assume: Schema.String, state: Schema.Literal("answered"), answer: Schema.String, matches: Schema.Boolean }),
  Schema.Struct({ id: Schema.String, question: Schema.String, assume: Schema.String, state: Schema.Literals(["closed", "released"]), reason: Schema.String }),
])
export type Settled = typeof Settled.Type

/** What `put` answers: done, with what opened and closed, or why not. */
export const Put = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.optional(Schema.String),
  opened: Schema.optional(Schema.Array(Question)),
  closed: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, reason: Reason }))),
  /** With `block`: how each question asked ended (answered, closed or released), once all have. */
  settled: Schema.optional(Schema.Array(Settled)),
})
export type Put = typeof Put.Type

/** One question a plugin asked, as `asked` answers it: its session, id and key, and the answer once given. */
export const PluginQuestion = Schema.Struct({ sessionID: Schema.String, id: Schema.String, key: Schema.String, answer: Schema.optional(Schema.String) })
export type PluginQuestion = typeof PluginQuestion.Type

/** What `asked` answers. */
export const PluginAsked = Schema.Struct({ questions: Schema.Array(PluginQuestion) })
export type PluginAsked = typeof PluginAsked.Type

/** What `answer` and `dismiss` answer: done, or why not; `closed`: refused because none of them was open any more. */
export const Reply = Schema.Struct({ ok: Schema.Boolean, message: Schema.optional(Schema.String), closed: Schema.optional(Schema.Literal(true)) })
export type Reply = typeof Reply.Type

/** The event the server publishes on every change: its full type, as the TUI's event stream carries it. */
export const CHANGED = `rpc.${QUESTIONS.id}.changed`
