// The ask pinned over the transcript while the reader is scrolled up: the
// prompt the rows at the top of the view answer, as a sticky header, cut to
// one line. Plain functions over the host's message list, the rows the
// fork's session.transcript.overlay slot measures, and the session's prompts
// read apart from the transcript (AskIndex, opencode/asks.ts reads it).
// The owner's answer to a background question is an ask as his typed prompt
// is (answer.ts): pinned as its reply header over the answer, two lines.
import { fit } from "@dotfiles/opencode-subagents/line"
import { Array as Arr, Match, Option } from "effect"
import { ownerAnswers, type OwnerAnswer } from "./answer.ts"
import { keepOf, kept, sameItems } from "./keep.ts"
import { placesOf } from "./places.ts"

/** The fields of a session message the pick reads: a notice's metadata and a step's parts tell an answer letter. */
export type Message = { readonly id: string; readonly type: string; readonly text?: string; readonly metadata?: unknown; readonly content?: unknown }
/** A message with the time it was written, as the host and the server hold it. */
export type Written = Message & { readonly time?: { readonly created: number } }
/** A mounted message's first row, relative to the viewport's top row (negative: above it). */
export type MessageRow = { readonly messageID: string; readonly row: number }

const NO_MESSAGES: ReadonlyArray<Message> = []

/**
 * A prompt the reader wrote: a user message with text, or a letter of his
 * answers to background questions (answer.ts `ownerAnswers`, read against
 * `messages`, the transcript it stands in). Mail, steers from other
 * sessions, completion and compaction notices, an orchestrator's answers,
 * shell runs and skill loads are no asks.
 */
export function isAsk(message: Message, messages: ReadonlyArray<Message> = NO_MESSAGES): boolean {
  return (message.type === "user" && (message.text ?? "").trim() !== "") || ownerAnswers(messages, message).length > 0
}

/** When an ask was written, 0 when nothing says. */
const writtenAt = (ask: Written): number => Option.match(Option.fromUndefinedOr(ask.time), { onNone: () => 0, onSome: (time) => time.created })

/** The asks of a transcript, oldest first: the same list until one comes, goes or stops being one. */
const asksIn = kept((messages: ReadonlyArray<Written>): ReadonlyArray<Written> => messages.filter((message) => isAsk(message, messages)), sameItems)

/** The asks of a transcript at or above its message `messageID`; none when it does not hold that message. */
const asksDownTo = (messages: ReadonlyArray<Written>, messageID: string): ReadonlyArray<Written> => {
  const place = placesOf(messages)
  const at = place(messageID)
  return asksIn(messages, keepOf(messages)).filter((ask) => place(ask.id) <= at)
}

/** The question an answer ask replies to, as its pin and index keep it. */
export type Reply = Pick<OwnerAnswer, "id" | "question" | "matches">

/**
 * An ask's words and, for an answer letter, the answer the pin shows with the question it replies to: its last, the
 * one nearest what follows, or, with `within` (the view's top row is inside the letter's own rows), its first, the
 * one scrolled out above.
 */
function askWords(message: Message, messages: ReadonlyArray<Message>, within = false): { readonly text: string; readonly reply: Option.Option<Reply> } {
  const answers = ownerAnswers(messages, message)
  const shown = Match.value(within).pipe(
    Match.when(true, () => Arr.head(answers)),
    Match.orElse(() => Arr.last(answers)),
  )
  return Option.match(shown, {
    onNone: () => ({ text: textOf(message), reply: Option.none() }),
    onSome: (last) => ({ text: last.answer, reply: Option.some({ id: last.id, question: last.question, matches: last.matches }) }),
  })
}

/** A pin or a prompt with its reply when it has one. */
const withReply = <A extends object>(value: A, reply: Option.Option<Reply>): A & { readonly reply?: Reply } =>
  Option.match(reply, { onNone: () => value, onSome: (each) => ({ ...value, reply: each }) })

/**
 * The prompt that governs the viewport's top row: the newest ask at or above
 * it, `messages` in transcript order. None while the view's top row is above
 * every mounted message (the transcript's start), and none while that ask's
 * own first row is the top row, where it shows itself.
 */
export function governingAsk(messages: ReadonlyArray<Message>, rows: ReadonlyArray<MessageRow>): Message | undefined {
  const top = rows.filter((row) => row.row <= 0).at(-1)
  if (!top) return undefined
  const ask = asksDownTo(messages, top.messageID).at(-1)
  if (!ask) return undefined
  if (rows.find((row) => row.messageID === ask.id)?.row === 0) return undefined
  return ask
}

/** A prompt as the side channel keeps it: its id, when it was written, its text on one line, cut short, and the question an answer replies to. */
export type Prompt = { readonly id: string; readonly time: number; readonly text: string; readonly reply?: Reply }

/**
 * A session's prompts read apart from its transcript (the side channel), newest first: the pages
 * the server listed (`message.list` of `type: "user"`), with the prompts the transcript received
 * since at the head. `next` is the cursor of the next older page, none once the session's start was
 * read; `read` turns true with the first page.
 */
export type AskIndex = {
  readonly prompts: ReadonlyArray<Prompt>
  readonly next: Option.Option<string>
  readonly read: boolean
}

export const EMPTY_INDEX: AskIndex = { prompts: [], next: Option.none(), read: false }

/** Characters of a prompt the index keeps: more than the widest pin shows. */
export const PROMPT_LENGTH = 200

function textOf(message: Message) {
  return Option.getOrElse(Option.fromUndefinedOr(message.text), () => "")
}

/** An ask as the index keeps it, an answer letter with its reply; none for any other message (a prompt of attachments only is no ask). */
export function promptOf(message: Written, messages: ReadonlyArray<Message> = NO_MESSAGES): Option.Option<Prompt> {
  return Option.map(
    Option.liftPredicate(message, (each) => isAsk(each, messages)),
    (ask): Prompt => {
      const words = askWords(ask, messages)
      return withReply(
        {
          id: ask.id,
          time: writtenAt(ask),
          text: words.text.replace(/\s+/g, " ").trim().slice(0, PROMPT_LENGTH),
        },
        words.reply,
      )
    },
  )
}

/** The index with a page of older prompts (newest first) after what it holds, and the cursor after that page. */
export function withPage(index: AskIndex, page: ReadonlyArray<Prompt>, next: Option.Option<string>): AskIndex {
  const known = new Set(index.prompts.map((prompt) => prompt.id))
  return { prompts: [...index.prompts, ...page.filter((prompt) => !known.has(prompt.id))], next, read: true }
}

/**
 * The index with the transcript's loaded prompts newer than its head put at the head: the window
 * holds every prompt as it arrives, so the index learns new prompts without reading again, and
 * keeps them once a re-read window no longer holds them. A loaded prompt older than the head is one
 * a later page brings. Before the first page nothing is kept: that page holds them.
 */
export function withLoaded(index: AskIndex, loaded: ReadonlyArray<Written>): AskIndex {
  if (!index.read) return index
  const newer = (ask: Written) =>
    Option.match(Arr.head(index.prompts), { onNone: () => true, onSome: (head) => writtenAt(ask) > head.time })
  // Only the transcript's asks are looked at, by their time, and only one newer than the head is read for its words.
  const late = asksIn(loaded, keepOf(loaded)).filter(newer)
  if (late.length === 0) return index
  const known = new Set(index.prompts.map((prompt) => prompt.id))
  const fresh = late.filter((ask) => !known.has(ask.id)).flatMap((ask) => Option.toArray(promptOf(ask, loaded)))
  if (fresh.length === 0) return index
  return { ...index, prompts: [...fresh.toReversed(), ...index.prompts] }
}

/** A pinned prompt: its id, when it was written (0 when nothing says), its text, and for an answer the question it replies to (drawn as its header, a line above). */
export type Pinned = { readonly id: string; readonly time: number; readonly text: string; readonly reply?: Reply }
/** What the pin shows, and whether the index must read a page more to know it. */
export type Pin = { readonly ask: Option.Option<Pinned>; readonly wants: boolean }

/** No pin, and no read wanted. */
export const NO_PIN: Pin = { ask: Option.none(), wants: false }

/**
 * The prompt pinned over the transcript: the loaded ask governing the top row (`governingAsk`);
 * when no loaded ask precedes the top message, the newest prompt of the index the window does not
 * hold. The window is the session's newest messages, so every prompt newer than its oldest message
 * is loaded and that prompt is the nearest one above the top. `wants` asks for the first page, or a
 * page more, when the index has no such prompt yet and the session's start is not read.
 */
export function pinnedAsk(loaded: ReadonlyArray<Message>, rows: ReadonlyArray<MessageRow>, index: AskIndex): Pin {
  return Option.match(Arr.last(rows.filter((row) => row.row <= 0)), {
    onNone: () => NO_PIN,
    onSome: (top) => {
      if (asksDownTo(loaded, top.messageID).length > 0) {
        const ask = Option.map(Option.fromUndefinedOr(governingAsk(loaded, rows)), (found) => {
          const words = askWords(found, loaded, found.id === top.messageID)
          return withReply({ id: found.id, time: writtenAt(found), text: words.text }, words.reply)
        })
        return { ask, wants: false }
      }
      const place = placesOf(loaded)
      const older = Arr.findFirst(index.prompts, (prompt) => place(prompt.id) < 0)
      const wants = Option.isNone(older) && (!index.read || Option.isSome(index.next))
      return { ask: Option.map(older, (prompt) => withReply({ id: prompt.id, time: prompt.time, text: prompt.text }, Option.fromUndefinedOr(prompt.reply))), wants }
    },
  })
}

/** Columns the pin's prompt keeps before its stamp is dropped for room. */
export const PIN_TEXT_MIN = 24

/**
 * The pin's line in `width` columns: the prompt on one line and, at its right, the stamp of when it was written.
 * The stamp takes its own columns and a two-column gap; it is dropped when the prompt would keep fewer than
 * `PIN_TEXT_MIN` columns beside it, and a prompt nothing dates has none.
 */
export function pinLine(text: string, stamp: Option.Option<string>, width: number) {
  const kept = Option.filter(stamp, (shown) => width - shown.length - 2 >= PIN_TEXT_MIN)
  const room = Option.match(kept, { onNone: () => width, onSome: (shown) => width - shown.length - 2 })
  return { text: oneLine(text, room), stamp: kept }
}

/** `text` on one line of at most `width` columns: whitespace runs collapse to a space, an ellipsis stands for the rest. */
export function oneLine(text: string, width: number): string {
  return fit(text.replace(/\s+/g, " ").trim(), width)
}
