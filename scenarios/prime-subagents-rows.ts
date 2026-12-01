// The dock's subagent rows, with the prompt holding the keys and with the dock
// holding them, that scenarios/prime-subagents.ts waits for and
// tests/prime-subagents.test.ts asserts, in one place: a frame is kept only
// once every worker's row is in (a wait on the count alone could keep the dock
// before the rows under it were drawn, on a loaded host). The dock's caret is a
// highlight, never a column (cmd/prime/dock-lit.ts reads it as `lit`, the
// frame's lit words), so a row reads the same focused or not.

import { dockOf } from "./dock-frame.ts"

/** The dock's count line while the three workers run. */
export const DOCK_COUNT = "◆ 3 subagents"

/** A worker's unit row under the dock's count: its title (a unit of its own), its track at build, its stage, last update and time. */
export const dockRow = (title: string) => new RegExp(`^${title} +●──◆──○──○  build +.+ · \\d+s$`)

/** The dock in a frame's text (scenarios/dock-frame.ts). */
const dock = (frame: string) => dockOf(frame.split("\n"))

/** The dock holding the keys: its hints show. */
export const holds = (frame: string) => dock(frame).open

/** Whether the dock lists `title`'s live row. */
export const workingRow = (title: string, frame: string) => dock(frame).rows.some((row) => dockRow(title).test(row))

/** Whether the caret's underline is on `title`'s row (cmd/prime/dock-lit.ts reads a lit row whole). */
export const caretOnRow = (title: string, lit: ReadonlyArray<string>) => lit.some((words) => words.startsWith(`${title} `))

/** Whether the caret's highlight is on the dock's tab line, its Subagents tab. */
export const caretOnTabs = (frame: string, lit: ReadonlyArray<string>) => lit.some((words) => words !== "" && DOCK_COUNT.includes(words) && dock(frame).tabs.includes(words))

/** Whether the frame's dock shows its count with each worker's row under it, in the order they started. */
export function dockRows(titles: ReadonlyArray<string>, frame: string) {
  const lines = frame.split("\n")
  const at = lines.findIndex((line) => line.includes(DOCK_COUNT))
  const rows = lines.slice(at + 1, at + 1 + titles.length).map((line) => line.trim())
  return at >= 0 && titles.every((title, index) => dockRow(title).test(rows[index] ?? ""))
}

/** Whether the dock holds the keys and lists every worker working. */
export const listsWorking = (titles: ReadonlyArray<string>, frame: string) => holds(frame) && titles.every((title) => workingRow(title, frame))
