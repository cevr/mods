// What the `queue` tool tells the agent, and the text it answers with: a read
// gives the queue as the agent wrote it, one line per item with its id; a
// change gives the counts and only the items it changed.
import { GLYPHS, type Mark } from "./board.ts"
import { Array as Arr, Option } from "effect"
import { STATES, type Item } from "./item.ts"
import { type Difference, isRead, type QueueInput } from "./queue.ts"

export const DESCRIPTION = [
  "Your live queue: the record of your work in flight. The owner reads it in the sidebar's Queue section and through the queue checks it raises, so your replies carry no queue or next-steps list. Keep it current the moment an item changes: work starts, finishes, gets scheduled, waits on someone, or needs the owner. Prefer a patch (upsert, remove) to rewriting the whole list (set).",
  "One item per running agent, monitor, wait, next step, dated item and owner item.",
  `Each item: id (a short slug you choose and keep), text (one line), state (${STATES.join(", ")}), owner (mine, the default, or other for another session's or agent's work, with who), at (ISO 8601; required for scheduled), ask (the id of the open ask_user_async question it waits on; required for needs-you), detail (a few words: a pane).`,
  "needs-you is what only the owner can do (a decision, a login, an irreversible action): ask it first (ask_user_async) and set ask to the question's id, e.g. ask 'q3'; an item cannot need the owner without an open question they can see. A waiting item says what it waits on: ask (an open question), after, session or at. A write naming an ask that is answered or not open is refused. Done items stay visible for ten minutes.",
  "When you start a subagent, add an item with session set to its sessionID (from the subagent tool's result): the queue then shows that session's live state (running, blocked, done, failed), so leave the item as written while it runs. A subagent without an item does not show in the queue.",
  "The queue reads as a plan, a state machine. When you start a unit or a verifier, set after (the ids it waits on) and on (each outcome and what follows: an item id or a few words), one line each: on {accepted: 'land', changes: 'fix-r2', failed: 'tell owner'}.",
  "The owner can press an item to answer it: give choices (at most 4 {label, description?}, as ask_user_async's options) for the answers you expect, else they pick done, still needed or type their own; the answer arrives as a message 'Owner on queue item <id> (<text>): <answer>', and you decide what follows (set it done, remove it, act), which your next write of the item records.",
  "A queue check note lists items that look stale (a finished subagent, an ended monitor, a needs-you with no open question, an item untouched for hours): check each, then set it done, remove it, or upsert it as it is to mark it checked.",
  "A change answers with the open items counted by state and one line for each item it changed. To read the whole queue, call it with nothing.",
].join("\n\n")

/** `text` of a field an item may leave out: one part of its line, or none. */
const partOf = <A>(value: A | undefined, text: (value: A) => string): ReadonlyArray<string> => Option.toArray(Option.map(Option.fromUndefinedOr(value), text))

/** An item's line up to its text. */
const headOf = (item: Item): string => {
  const whose = Option.match(Option.liftPredicate(item, (each) => each.owner === "other"), {
    onNone: () => "",
    onSome: ({ who }) => `, ${Option.getOrElse(Option.fromUndefinedOr(who), () => "other")}`,
  })
  return `${GLYPHS[item.state satisfies Mark]} ${item.id} [${item.state}${whose}]: ${item.text}`
}

/** What the item waits on itself: its time, session and question. */
const waitsOf = (item: Item): ReadonlyArray<string> => [
  ...partOf(item.at, (at) => `at ${at}`),
  ...partOf(item.session, (session) => `session ${session}`),
  ...partOf(item.ask, (ask) => `ask ${ask}`),
]

/** The item's links to other items. */
const linksOf = (item: Item): ReadonlyArray<string> => [
  ...partOf(item.after, (ids) => `after ${ids.join(", ")}`),
  ...Option.toArray(Option.fromUndefinedOr(item.on)).flatMap((on) => Object.entries(on).map(([outcome, next]) => `on ${outcome} ⇥ ${next}`)),
]

const detailOf = (item: Item) => partOf(item.detail, (detail) => detail)

/** The whole queue, as a read answers it. */
const listing = (items: ReadonlyArray<Item>): string =>
  Arr.match(items, {
    onEmpty: () => "The queue is empty.",
    onNonEmpty: (held) => [`Queue (${held.length}):`, ...held.map((item) => [headOf(item), ...waitsOf(item), ...linksOf(item), ...detailOf(item)].join(" · "))].join("\n"),
  })

/** The open items counted by state, in the states' order; done items are not open. */
const countsOf = (items: ReadonlyArray<Item>): string => {
  const open = items.filter((item) => item.state !== "done")
  const counts = STATES.map((state) => ({ state, count: open.filter((item) => item.state === state).length })).filter(({ count }) => count > 0)
  return Arr.match(open, {
    onEmpty: () => "nothing open",
    onNonEmpty: () => `${open.length} open (${counts.map(({ state, count }) => `${count} ${state}`).join(", ")})`,
  })
}

/**
 * What a change answers: the open items counted, then one line for each item it changed. It never grows with the queue,
 * so a changed item's links are left out: they name items the call did not change.
 */
const changeText = (items: ReadonlyArray<Item>, { written, removed }: Difference): string =>
  Arr.match([...written.map((item) => [headOf(item), ...waitsOf(item), ...detailOf(item)].join(" · ")), ...removed.map((id) => `- ${id} removed`)], {
    onEmpty: () => `Queue: ${countsOf(items)}. No item changed.`,
    onNonEmpty: (lines) => [`Queue: ${countsOf(items)}. Changed:`, ...lines].join("\n"),
  })

/** What the tool answers a call: the whole queue to a read, else only what the call changed. */
export const answerText = (input: QueueInput, items: ReadonlyArray<Item>, difference: Difference): string =>
  Option.match(Option.liftPredicate(input, isRead), { onNone: () => changeText(items, difference), onSome: () => listing(items) })
