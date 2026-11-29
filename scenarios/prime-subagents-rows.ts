// The dock's subagent rows, with the prompt holding the keys and with the dock
// holding them, that scenarios/prime-subagents.ts waits for and
// tests/prime-subagents.test.ts asserts, in one place: a frame is kept only
// once every worker's row is in (a wait on the count alone could keep the dock
// before the rows under it were drawn, on a loaded host).

/** The dock's count line while the three workers run. */
export const DOCK_COUNT = "◆ 3 subagents"

/** A worker's live row under the dock's count: its state mark, agent, model, title, last update and time. */
export const dockRow = (title: string) => new RegExp(`^[◇◈◆] general gpt  ${title} +.+ · \\d+s$`)

/** The caret's column as a pattern: on any row, and on the caret's own. */
export const ANY_ROW = "(?:› | {2})"
export const CARET_ROW = "› "

/** A worker's row in the dock while it holds the keys: the caret's column (`lead`) before its live row. */
export const workingRow = (title: string, lead = ANY_ROW) => new RegExp(`^ ${lead}[◇◈◆] general gpt  ${title} +.+ · \\d+s$`, "m")

/** The dock holding the keys: its hint line shows. */
export const holds = (frame: string) => frame.includes("Esc back")

/** Whether the caret leads the dock's tab line. */
export const caretOnTabs = (frame: string) => frame.split("\n").some((line) => line.startsWith(` › ${DOCK_COUNT}`))

/** Whether the frame's dock shows its count with each worker's row under it, in the order they started. */
export function dockRows(titles: ReadonlyArray<string>, frame: string) {
  const lines = frame.split("\n")
  const at = lines.findIndex((line) => line.includes(DOCK_COUNT))
  const rows = lines.slice(at + 1, at + 1 + titles.length).map((line) => line.trim())
  return at >= 0 && titles.every((title, index) => dockRow(title).test(rows[index] ?? ""))
}

/** Whether the dock holds the keys and lists every worker working. */
export const listsWorking = (titles: ReadonlyArray<string>, frame: string) => holds(frame) && titles.every((title) => workingRow(title).test(frame))
