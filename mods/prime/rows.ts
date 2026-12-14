// The live rows beneath the composer, without rendering: how many of the
// subagent rows (`@dotfiles/opencode-subagents`) the dock draws, which of them
// the wheel has scrolled into view, the line that says where they are, and on
// which terminals it draws none.

/** The most rows drawn at once; the wheel scrolls the rest through them. */
export const CAP = 6

/** The rows in view: `cap` of them from `offset`, in order, and how many lie above and below. */
export interface Window<T> {
  readonly rows: T[]
  /** The offset the window shows, clamped: an offset past the end (rows left while scrolled) keeps the window full. */
  readonly offset: number
  readonly above: number
  readonly below: number
  readonly total: number
}

/** The offset clamped to the rows: from 0 to the last full window. */
const clamp = (offset: number, total: number, cap: number) => Math.min(Math.max(0, offset), Math.max(0, total - cap))

/** The `cap` rows from `offset` (clamped), in order. */
export function windowed<T>(rows: ReadonlyArray<T>, offset: number, cap = CAP): Window<T> {
  const total = rows.length
  const at = clamp(offset, total, cap)
  const shown = rows.slice(at, at + cap)
  return { rows: shown, offset: at, above: at, below: total - at - shown.length, total }
}

/** The offset after one wheel step `direction` from `offset`: a row up or down, stopping at either end; sideways leaves it. */
export function scrolled(offset: number, direction: string, total: number, cap = CAP): number {
  return clamp(clamp(offset, total, cap) + (STEPS[direction] ?? 0), total, cap)
}

/** A wheel step's way to the rows it moves. */
const STEPS: Readonly<Record<string, number>> = { down: 1, up: -1 }

/**
 * The line under the rows. At the top it counts the rest, as it always did;
 * scrolled, it says which rows show and how many lie above and below. From the
 * parent it ends with the way to see them all.
 */
export function countLine(window: Window<unknown>, child: boolean): string {
  if (window.above + window.below === 0) return ""
  const tail = [" · ↓ to see all"].filter(() => !child).join("")
  if (window.above === 0) return `+${window.below} more${tail}`
  const range = `${window.offset + 1}–${window.offset + window.rows.length} of ${window.total}`
  const around = [`${window.above} above`, ...[`${window.below} below`].filter(() => window.below > 0)].join(", ")
  return `${range} · ${around}${tail}`
}

/**
 * The cells the dock's rows lose to its margins: the prompt's slot pads it a cell each side. The strip measures what
 * is left; until it has, and in the laws, a row is the terminal's width less these.
 */
export const DOCK_MARGIN = 2

/** The cells a dock row has on a terminal `width` cells wide. */
export const rowWidth = (width: number): number => Math.max(0, width - DOCK_MARGIN)

/** The lines a tab of `rows` rows takes: up to CAP of them, and the line under them once more lie beyond. */
export const linesOf = (rows: number): number => Math.min(rows, CAP) + Number(rows > CAP)

/**
 * The lines the dock's rows take, whichever tab shows them and whether the dock holds the keys or not: as many as
 * its tallest tab's (`counts`, each tab's rows), so moving through the tabs moves nothing above the dock. It
 * changes only when the tallest tab's rows do.
 */
export const dockHeight = (counts: ReadonlyArray<number>): number => Math.max(0, ...counts.map(linesOf))

/**
 * A terminal narrower than this draws no rows. A portrait phone measures
 * about 40 to 55 columns, where each row would truncate to its role and unit.
 */
export const COMPACT_WIDTH = 60
/**
 * A terminal shorter than this draws no rows. A phone with its keyboard up, or
 * turned on its side, measures about 20 to 28 rows, where up to seven rows of
 * subagents would take a quarter of the screen from the transcript. A split
 * pane on the Mac measures 35 rows and keeps them.
 */
export const COMPACT_HEIGHT = 30

/**
 * Whether a terminal this size is too small for the rows: the dock is its tab
 * line, and the caret on a tab or one of its rows opens them (dock.ts, `opened`).
 */
export function compact(size: { readonly width: number; readonly height: number }): boolean {
  return size.width < COMPACT_WIDTH || size.height < COMPACT_HEIGHT
}
/**
 * Whether a terminal this wide draws a phone's rows: no stage word, the name and
 * the track put, the rest moving as a marquee once it does not fit (units.ts
 * `narrowColumns`, marquee.ts). A short terminal with room across keeps the wide rows.
 */
export const narrow = (size: { readonly width: number }): boolean => size.width < COMPACT_WIDTH
