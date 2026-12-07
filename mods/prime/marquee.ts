// A row too wide for a phone's dock, without rendering: the part after its
// fixed lead (a subagent row's name and track, units.ts `unitParts`) moves
// through the room left as a marquee, a cell a step, pausing at either end, so
// every cell of it reads in turn; the owner's own horizontal scroll (a
// sideways wheel step or shift+wheel, or shift+←/→ on the caret's row) moves it
// by hand and holds it there. A row that fits never moves.

import { Array as Arr, Option } from "effect"

/** A step of the marquee: 4 cells a second, slow enough to read as it moves. */
export const MARQUEE_STEP_MS = 250
/** The steps the marquee rests at either end: two seconds to read the start and the end. */
export const MARQUEE_PAUSE = 8
/** The cells one horizontal wheel step or shift+←/→ moves a row by hand. */
export const SCROLL_STEP = 4

/** A run of text with its kind, as a row's segments are. */
export type Run<K> = { readonly text: string; readonly kind: K }

const graphemes = new Intl.Segmenter([], { granularity: "grapheme" })

/** The cells a grapheme takes on a terminal: a wide glyph two, a combining one none. */
const widthOf = (text: string): number => Bun.stringWidth(text)

/** The cells a row's runs take. */
export const cellsOf = <K,>(runs: ReadonlyArray<Run<K>>): number => runs.reduce((sum, run) => sum + widthOf(run.text), 0)

/** How far a row of `cells` cells can move in `room` cells: none when it fits. */
export const overflowOf = (cells: number, room: number): number => Math.max(0, cells - Math.max(0, room))

/** The steps of one full cycle for a row that moves `overflow` cells: a rest at the start, out a cell a step, a rest at the end, back. */
export const cycleOf = (overflow: number): number => Number(overflow > 0) * 2 * (MARQUEE_PAUSE + overflow - 1)

/** The offset the marquee shows at step `tick`: 0 for a row that fits. */
export function marqueeAt(tick: number, overflow: number): number {
  if (overflow <= 0) return 0
  const at = ((tick % cycleOf(overflow)) + cycleOf(overflow)) % cycleOf(overflow)
  const out = MARQUEE_PAUSE + overflow - 1
  if (at < MARQUEE_PAUSE) return 0
  if (at < out) return at - MARQUEE_PAUSE + 1
  if (at < out + MARQUEE_PAUSE) return overflow
  return overflow - (at - out - MARQUEE_PAUSE) - 1
}

/** A hand scroll's offset: `by` cells from `offset`, within [0, overflow]. */
export const nudged = (offset: number, by: number, overflow: number): number => Math.min(Math.max(0, offset + by), Math.max(0, overflow))

/**
 * The `room` cells of `runs` from cell `offset`, each run keeping its kind. A wide glyph the window's edge would split
 * is a blank instead, so the window is always `room` cells and never half a glyph; past the row's end it is blank.
 */
export function windowOf<K>(runs: ReadonlyArray<Run<K>>, offset: number, room: number): ReadonlyArray<Run<K>> {
  const end = offset + room
  let at = 0
  const out: Array<Run<K>> = []
  const put = (kind: K, text: string) => {
    if (text === "") return
    Option.match(Option.filter(Arr.last(out), (last) => last.kind === kind), {
      onNone: () => void out.push({ kind, text }),
      onSome: (last) => void (out[out.length - 1] = { kind, text: last.text + text }),
    })
  }
  for (const run of runs) {
    for (const { segment } of graphemes.segment(run.text)) {
      const wide = widthOf(segment)
      const from = at
      at += wide
      if (at <= offset || from >= end) continue
      if (from >= offset && at <= end) put(run.kind, segment)
      else put(run.kind, " ".repeat(Math.min(at, end) - Math.max(from, offset)))
    }
  }
  const drawn = cellsOf(out)
  // Past the row's end the window is blank, so it keeps its width.
  Option.map(Option.filter(Arr.last(out), () => drawn < room), (tail) => (out[out.length - 1] = { ...tail, text: tail.text + " ".repeat(room - drawn) }))
  return out
}

/**
 * The cells a wheel step moves a row by hand: a sideways step (a trackpad's or a phone's swipe) or shift with the
 * wheel (a mouse) left or right; none for a plain wheel step, which scrolls the rows.
 */
export function sidewaysOf(direction: string, shift: boolean): number {
  if (direction === "left" || (shift && direction === "up")) return -SCROLL_STEP
  if (direction === "right" || (shift && direction === "down")) return SCROLL_STEP
  return 0
}
