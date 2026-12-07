// The dock's tab line, without rendering: the session's counts on one line,
// with every tab that has rows one piece of it, in the order they always take
// (subagents, jobs, automations); the notices' count after them as text, since
// no tab lists it. Full words while they fit (`12 subagents  ·  10 jobs  ·
// 5 automations`); short ones when they do not (`12 sub · 10 job · 5 auto`);
// and past that a window of whole counts that follows the selected tab, an
// arrow at each cut edge saying more lie that way. The hints at the line's
// right end take what the tabs leave and never a cell of one (tui/chrome.tsx).
import { Array as Arr, Option } from "effect"
import { HOME_TAB } from "./dock.ts"
import { windowOf } from "./marquee.ts"

/** The narrowest line the dock draws: below it not even one tab's count fits beside its arrows. */
export const TAB_LINE_MIN = 20

/** Between the counts in full words. */
export const FULL_SEP = "  ·  "
/** Between the counts short. */
export const SHORT_SEP = " · "
/** Between the last count and the notices', full or short. */
export const NOTICE_SEP = " · "
/** The arrow at a cut edge, saying the line goes on that way. */
export const LEFT_MARK = "◀"
export const RIGHT_MARK = "▶"
/** The mark a cut count ends with. */
const CUT = "…"

/** The arrow for a cut edge, its side's. */
export function markText(side: "left" | "right"): string {
  if (side === "left") return LEFT_MARK
  return RIGHT_MARK
}

/** A colour the line's counts take: the tabs' success, the notices' warning when nothing else is pending, a quiet zero. */
export type LineTone = "success" | "warning" | "muted"

/** What the line counts: the subagents, the jobs (none: no tab), the pending automations and the unread notices. */
export type TabCounts = {
  readonly subagents: number
  readonly jobs: Option.Option<number>
  readonly automations: number
  readonly notices: number
}

/** One thing the line draws: a tab's count (a click opens it), the notices' count, a separator, or a cut edge's arrow. */
export type Piece =
  | { readonly kind: "tab"; readonly tab: string; readonly lead: string; readonly tone: LineTone; readonly text: string }
  | { readonly kind: "notice"; readonly tone: LineTone; readonly text: string }
  | { readonly kind: "sep"; readonly text: string }
  | { readonly kind: "mark"; readonly side: "left" | "right" }

/** How the line reads: every word, every word short, or a window of whole counts. */
export type Labels = "full" | "short" | "window"

/** The line as it draws, the cells it takes, and the cells it leaves for the hints. */
export type TabLine = {
  readonly pieces: ReadonlyArray<Piece>
  readonly used: number
  readonly room: number
  readonly labels: Labels
}

/** One count before it is placed. `sep` is what draws before it (the first count's is not drawn). */
type Item = {
  readonly tab: Option.Option<string>
  readonly lead: string
  readonly tone: LineTone
  readonly text: string
  readonly sep: string
}

/** `1 subagent` / `2 subagents`; short, `1 sub` / `2 sub`, `1 notice` / `2 notices`. */
function count(shown: number, one: string, many: string, shortOne: string, shortMany: string, full: boolean): string {
  const word = (single: string, plural: string) => {
    if (shown === 1) return single
    return plural
  }
  if (!full) return `${shown} ${word(shortOne, shortMany)}`
  return `${shown} ${word(one, many)}`
}

/** A tone by a count: the success colour while any, the muted one at zero. */
function liveTone(shown: number): LineTone {
  if (shown > 0) return "success"
  return "muted"
}

/** The notices' tone: the success one while automations are pending with them, else the warning one. */
function noticeTone(automations: number): LineTone {
  if (automations > 0) return "success"
  return "warning"
}

/** The separator the counts take: the wide one in full words, the short one between short. */
function separator(full: boolean): string {
  if (full) return FULL_SEP
  return SHORT_SEP
}

/** The counts the line names, in their fixed order, in `full` words or short. */
function itemsOf(counts: TabCounts, labels: "full" | "short"): ReadonlyArray<Item> {
  const full = labels === "full"
  const group = separator(full)
  const out: Array<Item> = [
    {
      tab: Option.some(HOME_TAB),
      lead: "◆ ",
      tone: liveTone(counts.subagents),
      text: count(counts.subagents, "subagent", "subagents", "sub", "sub", full),
      sep: group,
    },
  ]
  if (Option.isSome(counts.jobs)) out.push({ tab: Option.some("jobs"), lead: "", tone: "success", text: count(counts.jobs.value, "job", "jobs", "job", "job", full), sep: group })
  if (counts.automations > 0)
    out.push({
      tab: Option.some("automations"),
      lead: "",
      tone: "success",
      text: count(counts.automations, "automation", "automations", "auto", "auto", full),
      sep: group,
    })
  if (counts.notices > 0)
    out.push({
      tab: Option.none(),
      lead: "",
      tone: noticeTone(counts.automations),
      text: count(counts.notices, "notice", "notices", "notice", "notices", full),
      sep: NOTICE_SEP,
    })
  return out
}

/** The cells a text takes, as the marquee counts them. */
const cells = (text: string) => Bun.stringWidth(text)

/** The cells an item takes with its lead. */
const cellsOfItem = (item: Item) => cells(`${item.lead}${item.text}`)

/** The cells of items `from`..`to` drawn together, each after its separator. */
function cellsOfRange(items: ReadonlyArray<Item>, from: number, to: number): number {
  let sum = 0
  for (let at = from; at <= to; at++) {
    const item = Arr.get(items, at)
    if (Option.isNone(item)) continue
    sum += cellsOfItem(item.value)
    if (at > from) sum += cells(item.value.sep)
  }
  return sum
}

/** `text` cut to `room` cells with an ellipsis, a wide glyph never split: the marquee's own window, then its end. */
function cut(text: string, room: number): string {
  if (cells(text) <= room) return text
  if (room <= 0) return ""
  if (room === 1) return CUT
  return `${windowOf([{ text, kind: 0 }], 0, room - 1).map((run) => run.text).join("").trimEnd()}${CUT}`
}

/** The cells a piece takes. */
function cellsOfPiece(piece: Piece): number {
  if (piece.kind === "tab") return cells(`${piece.lead}${piece.text}`)
  if (piece.kind === "mark") return cells(markText(piece.side))
  return cells(piece.text)
}

/** The cells the pieces take. */
export const cellsOfPieces = (pieces: ReadonlyArray<Piece>): number => pieces.reduce((sum, piece) => sum + cellsOfPiece(piece), 0)

/** The pieces of items `from`..`to`, an arrow at each edge the line is cut at. */
function piecesOf(items: ReadonlyArray<Item>, from: number, to: number): ReadonlyArray<Piece> {
  const out: Array<Piece> = []
  if (from > 0) out.push({ kind: "mark", side: "left" })
  for (let at = from; at <= to; at++) {
    const found = Arr.get(items, at)
    if (Option.isNone(found)) continue
    const item = found.value
    if (at > from) out.push({ kind: "sep", text: item.sep })
    if (Option.isSome(item.tab)) out.push({ kind: "tab", tab: item.tab.value, lead: item.lead, tone: item.tone, text: item.text })
    else out.push({ kind: "notice", tone: item.tone, text: item.text })
  }
  if (to < items.length - 1) out.push({ kind: "mark", side: "right" })
  return out
}

/** Where the selected tab's item sits; the first when its tab has no count now. */
function indexOf(items: ReadonlyArray<Item>, selected: string): number {
  const found = items.findIndex((item) => Option.exists(item.tab, (tab) => tab === selected))
  if (found >= 0) return found
  return 0
}

/** The line finished: its pieces, their cells, and the room the hints may take after them. */
function line(pieces: ReadonlyArray<Piece>, width: number, labels: Labels): TabLine {
  const used = cellsOfPieces(pieces)
  return { pieces, used, room: Math.max(0, width - used), labels }
}

/**
 * The dock's tab line at `width` cells with the caret on `selected`: the full words or the short ones when they fit, else
 * a window of whole counts that holds the selected one, an arrow at each cut edge. Every count keeps its number; only a
 * count too wide for the whole line is cut, at its end. The selected tab is always drawn whole while a count fits.
 */
export function tabLine(counts: TabCounts, width: number, selected: string): TabLine {
  const room = Math.max(0, width)
  const full = itemsOf(counts, "full")
  const wide = piecesOf(full, 0, full.length - 1)
  if (cellsOfPieces(wide) <= room) return line(wide, room, "full")
  const short = itemsOf(counts, "short")
  const brief = piecesOf(short, 0, short.length - 1)
  if (cellsOfPieces(brief) <= room) return line(brief, room, "short")
  // A window of whole counts, the widest that holds the selected one, from the earliest start that does.
  const at = indexOf(short, selected)
  let from = at
  let to = at
  for (let start = 0; start <= at; start++)
    for (let end = at; end < short.length; end++) {
      const marks = Number(start > 0) + Number(end < short.length - 1)
      if (cellsOfRange(short, start, end) + marks > room) continue
      if (end - start > to - from) {
        from = start
        to = end
      }
    }
  if (cellsOfRange(short, from, to) + Number(from > 0) + Number(to < short.length - 1) <= room) return line(piecesOf(short, from, to), room, "window")
  // Not one whole count fits beside the arrows: the selected one, cut at its end and still counted.
  const found = Arr.get(short, at)
  if (Option.isNone(found)) return line([], room, "window")
  const item = found.value
  const marks = Number(at > 0) + Number(at < short.length - 1)
  const text = cut(`${item.lead}${item.text}`, room - marks)
  const pieces: Array<Piece> = []
  if (at > 0) pieces.push({ kind: "mark", side: "left" })
  if (Option.isSome(item.tab)) pieces.push({ kind: "tab", tab: item.tab.value, lead: "", tone: item.tone, text })
  else pieces.push({ kind: "notice", tone: item.tone, text })
  if (at < short.length - 1) pieces.push({ kind: "mark", side: "right" })
  return line(pieces, room, "window")
}
