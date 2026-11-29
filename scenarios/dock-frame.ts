// The dock under the composer as a frame's text shows it (mods/prime/tui/chrome.tsx), for the scenarios that
// drive it and the tests that read their frames, in one place: its tab line, the rows under it down to the dock's
// end (a blank line), the line under them (`+2 more`, `5 of 10`) among them, and the hints while it holds the keys.
// The hints share a line the dock already draws, never one of their own: the line under the rows while there is
// one, else the tab line's right end; and the host's directory sits at the right of the dock's last line. The
// caret is an underline (cmd/prime/dock-lit.ts reads it from a frame's spans), so no column is cut from a line; a
// scenario keeps a frame's lit words beside it as lines (`litText`), a test reads them back (`litLines`).

import { Array as Arr, Option } from "effect"

/** Where the hints start on a line: the gap before their first key. */
const HINTS_AT = / {3}(?:Down rows|Enter \w|←\/→ tabs|Esc back)/
/** The host's directory at a line's right end (`~/files:main`, `/tmp/opencode/packages/tui:main`). */
const DIRECTORY = / {2,}[~/]\S*$/
/** The dock's tab line: its first two counts. */
const TAB_LINE = /^ ◆ \d+ subagents?  ·/

type Split = { readonly words: string; readonly hints: string }

/** A line's own words, the dock's one-cell margin cut and nothing more, so a row keeps its own indent (a queue item's outcomes under it). */
const wordsOf = (text: string) => text.replace(/^ /, "").trimEnd()

/** A line's own words and the hints after them (none on a line without them), the directory left out. */
function split(line: string): Split {
  const bare = line.replace(DIRECTORY, "").trimEnd()
  return Option.match(Option.liftPredicate(bare.search(HINTS_AT), (at) => at >= 0), {
    onNone: (): Split => ({ words: wordsOf(bare), hints: "" }),
    onSome: (at): Split => ({ words: wordsOf(bare.slice(0, at)), hints: bare.slice(at).trim() }),
  })
}

/** The dock in a frame: whether it holds the keys (its hints show), its tab line's words, its lines under it, and its hints. */
export function dockOf(frame: ReadonlyArray<string>) {
  const at = frame.findIndex((line) => TAB_LINE.test(line))
  const tab = split(Option.getOrElse(Arr.get(frame, at), () => ""))
  const after = Arr.filter(frame.slice(at + 1), () => at >= 0)
  const lines = Arr.takeWhile(after, (line) => line.trim() !== "").map(split)
  const hints = Option.getOrElse(
    Arr.findFirst([tab, ...lines], (line) => line.hints !== "").pipe(Option.map((line) => line.hints)),
    () => "",
  )
  return { open: hints !== "", tabs: tab.words, rows: lines.map((line) => line.words), hints }
}

/** A frame's lit words (cmd/prime/dock-lit.ts `litWords`) as a scenario keeps them: one per line. */
export const litText = (words: ReadonlyArray<string>) => words.join("\n")

/** The lit words a scenario kept (`litText`), read back. */
export const litLines = (text: string): ReadonlyArray<string> => text.split("\n").filter((line) => line !== "")
