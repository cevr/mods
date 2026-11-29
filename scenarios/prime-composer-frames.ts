// What scenarios/prime-composer.ts waits for before it keeps each frame, and
// what tests/prime-composer.test.ts asserts on it, in one place: a frame is
// kept only once it shows all the test then asks of it. (A wait on the tab
// names alone kept the panel before the pending alarm and monitor reached its
// tab bar, `Wakes  ·  Monitors` without their counts, on a loaded host.)

/** A line as expected, as a pattern it matches whole or in part. */
export type Want = RegExp

/** The exact text `line`, as a pattern. */
const exact = (line: string) => new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)

/** Any line: a part of the frame the test does not assert. */
const ANY = /(?:)/

export const fits = (want: Want, line: string) => want.test(line)

const fitsAll = (wants: ReadonlyArray<Want>, lines: ReadonlyArray<string>) =>
  lines.length === wants.length && wants.every((want, at) => fits(want, lines[at] ?? ""))

/** Where the caret is: on the tab line, on the row it leads (`row 0`), or nowhere. */
const caretOf = (onTabs: boolean, row: number) => {
  if (onTabs) return "tabs"
  if (row >= 0) return `row ${row}`
  return "none"
}

/** The dock's caret, or the column it takes on a line without it (mods/prime/dock.ts). */
const CARET_COLUMN = /^ (?:› | {2})/

/**
 * The dock holding the keys (mods/prime/tui/chrome.tsx): its tab line, then its rows up to its hint line (ending
 * `Esc back`), the caret's column cut from each; `caret` is where the caret is: `tabs`, the row it leads, or none.
 */
export function panel(frame: ReadonlyArray<string>) {
  const at = frame.findIndex((line) => /^ (?:› | {2})◆ \d+ subagents?  ·/.test(line))
  const end = frame.findIndex((line, index) => at >= 0 && index > at && line.includes("Esc back"))
  const clean = (line = "") => line.replace(CARET_COLUMN, "").trim()
  const body = frame.slice(at + 1, Math.max(at + 1, end))
  const row = body.filter((line) => line.trim() !== "").findIndex((line) => line.startsWith(" › "))
  return {
    open: at >= 0 && end > at,
    tabs: clean(frame[at]),
    caret: caretOf((frame[at] ?? "").startsWith(" › "), row),
    rows: body.flatMap((line) => [clean(line)].filter(Boolean)),
    hints: (frame[end] ?? "").trim().split(/ {2,}/)[0] ?? "",
  }
}

interface PanelWant {
  readonly tabs: Want
  readonly caret: string
  readonly rows: ReadonlyArray<Want>
  readonly hints: Want
}

/** Each kept frame of the dock holding the keys: its tab line, where the caret is, its rows and its hint line. */
export const PANEL = {
  // The tab line: each tab with how many it lists between faint dots; the alarm and the monitor are pending, no job
  // runs. The caret on it, on the Subagents tab, which lists none.
  panel: { tabs: exact("◆ 0 subagents  ·  0 shells  ·  1 wake · 1 monitor"), caret: "tabs", rows: [], hints: exact("←/→ tabs · Esc back") },
  wakes: {
    tabs: ANY,
    caret: "row 0",
    rows: [/^◇ ALPHA: check the deploy {2}wake · once +pending {2}in (9m \d\ds|10m)$/],
    hints: exact("Enter detail · Ctrl+D cancel · ←/→ tabs · Esc back"),
  },
  // Cancelled, the wake's tab goes and the caret goes to the tab line, on the first tab.
  cancelled: { tabs: exact("◆ 0 subagents  ·  0 shells  ·  1 monitor"), caret: "tabs", rows: [], hints: ANY },
  monitors: { tabs: ANY, caret: "tabs", rows: [/^[◆◇] echo still-waiting {2}still-waiting +watching +\d+s {2}checked \d+s ago$/], hints: ANY },
} satisfies Record<string, PanelWant>

export type PanelFrame = keyof typeof PANEL

/** Whether the dock in `frame` shows all `PANEL[name]` asserts. */
export function panelShows(name: PanelFrame, frame: ReadonlyArray<string>) {
  const shown = panel(frame)
  const want: PanelWant = PANEL[name]
  return shown.open && shown.caret === want.caret && fitsAll(want.rows, shown.rows) && fits(want.tabs, shown.tabs) && fits(want.hints, shown.hints)
}

/** The alarm's whole entry, Enter on its row: its id, its repeat and its mode in words. */
export const DETAIL: ReadonlyArray<Want> = [/Wake w[0-9a-z]{6}/, /Repeat: once/, /Mode: wake: its fire starts a turn/]

export const detailShows = (frame: ReadonlyArray<string>) => DETAIL.every((want) => want.test(frame.join("\n")))

/** The dock's count line with the panel closed: the monitor and no wake. */
export const CLOSED = "◆ 0 subagents  ·  0 shells  ·  1 monitor"

export const closedDock = (frame: ReadonlyArray<string>) => (frame.find((line) => line.includes("subagents  ·")) ?? "").trim()

/** The dock's rule, the last one in the frame. */
const ruleOf = (frame: ReadonlyArray<string>) => frame.findLastIndex((line) => /^ ─{20,}$/.test(line))

/** Nothing active: no count anywhere, and under the rule only the gap row before the host's footer. */
export function noneShows(frame: ReadonlyArray<string>) {
  const counted = frame.some((line) => /◆ \d+ subagents?|\d+ shells?\b|\d+ (wake|monitor)s?\b/.test(line))
  return !counted && ruleOf(frame) > 0 && fitsAll([exact(""), /Server/], underRule(frame, 2))
}

/** A pending wake alone: the count line back right under the rule, counting it, then the gap row and the footer. */
export const ALARM: ReadonlyArray<Want> = [exact("◆ 0 subagents  ·  0 shells  ·  1 wake"), exact(""), /Server/]

export const underRule = (frame: ReadonlyArray<string>, rows: number) => {
  const rule = ruleOf(frame)
  return frame.slice(rule + 1, rule + 1 + rows).map((line) => line.trim())
}

export const alarmShows = (frame: ReadonlyArray<string>) => ruleOf(frame) > 0 && fitsAll(ALARM, underRule(frame, ALARM.length))
