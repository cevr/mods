// The one-row notices other programs put in a session (the host's notice
// row: `◈ shell bun test finished`, `◈ monitor w1 changed · …`, `✉ …`, `◎ …`),
// folded as a run of work is: a run of them with no other drawn row between
// reads as one line that tallies them by kind (`◈ 11 calls finished, 2 monitors`),
// a settled-calls letter as the calls it names, never as handles,
// a single one too; the first notice of the run draws it and the rest draw
// nothing. Opened (a click, or Ctrl+O's last level) it shows each notice's own
// row under it, as the host drew it. A worker's, shell's or script's stop
// notice is one more kind of the run (`● 1 shell finished`), its answer shown
// only once the line opens; a failure keeps its count in the error tone and
// the line's glyph `✗`. A stop notice drawn as a node of the call group
// above it is no member and breaks the run. At the low verbosity a notice in
// a stretch of work counts in the host's one activity row instead, by the
// same nouns (`activityWords`); only a stretch with no work keeps the run's
// line. The owner's answers to background questions are no notice of a run
// and count in no activity row: they draw their own row (answer.ts), which
// ends a run and a stretch as a prompt does. Drawing only: each message stays
// as it was delivered.
import { envelopes } from "@dotfiles/opencode-subagents/envelope"
import { Array as Arr, Match, Option, Order, Predicate, Schema } from "effect"
import { letterAnswers, ownerAnswers } from "./answer.ts"
import { stretch } from "./burst.ts"
import { canonical, toolPreview } from "./call.ts"
import type { LeadTone, Run } from "./group.ts"
import { keepOf, kept, sameItems, type Keep } from "./keep.ts"
import { placesAmong } from "./places.ts"
import type { Fields, Message, SyntheticMessage } from "./session.ts"

/** Where a stop notice comes from: a worker, a background shell, a script (the completion slot draws it). */
const STOPS = new Set(["subagent", "shell", "codemode"])

/** The widest a run's tally reads before it is only counted (`14 notices`): a 40-column screen, less the gutter and glyph. */
export const TALLY_WIDTH = 36

/** One notice of an opened run: a stop notice draws its own group (tui/notice.tsx), any other its glyph and title. */
export type NoticeRow = { readonly id: string; readonly stop: boolean; readonly glyph: string; readonly text: string }

/** A run of notices as the message that carries it draws it. */
export type NoticeFold = {
  /** Whether this message draws the run's line: the first of the run. */
  readonly drawn: boolean
  /** `✗` in the error tone when a member failed; `●` for stop notices alone; else the host's notice glyph. */
  readonly glyph: { readonly char: string; readonly tone: LeadTone }
  /** The tally (`11 calls finished, 2 monitors`, failures last in the error tone), or the count past TALLY_WIDTH (`14 notices`). */
  readonly header: ReadonlyArray<Run>
  /** Each notice's own row, in order, for the opened line. */
  readonly rows: ReadonlyArray<NoticeRow>
}

/** A member the caller sees drawn elsewhere: a stop notice that is a node of the call group above, or in the activity row. */
export type Elsewhere = (message: SyntheticMessage) => boolean

const fieldsOf = (message: SyntheticMessage): Fields => Option.getOrElse(Option.fromUndefinedOr(message.metadata), (): Fields => ({}))
const textOf = (fields: Fields, key: string) => Option.liftPredicate(fields[key], Predicate.isString)
const sourceOf = (message: SyntheticMessage) => Option.getOrElse(textOf(fieldsOf(message), "source"), () => "")
const titleOf = (message: SyntheticMessage) => Option.getOrElse(Option.fromUndefinedOr(message.description), () => "").trim()

/** One result a digest carries, as the notice it was before the digest folded it. */
export type DigestResult = {
  readonly id?: string
  readonly description?: string
  readonly metadata: Fields
  readonly text: string
}

const DigestEntry = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})
const digestEntries = Schema.decodeUnknownOption(Schema.Array(DigestEntry))

/** The full texts a digest's index names, each after its `#n kind id` line, by the host's digest format. */
const digestBlocks = (text: string): ReadonlyArray<string> => {
  const lines = text.split("\n")
  const starts: number[] = []
  for (let at = 0; at < lines.length; at++) if (/^#\d+ \S+ \S+$/.test(lines[at]!)) starts.push(at + 1)
  if (starts.length === 0) return []
  return starts.map((start, index) => {
    let end = lines.length
    if (index + 1 < starts.length) end = starts[index + 1]! - 1
    return lines.slice(start, end).join("\n").trim()
  })
}

/**
 * The results a digest message (`metadata.results`, the fork's background digest) carries, in order, each as the
 * notice it would have been alone (kind and state in `metadata`, its description and full text). Empty for any other
 * message, and for a digest stored before the host wrote them.
 */
export const digestResults = (message: SyntheticMessage): ReadonlyArray<DigestResult> => {
  const entries = Option.getOrElse(digestEntries(fieldsOf(message).results), () => [])
  if (entries.length === 0) return []
  const blocks = digestBlocks(message.text)
  let bodies: ReadonlyArray<string> = envelopes(message.text).map((each) => each.body)
  if (blocks.length === entries.length) bodies = blocks
  return entries.map((entry, index): DigestResult => {
    const metadata = Option.getOrElse(Option.fromUndefinedOr(entry.metadata), (): Fields => ({}))
    const text = Option.getOrElse(Option.fromUndefinedOr(bodies[index]), () => "")
    const description = Option.fromUndefinedOr(entry.description)
    return Option.match(Option.fromUndefinedOr(entry.id), {
      onNone: () =>
        Option.match(description, {
          onNone: () => ({ metadata, text }),
          onSome: (description) => ({ metadata, text, description }),
        }),
      onSome: (id) =>
        Option.match(description, {
          onNone: () => ({ metadata, text, id }),
          onSome: (description) => ({ metadata, text, id, description }),
        }),
    })
  })
}

/** Whether a message is the fork's digest of background results. */
export const isDigest = (message: Message): message is SyntheticMessage =>
  message.type === "synthetic" && digestResults(message).length > 0

/** Whether a message is a notice another program put in the session, with a title: the host draws it as a row. */
export function rowNotice(message: Message): message is SyntheticMessage {
  return message.type === "synthetic" && titleOf(message) !== ""
}

/** Whether a notice is a worker's, shell's or script's stop notice. */
const stopNotice = (message: SyntheticMessage) => STOPS.has(sourceOf(message)) || isDigest(message)

/** An idle marker that carries an error: the host draws it as a row. */
const failedIdle = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }))
const idleFailed = kept((idle: Message) => Option.isSome(failedIdle(idle)))

/** Whether a message draws no row at all: an idle marker without an error, a notice without a title. */
const silent = (message: Message, keep: Keep): boolean =>
  Match.value(message).pipe(
    Match.when({ type: "idle" }, (idle) => !idleFailed(idle, keep)),
    Match.when({ type: "synthetic" }, (notice) => titleOf(notice) === ""),
    Match.orElse(() => false),
  )

/** The messages of a transcript that draw a row, in order, with each one's place among them by its id. */
type Drawn = { readonly list: ReadonlyArray<Message>; readonly places: ReadonlyMap<string, number> }

/** The same value until one comes, goes or starts or stops drawing. */
const drawnIn = kept(
  (messages: ReadonlyArray<Message>, keep): Drawn => {
    const list = messages.filter((message) => !silent(message, keep))
    return { list, places: placesAmong(list) }
  },
  (last, next) => sameItems(last.list, next.list),
)
const drawnOf = (messages: ReadonlyArray<Message>, messageID: string) => {
  const { list, places } = drawnIn(messages, keepOf(messages))
  return { drawn: list, at: Option.getOrElse(Option.fromUndefinedOr(places.get(messageID)), () => -1) }
}

const described = Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }))

/** The words of the host's own notice row (an instructions message): its description, else what the host says. */
export const hostNoticeText = (message: Option.Option<Message>): string =>
  Option.getOrElse(
    Option.map(Option.flatMap(message, described), (found) => found.description),
    () => "Instructions updated",
  )

/** The glyph the host's notice row draws: `◎` a goal, `✉` mail, `◈` the rest. */
export const noticeGlyph = (message: SyntheticMessage): string => {
  const results = digestResults(message)
  if (results.length > 0) {
    const glyphs = Arr.dedupe(results.map((result) => noticeGlyph({ ...message, description: result.description, metadata: result.metadata })))
    return Option.getOrElse(Option.filter(Arr.head(glyphs), () => glyphs.length === 1), () => "◈")
  }
  return Match.value(sourceOf(message)).pipe(
    Match.when("goal", () => "◎"),
    Match.when("mail", () => "✉"),
    Match.when("subagent", () => "●"),
    Match.when("shell", () => "●"),
    Match.when("codemode", () => "●"),
    Match.orElse(() => "◈"),
  )
}

/** A kind's words: one and more. */
type Noun = { readonly one: string; readonly other: string }
const noun = (one: string, other = `${one}s`): Noun => ({ one, other })
const NOUNS = {
  wake: noun("wake"),
  monitor: noun("monitor"),
  job: noun("job"),
  latch: noun("latch", "latches"),
  message: noun("message"),
  goal: noun("goal update"),
  agent: noun("agent result"),
  question: noun("question"),
  notice: noun("notice"),
  shellFinished: noun("shell finished", "shells finished"),
  shellCancelled: noun("shell cancelled", "shells cancelled"),
  shellFailed: noun("shell failed", "shells failed"),
  agentFinished: noun("agent finished", "agents finished"),
  agentCancelled: noun("agent cancelled", "agents cancelled"),
  agentFailed: noun("agent failed", "agents failed"),
  scriptFinished: noun("script finished", "scripts finished"),
  scriptCancelled: noun("script cancelled", "scripts cancelled"),
  scriptFailed: noun("script failed", "scripts failed"),
  callFinished: noun("call finished", "calls finished"),
  callCancelled: noun("call cancelled", "calls cancelled"),
  callFailed: noun("call failed", "calls failed"),
  callEnded: noun("call ended", "calls ended"),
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

/** How a stop notice ended (its metadata's `state`): the host words `completed` or none as finished. */
type Ending = "finished" | "cancelled" | "failed"
const endingOf = (fields: Fields): Ending =>
  Match.value(Option.getOrElse(textOf(fields, "state"), () => "")).pipe(
    Match.when("error", (): Ending => "failed"),
    Match.when("cancelled", (): Ending => "cancelled"),
    Match.orElse((): Ending => "finished"),
  )
const STOP_KINDS = {
  shell: { finished: "shellFinished", cancelled: "shellCancelled", failed: "shellFailed" },
  agent: { finished: "agentFinished", cancelled: "agentCancelled", failed: "agentFailed" },
  script: { finished: "scriptFinished", cancelled: "scriptCancelled", failed: "scriptFailed" },
  call: { finished: "callFinished", cancelled: "callCancelled", failed: "callFailed" },
} satisfies Record<string, Record<Ending, Kind>>
const FAILED: ReadonlySet<Kind> = new Set(["shellFailed", "agentFailed", "scriptFailed", "callFailed"])
const CANCELLED: ReadonlySet<Kind> = new Set(["shellCancelled", "agentCancelled", "scriptCancelled", "callCancelled"])

/** A background call's end as its letter tells it (wake/handle.ts `letterOf`): its tool, what it ran, and how it ended. */
const Settled = Schema.Struct({
  disposition: Schema.optionalKey(Schema.String),
  tool: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  record: Schema.optionalKey(
    Schema.Struct({
      tool: Schema.optionalKey(Schema.String),
      status: Schema.optionalKey(Schema.String),
      input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
})
type Settled = typeof Settled.Type
const settledList = Schema.decodeUnknownOption(Schema.Array(Settled))
const moreOf = Schema.decodeUnknownOption(Schema.Number)

/** The calls a settled-calls letter names, each as the work it was; none for any other notice, or a letter that names none. */
const settledCalls = (message: SyntheticMessage): ReadonlyArray<Settled> =>
  Option.getOrElse(
    Option.flatMap(Option.liftPredicate(message, (notice) => sourceOf(notice) === "handles"), (notice) => settledList(fieldsOf(notice).handles)),
    (): ReadonlyArray<Settled> => [],
  )

/** How a settled call ended, by its record when the letter kept it, else by its disposition: a loss is a failure, a refusal a cancel. */
const settledEnding = (call: Settled): Ending =>
  Match.value(call.record?.status ?? call.disposition ?? "").pipe(
    Match.whenOr("error", "failed", "lost", (): Ending => "failed"),
    Match.when("declined", (): Ending => "cancelled"),
    Match.orElse((): Ending => "finished"),
  )
/** The words a settled call ends with: a lost or refused call says so. */
const settledWord = (call: Settled): string =>
  Match.value(call.disposition ?? "").pipe(
    Match.when("lost", () => "lost"),
    Match.when("declined", () => "declined"),
    Match.orElse(() => settledEnding(call)),
  )
const settledTool = (call: Settled) => canonical(call.record?.tool ?? call.tool ?? "")
/** A settled call's family, as a stop notice's: a shell, an agent, or any other call. */
const settledKind = (call: Settled): Kind =>
  Match.value(settledTool(call)).pipe(
    Match.when("shell", () => STOP_KINDS.shell[settledEnding(call)]),
    Match.when("subagent", () => STOP_KINDS.agent[settledEnding(call)]),
    Match.orElse(() => STOP_KINDS.call[settledEnding(call)]),
  )
/** A settled call as the work it was: its tool and what it ran (`shell bun test finished`), else `call finished`. */
const settledText = (call: Settled): string => {
  const tool = settledTool(call)
  const ran = Option.getOrElse(
    Option.orElse(
      Option.map(Option.fromUndefinedOr(call.record?.input), (input) => toolPreview(tool, input)),
      () => Option.fromUndefinedOr(call.note),
    ),
    () => "",
  )
  const name = Option.getOrElse(Option.liftPredicate(tool, (each) => each !== ""), () => "call")
  return [name, oneLineOf(ran), settledWord(call)].filter((word) => word !== "").join(" ")
}
const oneLineOf = (text: string) => text.replace(/\s+/g, " ").trim()

/** A settled-calls letter's row: each call as the work it was, then how many more it counted. */
const settledRow = (message: SyntheticMessage, calls: ReadonlyArray<Settled>): string => {
  const more = Option.getOrElse(Option.filter(moreOf(fieldsOf(message).more), (count) => count > 0), () => 0)
  return [...calls.map(settledText), ...Arr.filter([`+${more} more`], () => more > 0)].join(" · ")
}

/** A settled-calls letter that names no call: how many background calls ended, from its title (`3 handles settled`). */
const HANDLES = /^(\d+) handles? settled$/
const unnamedCount = (message: SyntheticMessage): number =>
  Option.getOrElse(Option.map(Option.fromNullishOr(HANDLES.exec(titleOf(message))), (found) => Number(found[1])), () => 1)
const unnamedRow = (message: SyntheticMessage): string =>
  Match.value(unnamedCount(message)).pipe(
    Match.when(1, () => "1 background call ended"),
    Match.orElse((count) => `${count} background calls ended`),
  )

const one = (kind: Kind): ReadonlyArray<Count> => [[kind, 1]]

/**
 * What one notice counts as, by kind: a settled-handles letter its handles, wakes due together each wake by its
 * kind, mail a message, a goal's note a goal update, a pane worker's result an agent result, a subagent's question or
 * its answer a question, a stop notice its actor and ending (`shell failed`, `agent finished`), anything else a notice.
 */
export function noticeCounts(message: SyntheticMessage): ReadonlyArray<Count> {
  const results = digestResults(message)
  if (results.length > 0)
    return results.flatMap((result) =>
      noticeCounts({ ...message, description: result.description, metadata: result.metadata }),
    )
  const fields = fieldsOf(message)
  return Match.value(sourceOf(message)).pipe(
    Match.when("handles", () =>
      Arr.match(settledCalls(message), {
        onEmpty: (): ReadonlyArray<Count> => [["callEnded", unnamedCount(message)]],
        onNonEmpty: (calls): ReadonlyArray<Count> => {
          const more = Option.getOrElse(Option.filter(moreOf(fields.more), (count) => count > 0), () => 0)
          return [...calls.map((call): Count => [settledKind(call), 1]), ...Arr.filter([["callEnded", more] as const], () => more > 0)]
        },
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
    Match.when("shell", () => one(STOP_KINDS.shell[endingOf(fields)])),
    Match.when("subagent", () => one(STOP_KINDS.agent[endingOf(fields)])),
    Match.when("codemode", () => one(STOP_KINDS.script[endingOf(fields)])),
    Match.orElse(() => one("notice")),
  )
}

const said = (kind: Kind, count: number) =>
  `${count} ${Match.value(count).pipe(
    Match.when(1, () => NOUNS[kind].one),
    Match.orElse(() => NOUNS[kind].other),
  )}`

const toneOf = (kind: Kind): Run["tone"] =>
  Match.value(kind).pipe(
    Match.when((each: Kind) => FAILED.has(each), (): Run["tone"] => "error"),
    Match.when((each: Kind) => CANCELLED.has(each), (): Run["tone"] => "warning"),
    Match.orElse((): Run["tone"] => "muted"),
  )
/** Where a kind sorts: what went well first, then what was cancelled, the failures last. */
const rankOf = (kind: Kind) =>
  Match.value(toneOf(kind)).pipe(
    Match.when("error", () => 2),
    Match.when("warning", () => 1),
    Match.orElse(() => 0),
  )

const COMMA: Run = { text: ", ", tone: "muted" }

/**
 * A run's words: each kind once, the largest count first (ties in the order they came), then the cancelled, the
 * failures last in the error tone. Past TALLY_WIDTH the rest is only counted (`14 notices`), the cancelled and
 * failed still said, so a failure never folds out of sight.
 */
export function noticeTally(notices: ReadonlyArray<SyntheticMessage>): ReadonlyArray<Run> {
  const counts = notices.flatMap(noticeCounts)
  const totals = Arr.dedupe(counts.map(([kind]) => kind)).map(
    (kind): Count => [kind, Arr.reduce(counts.filter(([seen]) => seen === kind), 0, (sum, [, count]) => sum + count)],
  )
  const sorted = Arr.sort(
    totals,
    Order.combine(
      Order.mapInput(Order.Number, ([kind]: Count) => rankOf(kind)),
      Order.mapInput(Order.Number, ([, count]: Count) => -count),
    ),
  )
  const pieces = (items: ReadonlyArray<Count>) => items.map(([kind, count]): Run => ({ text: said(kind, count), tone: toneOf(kind) }))
  const joined = (runs: ReadonlyArray<Run>) => runs.flatMap((run, index): ReadonlyArray<Run> => [...Arr.filter([COMMA], () => index > 0), run])
  const whole = pieces(sorted)
  const flagged = pieces(sorted.filter(([kind]) => rankOf(kind) > 0))
  const counted: Run = { text: said("notice", notices.length), tone: "muted" }
  return Option.getOrElse(
    Option.liftPredicate(joined(whole), (runs) => runs.map((run) => run.text).join("").length <= TALLY_WIDTH),
    () => joined([counted, ...flagged]),
  )
}

/** A notice's own row, as an opened run or the host's opened activity row draws it. */
export const noticeRow = (notice: SyntheticMessage): NoticeRow => ({
  id: notice.id,
  stop: stopNotice(notice),
  glyph: noticeGlyph(notice),
  text: noticeTitle(notice),
})

/** A notice's words: a settled-calls letter as the work it names (never its handles), any other its title. */
const noticeTitle = (notice: SyntheticMessage): string =>
  Match.value(sourceOf(notice)).pipe(
    Match.when("handles", () =>
      Arr.match(settledCalls(notice), { onEmpty: () => unnamedRow(notice), onNonEmpty: (calls) => settledRow(notice, calls) }),
    ),
    Match.orElse(() => titleOf(notice)),
  )

/** One kind a notice counts as in the host's activity row: its words, how many, and a failure's or a cancel's tone. */
export type ActivityWord = { readonly one: string; readonly other: string; readonly count: number; readonly tone?: "error" | "warning" }

const toneWord = (kind: Kind): Pick<ActivityWord, "tone"> =>
  Match.value(toneOf(kind)).pipe(
    Match.when("error", (): Pick<ActivityWord, "tone"> => ({ tone: "error" })),
    Match.when("warning", (): Pick<ActivityWord, "tone"> => ({ tone: "warning" })),
    Match.orElse((): Pick<ActivityWord, "tone"> => ({})),
  )

/**
 * What a program's notice counts as in the host's activity row (the fork's layout `transcript.activityItem`), with
 * the same nouns as a run's tally (`2 calls finished`, `1 shell failed` in the error tone); none for any other message and
 * for an instruction load, which the host counts itself. The host counts each in the row of the stretch of work it
 * stands in; a stretch with no work leaves its notices to the run's line (`noticeFold`).
 */
export function activityWords(message: Message): Option.Option<ReadonlyArray<ActivityWord>> {
  return Option.liftPredicate(message, rowNotice).pipe(
    Option.filter((notice) => !("instruction" in fieldsOf(notice)) && letterAnswers(notice).length === 0),
    Option.map((notice) =>
      noticeCounts(notice).map(([kind, count]): ActivityWord => ({ one: NOUNS[kind].one, other: NOUNS[kind].other, count, ...toneWord(kind) })),
    ),
  )
}

/**
 * `activityWords` as the host's layout `transcript.activityItem` answers: a notice of one kind as one noun, since a host
 * from before the stretch fold reads one noun (`one`, `other`) and takes no list, and the fold's host reads a lone noun
 * as a list of one; a notice of several kinds as the list.
 */
export function activityItem(message: Message) {
  return Option.getOrUndefined(
    Option.map(activityWords(message), (words) =>
      Option.getOrElse(
        Option.filter(Arr.head(words), () => words.length === 1),
        (): ActivityWord | ReadonlyArray<ActivityWord> => words,
      ),
    ),
  )
}

/**
 * The run notice `messageID` belongs to: the notices next to it with nothing drawn between (an idle marker or an
 * untitled notice is no row), and none for any other message or one drawn `elsewhere`. Any drawn row breaks a run: a
 * prompt, a step, a compaction, the host's own notices, a stop notice drawn elsewhere.
 */
export function noticeRun(messages: ReadonlyArray<Message>, messageID: string, elsewhere: Elsewhere = () => false): ReadonlyArray<SyntheticMessage> {
  const member = (message: Message): message is SyntheticMessage =>
    rowNotice(message) && !elsewhere(message) && ownerAnswers(messages, message).length === 0
  const { drawn, at: place } = drawnOf(messages, messageID)
  return Option.some(place).pipe(
    Option.filter((at) => Option.exists(Arr.get(drawn, at), member)),
    Option.match({
      onNone: (): ReadonlyArray<SyntheticMessage> => [],
      onSome: (at) => stretch(drawn, at, (previous, next) => member(previous) && member(next)).filter(member),
    }),
  )
}

/**
 * Whether the row of `messageID`, a notice's, opens with a blank row: the host stacks a notice tight under a notice's
 * row (detail.ts `rowGap`), which suits a run's folded members but not a row that stands apart from it, as the
 * owner's answer does (answer.ts). True when the drawn message above is a notice the host draws as its own row, not
 * one it counts in the activity row of a stretch of work (at the low verbosity a stretch holds the counted notices
 * back to the nearest row that is no work: a call or a thought makes it work).
 */
export function underNoticeRow(messages: ReadonlyArray<Message>, messageID: string): boolean {
  const { drawn, at } = drawnOf(messages, messageID)
  if (at < 1 || !Option.exists(Arr.get(drawn, at - 1), rowNotice)) return false
  const before = drawn.slice(0, at).toReversed()
  const stretchEnd = Arr.findFirst(before, (message) => Option.isNone(activityWords(message)))
  return Option.match(stretchEnd, {
    onNone: () => true,
    onSome: (end) =>
      end.type !== "assistant" ||
      !Option.exists(
        Arr.findLast(end.content, (part) => part.type === "tool" || (Predicate.isString(part.text) && part.text.trim() !== "")),
        (part) => part.type === "tool" || part.type === "reasoning",
      ),
  })
}

/** Whether the drawn message just above `messageID` is a letter of the owner's answers, which the host stacks a notice tight under. */
export function underAnswerRow(messages: ReadonlyArray<Message>, messageID: string): boolean {
  const { drawn, at } = drawnOf(messages, messageID)
  return at > 0 && Option.exists(Arr.get(drawn, at - 1), (above) => ownerAnswers(messages, above).length > 0)
}

/** The fold notice `messageID` draws in, as a run of work folds: its line, a single notice's too; none for any other message. */
export function noticeFold(messages: ReadonlyArray<Message>, messageID: string, elsewhere: Elsewhere = () => false): Option.Option<NoticeFold> {
  const run = noticeRun(messages, messageID, elsewhere)
  const glyphs = Arr.dedupe(run.map(noticeGlyph))
  const failed = run.flatMap(noticeCounts).some(([kind]) => FAILED.has(kind))
  const shared = Option.getOrElse(Option.filter(Arr.head(glyphs), () => glyphs.length === 1), () => "◈")
  return Option.map(Arr.head(run), (first) => ({
    drawn: first.id === messageID,
    glyph: Option.getOrElse(
      Option.map(Option.liftPredicate(failed, (each) => each), (): NoticeFold["glyph"] => ({ char: "✗", tone: "error" })),
      (): NoticeFold["glyph"] => ({ char: shared, tone: "muted" }),
    ),
    header: noticeTally(run),
    rows: run.map(noticeRow),
  }))
}
