// The open fold pinned over the transcript's top (tui/transcript.tsx FoldPin): once a reader opens an activity row
// and scrolls into its rows, its header leaves the screen and with it the only place to fold it again. The host
// lists the open folds that reach into the viewport (the overlay slot's `folds`, measured with its message rows), so
// the choice reads only those, never the transcript.
import { Array as Arr, Option } from "effect"

/** An open fold as the host's overlay slot lists it: rows relative to the viewport's top (negative: above it). */
export type OpenFold = {
  readonly id: string
  readonly header: number
  readonly last: number
  readonly words: string
  readonly narrow: string
  /** Folds it, landing a header above the viewport at viewport row `covered` (0 when unset): under what is pinned there. */
  readonly toggle: (covered?: number) => void
}

/**
 * The fold whose header to pin under the `covered` rows the pinned prompt takes (0 when none): one whose header is
 * out of sight (above the viewport, or under the pinned prompt) while a row of it still shows; among several (nested),
 * the innermost, the one that starts last. None on a host that lists no folds (`undefined`), and none while every
 * open fold's header is in view, so the line never doubles the header.
 */
export function pinnedFold(folds: ReadonlyArray<OpenFold> | undefined, covered: number): Option.Option<OpenFold> {
  return Arr.findLast(folds ?? [], (fold) => fold.header < covered && fold.last >= covered)
}

/** The pinned line's words: the open row's `−` and its words, or their narrow form when those overflow `width`. */
export function foldLine(fold: OpenFold, width: number): string {
  const full = `− ${fold.words}`
  return full.length <= width ? full : `− ${fold.narrow}`
}
