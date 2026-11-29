// The dock's caret as a frame shows it: a highlight, the ground of its tab or
// row, never a column of its own (mods/prime/tui/dock.tsx `groundOf`). A lit
// cell is one on another ground than the line's first cell (the dock's
// margin) and its last (the host's panel). Read from the tab line down. It
// reads the simulated TUI's frames (sim-tui/) and opencode-drive's captures
// (scenarios/) alike: each a list of lines of spans with their text and ground.

/** A frame as both harnesses give it: lines of spans, each its text and its ground (a colour string, a number or an RGBA tuple, compared as text). */
export type LitFrame = { readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string; readonly bg: string | number | ReadonlyArray<number> }> }> }

/** The dock's tab line, by its first two counts. */
export const TAB_LINE = /◆ \d+ subagents?\s+·\s+\d+ shells?/

/** The words on a lit ground, line by line from the dock's tab line down: the caret's tab, or its row. */
export function litWords(frame: LitFrame): ReadonlyArray<string> {
  const lines = frame.lines.map((line) => line.spans.flatMap((span) => Array.from(span.text, (ch) => ({ ch, bg: String(span.bg) }))))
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

/** Whether the caret is on the tab line: its lit words are a tab's count (`◆ 3 subagents`, `2 shells`). */
export const litTab = (frame: LitFrame): boolean => litWords(frame).some((words) => /^(?:◆ )?\d+ \w+$/.test(words) || /^\d+ (?:wakes?|monitors?|queued|jobs?)/.test(words))

/** Whether the caret is on a row that holds `words`. */
export const litRow = (frame: LitFrame, words: string): boolean => litWords(frame).some((lit) => lit.includes(words))
