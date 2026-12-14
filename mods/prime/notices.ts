// The one-row notices other programs put in a session (the host's notice
// row: `◈ 1 handle settled`, `◈ monitor w1 changed · …`, `✉ …`, `◎ …`),
// folded as a run of work is: a run of them with no other drawn row between
// reads as one line that tallies them by kind (`◈ 11 handles, 2 monitors`),
// a single one too; the first notice of the run draws it and the rest draw
// nothing. Opened (a click, or Ctrl+O's last level) it shows each notice's own
// row under it, as the host drew it. Drawing only: each message stays as it
// was delivered. A worker's or shell's stop notice is no such row (notice.ts).
import { Array as Arr, Match, Option, Order, Predicate, Schema } from "effect"
import { stretch } from "./burst.ts"
import type { Fields, Message, SyntheticMessage } from "./session.ts"

/** Where a stop notice comes from: the completion slot draws it (notice.ts), never the notice row. */
const STOPS = new Set(["subagent", "shell", "codemode"])

/** The widest a run's tally reads before it is only counted (`14 notices`): a 40-column screen, less the gutter and glyph. */
export const TALLY_WIDTH = 36

/** One notice as the host's row draws it: its glyph and its title. */
export type NoticeRow = { readonly glyph: string; readonly text: string }

/** A run of notices as the message that carries it draws it. */
export type NoticeFold = {
  /** Whether this message draws the run's line: the first of the run. */
  readonly drawn: boolean
  readonly glyph: string
  /** The tally (`11 handles, 2 monitors`), or the count past TALLY_WIDTH (`14 notices`). */
  readonly header: string
  /** Each notice's own row, in order, for the opened line. */
  readonly rows: ReadonlyArray<NoticeRow>
}

const fieldsOf = (message: SyntheticMessage): Fields => Option.getOrElse(Option.fromUndefinedOr(message.metadata), (): Fields => ({}))
const textOf = (fields: Fields, key: string) => Option.liftPredicate(fields[key], Predicate.isString)
const sourceOf = (message: SyntheticMessage) => Option.getOrElse(textOf(fieldsOf(message), "source"), () => "")
const titleOf = (message: SyntheticMessage) => Option.getOrElse(Option.fromUndefinedOr(message.description), () => "").trim()

/** Whether a message is a notice the host draws on its notice row: another program's, with a title, and no stop notice. */
export function rowNotice(message: Message): message is SyntheticMessage {
  return message.type === "synthetic" && titleOf(message) !== "" && !STOPS.has(sourceOf(message))
}

/** An idle marker that carries an error: the host draws it as a row. */
const failedIdle = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }))

/** Whether a message draws no row at all: an idle marker without an error, a notice without a title. */
const silent = (message: Message): boolean =>
  Match.value(message).pipe(
    Match.when({ type: "idle" }, (idle) => Option.isNone(failedIdle(idle))),
    Match.when({ type: "synthetic" }, (notice) => titleOf(notice) === ""),
    Match.orElse(() => false),
  )

const described = Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }))

/** The words of the host's own notice row (an instructions message): its description, else what the host says. */
export const hostNoticeText = (message: Option.Option<Message>): string =>
  Option.getOrElse(
    Option.map(Option.flatMap(message, described), (found) => found.description),
    () => "Instructions updated",
  )

/** The glyph the host's notice row draws: `◎` a goal, `✉` mail, `◈` the rest. */
export const noticeGlyph = (message: SyntheticMessage): string =>
  Match.value(sourceOf(message)).pipe(
    Match.when("goal", () => "◎"),
    Match.when("mail", () => "✉"),
    Match.orElse(() => "◈"),
  )

/** A kind's words: one and more. */
type Noun = { readonly one: string; readonly other: string }
const noun = (one: string, other = `${one}s`): Noun => ({ one, other })
const NOUNS = {
  handle: noun("handle"),
  wake: noun("wake"),
  monitor: noun("monitor"),
  job: noun("job"),
  latch: noun("latch", "latches"),
  message: noun("message"),
  goal: noun("goal update"),
  agent: noun("agent result"),
  question: noun("question"),
  notice: noun("notice"),
} satisfies Record<string, Noun>
type Kind = keyof typeof NOUNS
type Count = readonly [Kind, number]

/** A wake's kind (wake/message.ts `metadata.kind`): an alarm reads as a wake. */
const wakeKind = (kind: Option.Option<string>): Kind =>
  Match.value(Option.getOrElse(kind, () => "")).pipe(
    Match.when("monitor", (): Kind => "monitor"),
    Match.when("job", (): Kind => "job"),
    Match.when("latch", (): Kind => "latch"),
    Match.orElse((): Kind => "wake"),
  )

/** The wakes due together, each with its kind (wake/message.ts `batchLetter`'s `rows`). */
const wakeRows = Schema.decodeUnknownOption(Schema.NonEmptyArray(Schema.Struct({ kind: Schema.optionalKey(Schema.String) })))

/** The settled-handles letter's count, from its title (wake/handle.ts `letterOf`: `3 handles settled`). */
const HANDLES = /^(\d+) handles? settled$/

const one = (kind: Kind): ReadonlyArray<Count> => [[kind, 1]]

/**
 * What one notice counts as, by kind: a settled-handles letter its handles, wakes due together each wake by its
 * kind, mail a message, a goal's note a goal update, a pane worker's result an agent result, a subagent's question or
 * its answer a question, anything else a notice.
 */
export function noticeCounts(message: SyntheticMessage): ReadonlyArray<Count> {
  const fields = fieldsOf(message)
  return Match.value(sourceOf(message)).pipe(
    Match.when("handles", () =>
      Option.match(Option.fromNullishOr(HANDLES.exec(titleOf(message))), {
        onNone: () => one("notice"),
        onSome: (found): ReadonlyArray<Count> => [["handle", Number(found[1])]],
      }),
    ),
    Match.when("wake", () =>
      Option.match(wakeRows(fields.rows), {
        onNone: () => one(wakeKind(textOf(fields, "kind"))),
        onSome: (rows) => rows.map((row): Count => [wakeKind(Option.fromUndefinedOr(row.kind)), 1]),
      }),
    ),
    Match.when("mail", () => one("message")),
    Match.when("goal", () => one("goal")),
    Match.when("pane-agent", () => one("agent")),
    Match.when("questions", () => one("question")),
    Match.orElse(() => one("notice")),
  )
}

const said = (kind: Kind, count: number) =>
  `${count} ${Match.value(count).pipe(
    Match.when(1, () => NOUNS[kind].one),
    Match.orElse(() => NOUNS[kind].other),
  )}`

/** A run's words: each kind once, the largest count first (ties in the order they came), past TALLY_WIDTH only the count. */
export function noticeTally(notices: ReadonlyArray<SyntheticMessage>): string {
  const counts = notices.flatMap(noticeCounts)
  const totals = Arr.dedupe(counts.map(([kind]) => kind)).map(
    (kind): Count => [kind, Arr.reduce(counts.filter(([seen]) => seen === kind), 0, (sum, [, count]) => sum + count)],
  )
  const tally = Arr.sort(totals, Order.mapInput(Order.Number, ([, count]: Count) => -count))
    .map(([kind, count]) => said(kind, count))
    .join(", ")
  return Option.getOrElse(Option.liftPredicate(tally, (words) => words.length <= TALLY_WIDTH), () => said("notice", notices.length))
}

/**
 * The run notice `messageID` belongs to: the notices next to it with nothing drawn between (an idle marker or an
 * untitled notice is no row), and none for any other message. Any drawn row breaks a run: a prompt, a step, a stop
 * notice, a compaction, the host's own notices.
 */
export function noticeRun(messages: ReadonlyArray<Message>, messageID: string): ReadonlyArray<SyntheticMessage> {
  const drawn = messages.filter((message) => !silent(message))
  return Arr.findFirstIndex(drawn, (message) => message.id === messageID).pipe(
    Option.filter((at) => Option.exists(Arr.get(drawn, at), rowNotice)),
    Option.match({
      onNone: (): ReadonlyArray<SyntheticMessage> => [],
      onSome: (at) => stretch(drawn, at, (previous, next) => rowNotice(previous) && rowNotice(next)).filter(rowNotice),
    }),
  )
}

/** The fold notice `messageID` draws in, as a run of work folds: its line, a single notice's too; none for any other message. */
export function noticeFold(messages: ReadonlyArray<Message>, messageID: string): Option.Option<NoticeFold> {
  const run = noticeRun(messages, messageID)
  const glyphs = Arr.dedupe(run.map(noticeGlyph))
  return Option.map(Arr.head(run), (first) => ({
    drawn: first.id === messageID,
    glyph: Option.getOrElse(Option.filter(Arr.head(glyphs), () => glyphs.length === 1), () => "◈"),
    header: noticeTally(run),
    rows: run.map((notice) => ({ glyph: noticeGlyph(notice), text: titleOf(notice) })),
  }))
}
