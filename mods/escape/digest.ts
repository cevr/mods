// What a root reads when its turn ends with background results waiting, decided without the host.
//
// A root session (no parent) reads no background result mid-turn: each one (a subagent's report, a shell's or a
// job's end, a wake, a letter) waits in its queue and the queue's head goes out as the next turn. When several
// waited, the host offers them all at once (`experimental.queue.deliver`, kind "synthetic") and `digest` answers
// how many go together and the one message they become: an index, one line per result (its kind, its message id and
// a short summary, pointing at its full text by number), then each result's full text in order. Nothing is cut: a
// result goes whole or waits. The digest takes the oldest results while the message stays within CAP characters
// (always at least one); the rest stay queued, counted at the index's end, and start the next turn, so none is lost.
import { Match, Option, Schema } from "effect"

/** The most characters one digest carries; the oldest result goes even when it alone is longer. */
export const CAP = 16_000

/** The most characters of one result's summary line. */
export const SUMMARY = 160

/** A queued background result as the host offers it. */
export interface Result {
  readonly id: string
  readonly text: string
  readonly description?: string
  readonly metadata?: object
}

/** What a result's metadata says of its kind: the courier's source, or a kind. */
const Kind = Schema.Struct({ source: Schema.optional(Schema.NonEmptyString), kind: Schema.optional(Schema.NonEmptyString) })

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const clip = (text: string) =>
  Match.value(text.length <= SUMMARY).pipe(
    Match.when(true, () => text),
    Match.orElse(() => `${text.slice(0, SUMMARY - 1)}…`),
  )

/** What kind of result it is: its courier's source, else its kind, else "result". */
export const kindOf = (result: Result) =>
  Schema.decodeUnknownOption(Kind)(result.metadata).pipe(
    Option.flatMap((kind) => Option.orElse(Option.fromUndefinedOr(kind.source), () => Option.fromUndefinedOr(kind.kind))),
    Option.getOrElse(() => "result"),
  )

/** Its summary line: the description the TUI draws, else the text's start, on one line and clipped. */
export const summaryOf = (result: Result) => clip(oneLine(Option.getOrElse(Option.fromUndefinedOr(result.description), () => result.text)))

const line = (result: Result, n: number) => `${n}. ${kindOf(result)} ${result.id}: ${summaryOf(result)} (full text: #${n} below)`
const body = (result: Result, n: number) => `#${n} ${kindOf(result)} ${result.id}\n${result.text}`
const more = (rest: number) => Array.from({ length: Number(rest > 0) }, () => `${rest} more wait; they arrive as the next turn.`)

const render = (taken: ReadonlyArray<Result>, rest: number) =>
  [
    `<background-digest results="${taken.length}">`,
    `${taken.length} background results arrived while you worked, oldest first:`,
    ...taken.map((result, index) => line(result, index + 1)),
    ...more(rest),
    "</background-digest>",
    ...taken.map((result, index) => body(result, index + 1)),
  ].join("\n")

/** How many of the offered results go, oldest first, and the one message they become (the host reads it for two or more). */
export interface Digest {
  readonly take: number
  readonly text: string
  /** The notice row the TUI draws for it. */
  readonly description: string
}

/** How many of the waiting results go as one message, and its text. */
export const digest = (results: ReadonlyArray<Result>): Digest => {
  let take = Math.min(1, results.length)
  while (take < results.length && render(results.slice(0, take + 1), results.length - take - 1).length <= CAP) take++
  const rest = results.length - take
  const later = Match.value(rest > 0).pipe(
    Match.when(true, () => `, ${rest} more next turn`),
    Match.orElse(() => ""),
  )
  return { take, text: render(results.slice(0, take), rest), description: `${take} background results${later}` }
}

/** What a step tells the model when the user's prompt goes in while other work went on or waits. */
export interface Delivers {
  readonly user: boolean
  readonly waiting: number
}

const behind = (waiting: number) =>
  Match.value(waiting).pipe(
    Match.when(0, () => ""),
    Match.when(1, () => " 1 background result waits and arrives after your answer."),
    Match.orElse(() => ` ${waiting} background results wait and arrive after your answer.`),
  )

/**
 * The notice a step carries when it delivers the user's prompt mid-work (not the first step) or ahead of other
 * waiting input: the user waits, so answer them first; what else waits comes after. None otherwise.
 */
export const waitingNotice = (first: boolean, delivers: Option.Option<Delivers>): Option.Option<string> =>
  delivers.pipe(
    Option.filter((said) => said.user && (!first || said.waiting > 0)),
    Option.map((said) => `The user wrote while you worked and is waiting for your answer: answer their message first, then go on.${behind(said.waiting)}`),
  )
