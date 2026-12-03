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

/**
 * A worker's unit row under the dock's count, in the dock's fixed columns: its title (a unit of its own), its track at
 * implement, its stage, its model, its time (a column of its own before the status since dd03feec) and its last update.
 */
export const dockRow = (title: string) => new RegExp(`^${title} +●──◆──○  implement  gpt-sim-model +\\d+s  .+$`)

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

/** The rows right under the dock's count, as many as `titles`, trimmed; none without the count. */
const rowsUnder = (titles: ReadonlyArray<string>, frame: string) => {
  const lines = frame.split("\n")
  const at = lines.findIndex((line) => line.includes(DOCK_COUNT))
  if (at < 0) return []
  return lines.slice(at + 1, at + 1 + titles.length).map((line) => line.trim())
}

/**
 * Whether the frame's dock shows its count with each worker's row under it. The dock orders its rows by liveness
 * (mods/prime/units.ts): all of them work, so the newest activity first, which is a race between them.
 */
export function dockRows(titles: ReadonlyArray<string>, frame: string) {
  const rows = rowsUnder(titles, frame)
  return titles.every((title) => rows.some((row) => dockRow(title).test(row)))
}

/** The title whose row is the dock's first, the caret's when Down reaches the rows; "" with none. */
export const firstRow = (titles: ReadonlyArray<string>, frame: string) => titles.find((title) => dockRow(title).test(rowsUnder(titles, frame)[0] ?? "")) ?? ""

/** Whether the dock holds the keys and lists every worker working. */
export const listsWorking = (titles: ReadonlyArray<string>, frame: string) => holds(frame) && titles.every((title) => workingRow(title, frame))
