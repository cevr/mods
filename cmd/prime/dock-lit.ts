// The dock's caret as the simulated TUI draws it: a highlight, the ground of
// its tab or row, never a column of its own (mods/prime/tui/dock.tsx
// `groundOf`). A lit cell is one on another ground than the line's first cell
// (the dock's margin) and its last (the host's panel). Read from the tab line down.
import type { Frame } from "../../sim-tui/app.ts"

/** The dock's tab line, by its first two counts. */
export const TAB_LINE = /◆ \d+ subagents?\s+·\s+\d+ shells?/

/** The words on a lit ground, line by line from the dock's tab line down: the caret's tab, or its row. */
export function litWords(frame: Frame): ReadonlyArray<string> {
  const lines = frame.lines.map((line) => line.spans.flatMap((span) => Array.from(span.text, (ch) => ({ ch, bg: span.bg }))))
  const from = Math.max(
    0,
    lines.findIndex((cells) => TAB_LINE.test(cells.map((cell) => cell.ch).join(""))),
  )
  return lines.slice(from).flatMap((cells) => {
    // The grounds that are not the caret's: the dock's margin, and the host's panel at the line's right end.
    const grounds = [cells[0]?.bg, cells.at(-1)?.bg]
    const words = cells
      .filter((cell) => !grounds.includes(cell.bg))
      .map((cell) => cell.ch)
      .join("")
      .trim()
    return [words].filter((shown) => shown !== "")
  })
}
