// What a search may know of a turn: the text the host's index holds of it (the fork's session/search-index.ts: which
// parts, and how much of each) less all that a read withholds from this caller (recall.ts: `withheldBy`, `mask`, a call
// shown as a summary). A search matches, ranks and quotes this text and nothing else.
//
// Where text is left out a mark stands, a token no query holds, so words on its two sides are never side by side: a
// phrase cannot match across a withheld output, nor across two parts of a turn. A read does not say in which order an
// assistant's texts and calls came, so its texts' paragraphs count as parts when the turn also has calls.
import { Array as Arr, Boolean as Bool, Match, Option, Predicate } from "effect"
import { REDACTED } from "@dotfiles/decider/redact"
import * as Recall from "./recall.ts"

/** The index's columns: a session's title, a compaction's summary, what the user wrote, an assistant's or a shell turn. */
export type Column = "title" | "summary" | "user_text" | "assistant_text"

/** A title's or a turn's searchable text, in the index column that holds it. */
export interface Visible {
  readonly column: Column
  readonly text: string
  /**
   * An assistant's turn with calls that the caller sees whole, nothing withheld, masked or summarised: the host matched
   * it by this same text and knows how its parts follow each other, so the host's word on it is right and tells nothing.
   */
  readonly whole: boolean
}

// The marks are private-use characters: the index's tokenizer takes them as letters.
const MASKED = "\u{FFF00}"
const WITHHELD = "\u{FFF01}"
const BREAK = "\u{FFF02}"
const MARKS = /[\u{FFF00}-\u{FFF03}]/gu

/** `text` with no mark of this module in it: a query, or a text a session holds. */
export const unmarked = (text: string): string => text.replace(MARKS, " ")

/** `text` as an answer shows it: each mark in words. */
export const spelled = (text: string): string => text.replaceAll(MASKED, REDACTED).replaceAll(WITHHELD, "[withheld]").replaceAll(BREAK, "")

/** How much the index holds, in characters: of a turn or title, of a call's input or a shell command, of an output. */
const TURN = 64 * 1024
const INPUT = 8 * 1024
const OUTPUT = 4 * 1024
/** A head this long with no space or line break is a payload, which the index leaves out. */
const PAYLOAD = 200

/** The first `limit` characters of `text`, each secret in them a mark; masked before it is cut, so no cut hides a secret's shape. */
const head = (text: string, limit: number): string => {
  const raw = unmarked(text)
  let out = ""
  let from = 0
  for (const [index, piece] of Recall.mask(raw).split(REDACTED).entries()) {
    const at = raw.indexOf(piece, from)
    if (at < 0 || at > limit) return out
    out += Bool.match(index === 0, { onTrue: () => "", onFalse: () => MASKED }) + raw.slice(at, Math.min(at + piece.length, limit))
    from = at + piece.length
  }
  return out
}

/** Whether the index leaves this text out: a binary or an encoded payload. */
const isPayload = (text: string, limit: number): boolean => {
  const first = text.slice(0, limit)
  return first.includes("\0") || first.includes("\uFFFD") || (first.length >= PAYLOAD && !/[ \n]/.test(first.slice(0, PAYLOAD)))
}
const readable = (text: string, limit: number): string => Bool.match(isPayload(text, limit), { onTrue: () => "", onFalse: () => head(text, limit) })

/** A part of an assistant's turn: its searchable text, and the most characters it takes in the index. */
interface Part {
  readonly text: string
  readonly size: number
}

const textOr = (text?: string): string => Option.getOrElse(Option.fromUndefinedOr(text), () => "")

/** A file in a call's output: the read names it, the index does not hold it. */
const FILE = /^\[file: [^\n]*\]$/gm

const detailPart = (call: Recall.ForkCall): Part => {
  const input = textOr(call.input)
  const output = [call.error, call.output].filter(Predicate.isString).join("\n").replace(FILE, "")
  const size = call.name.length + Math.min(input.length, INPUT) + Math.min(output.length, OUTPUT) + 2
  return Option.match(Recall.withheldBy(call.name, input), {
    onNone: () => ({ size, text: [call.name, readable(input, INPUT), readable(output, OUTPUT)].join("\n") }),
    onSome: () => ({ size, text: [call.name, Bool.match(Recall.isSecretTool(call.name), { onTrue: () => WITHHELD, onFalse: () => readable(input, INPUT) }), WITHHELD].join("\n") }),
  })
}

/** What the fork adds to a call's summary: how much of the input it cut, and that the call failed. */
const SUMMARY_CUT = /… \[(\d+) more chars\](?=\)(?: → error)?$)/
const SUMMARY_FAILED = / → error$/

const summaryPart = (summary: string): Part => {
  const { name, input } = Recall.summaryParts(summary)
  const cut = Option.fromNullishOr(SUMMARY_CUT.exec(input))
  const more = Option.match(cut, { onNone: () => 0, onSome: (found) => Number(found[1]) })
  const size = name.length + Math.min(input.length + more, INPUT) + OUTPUT + 2
  const shown = Recall.mask(unmarked(input)).replace(SUMMARY_FAILED, "").replace(/… \[\d+ more chars\]\)$/, "").replaceAll(REDACTED, MASKED)
  // A cut input with no space in it may go on as a payload, which the index would not hold.
  const unsure = Option.isSome(cut) && !/[ \n]/.test(shown)
  return Option.match(Recall.withheldBy(name, input), {
    onNone: () => ({ size, text: [name, Bool.match(unsure, { onTrue: () => "", onFalse: () => shown })].join("\n") }),
    onSome: () => ({ size, text: [name, WITHHELD].join("\n") }),
  })
}

const callPart = (call: string | Recall.ForkCall): Part => Match.value(call).pipe(Match.when(Predicate.isString, summaryPart), Match.orElse(detailPart))

/**
 * An assistant's turn. The index keeps the turn's first TURN characters in an order the read does not tell, so of a
 * longer turn only what is within them in any order counts.
 */
const assistant = (message: Recall.ForkMessage): string => {
  const text = textOr(message.text)
  const calls = Option.getOrElse(Option.fromUndefinedOr(message.calls), (): ReadonlyArray<string | Recall.ForkCall> => []).map(callPart)
  if (!Arr.isReadonlyArrayNonEmpty(calls)) return head(text, TURN)
  const sizes = calls.map((call) => call.size + 2)
  const before = Math.min(text.length, TURN) + 2
  const total = sizes.reduce((sum, size) => sum + size, 0)
  const kept = calls.filter((_, index) => before + sizes.slice(0, index + 1).reduce((sum, size) => sum + size, 0) <= TURN)
  const said = head(text, Math.max(0, TURN - total)).replaceAll("\n\n", `\n\n${BREAK}\n\n`)
  return [said, ...kept.map((call) => call.text)].join(`\n${BREAK}\n`)
}

/** A shell turn: `$ command`, then its output when the turn was read in full. */
const shell = (text: string, full: boolean): string => {
  const lines = text.replace(/^\$ /, "").split("\n")
  const command = Option.getOrElse(Arr.head(lines), () => "")
  const rest = lines.slice(1).join("\n")
  const shown = head(command, INPUT)
  if (lines.length < 2) return shown
  return Option.match(Recall.withheldBy("shell", command), {
    onSome: () => `${shown}\n${WITHHELD}`,
    // The read does not say where a command of several lines ends: both of its limits hold.
    onNone: () => `${shown}\n${readable(rest, Bool.match(full, { onTrue: () => OUTPUT, onFalse: () => INPUT }))}`,
  })
}

/** Whether a read shows a call in full: its input and output as they stand. */
const shownWhole = (call: string | Recall.ForkCall): boolean =>
  !Predicate.isString(call) && Option.isNone(Recall.withheldBy(call.name, textOr(call.input))) && [call.input, call.error, call.output].filter(Predicate.isString).every((text) => Recall.mask(text) === text)

/** Whether nothing of a turn with calls is withheld, masked or summarised from this caller. */
const isWhole = (message: Recall.ForkMessage): boolean =>
  Recall.mask(textOr(message.text)) === textOr(message.text) && Option.exists(Option.fromUndefinedOr(message.calls), (calls) => calls.length > 0 && calls.every(shownWhole))

/** A turn's searchable text, from the fork's read of it (`full` as the scope rule grants it). */
export const turn = (message: Recall.ForkMessage, full: boolean): Visible =>
  Match.value(message.type).pipe(
    Match.when("user", (): Visible => ({ column: "user_text", text: head(textOr(message.text), TURN), whole: false })),
    Match.when("compaction", (): Visible => ({ column: "summary", text: head(textOr(message.text), TURN), whole: false })),
    Match.when("shell", (): Visible => ({ column: "assistant_text", text: shell(textOr(message.text), full), whole: false })),
    Match.orElse((): Visible => ({ column: "assistant_text", text: assistant(message), whole: isWhole(message) })),
  )

/** What the fork writes for a session with no title, which its index does not hold. */
const UNTITLED = "(untitled)"

/** A session title's searchable text. */
export const title = (text: string): Visible => ({ column: "title", text: Bool.match(text === UNTITLED, { onTrue: () => "", onFalse: () => head(text, TURN) }), whole: false })
