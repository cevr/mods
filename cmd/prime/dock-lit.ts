// The dock's caret as a frame shows it: an underline under its tab's label or
// under its row's first words (mods/prime/tui/words.tsx), never a fill and
// never a column of its own. The caret's lit words, read from the tab line
// down: on the tab line, the underlined label (`3 subagents`, `2 jobs`); on
// a row, the whole row the underline marks, the host's directory at its right
// left out. It reads the simulated TUI's frames (sim-tui/) and opencode-drive's
// captures (scenarios/) alike: each a list of lines of spans with their text
// and attributes.

/** A frame as both harnesses give it: lines of spans, each its text and its attributes (OpenTUI's TextAttributes bits). */
export type LitFrame = { readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string; readonly attributes: number }> }> }

/** The dock's tab line, by its first count, in full words or short (`12 subagents`, `12 sub`). */
export const TAB_LINE = /◆ \d+ sub(?:agents?)?\b/

/** OpenTUI's underline attribute (TextAttributes.UNDERLINE): the caret's mark. */
const UNDERLINE = 1 << 3

/** The host's directory at a line's right end (`~/files:main`, `/tmp/opencode/packages/tui:main`). */
const DIRECTORY = / {2,}[~/]\S*$/

/** A line's runs of underlined text, each trimmed. */
const runsOf = (cells: ReadonlyArray<{ readonly ch: string; readonly marked: boolean }>) =>
  cells
    .map((cell) => [cell.ch, "\u0000"][Number(!cell.marked)])
    .join("")
    .split("\u0000")
    .map((run) => run.trim())
    .filter((run) => run !== "")

/** The caret's lit words, line by line from the dock's tab line down: its tab's label, or its row whole. */
export function litWords(frame: LitFrame): ReadonlyArray<string> {
  const lines = frame.lines.map((line) =>
    line.spans.flatMap((span) => Array.from(span.text, (ch) => ({ ch, marked: (span.attributes & UNDERLINE) !== 0 }))),
  )
  const textOf = (cells: ReadonlyArray<{ readonly ch: string }>) => cells.map((cell) => cell.ch).join("")
  const from = Math.max(
    0,
    lines.findIndex((cells) => TAB_LINE.test(textOf(cells))),
  )
  return lines.slice(from).flatMap((cells) => {
    const runs = runsOf(cells)
    if (runs.length === 0) return []
    // The tab line holds every tab: the caret's is the one underlined. A row is the caret's whole.
    if (TAB_LINE.test(textOf(cells))) return runs
    return [textOf(cells).trimEnd().replace(DIRECTORY, "").trim()]
  })
}

/** Whether the caret is on the tab line: its lit words are a tab's count (`3 subagents`, `2 jobs`). */
export const litTab = (frame: LitFrame): boolean => litWords(frame).some((words) => /^(?:◆ )?\d+ \w+$/.test(words) || /^\d+ (?:wakes?|monitors?|queued|jobs?)/.test(words))

/** Whether the caret is on a row that holds `words`. */
export const litRow = (frame: LitFrame, words: string): boolean => litWords(frame).some((lit) => lit.includes(words))
