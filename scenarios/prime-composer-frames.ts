// What scenarios/prime-composer.ts waits for before it keeps each frame, and
// what tests/prime-composer.test.ts asserts on it, in one place: a frame is
// kept only once it shows all the test then asks of it. (A wait on the tab
// name alone kept the panel before the pending alarm and monitor reached its
// tab bar, `Automations` without its count, on a loaded host.)

import { dockOf } from "./dock-frame.ts"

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

/**
 * The dock holding the keys (mods/prime/tui/chrome.tsx, read by scenarios/dock-frame.ts): its tab line's words, its
 * rows and its hints; `caret` is where the caret's underline is (`lit`, cmd/prime/dock-lit.ts): `tabs`, the row it
 * lights, or none.
 */
export function panel(frame: ReadonlyArray<string>, lit: ReadonlyArray<string>) {
  const dock = dockOf(frame)
  const onTabs = lit.some((words) => dock.tabs.includes(words))
  const row = dock.rows.findIndex((line) => lit.some((words) => line.includes(words) || words.includes(line)))
  return { open: dock.open, tabs: dock.tabs, caret: caretOf(onTabs, row), rows: dock.rows, hints: dock.hints }
}

interface PanelWant {
  readonly tabs: Want
  readonly caret: string
  readonly rows: ReadonlyArray<Want>
  readonly hints: Want
}

/** Each kept frame of the dock holding the keys: its tab line, where the caret is, its rows and its hint line. */
export const PANEL = {
  // The tab line: each tab with how many it lists between faint dots; the alarm and the monitor are two automations,
  // no job runs. The caret on it, on the Subagents tab, which lists none.
  panel: { tabs: exact("◆ 0 subagents  ·  2 automations"), caret: "tabs", rows: [], hints: exact("←/→ tabs · Esc back") },
  // The one Automations tab, soonest next time first: the alarm, then the monitor, in shared columns: the monitor's
  // command is padded to the alarm's note, the alarm's state to the monitor's (`watching`), and each row's next time
  // ends in one column (`alignedRows`).
  automations: {
    tabs: ANY,
    caret: "row 0",
    rows: [
      /^◇ ALPHA: check the deploy {2}wake · once +pending {3}in (9m \d\ds|10m)$/,
      /^[◆◇] echo still-waiting {7}still-waiting +watching +\d+s {2}checked \d+s ago$/,
    ],
    hints: exact("Enter detail · Ctrl+D cancel · ←/→ tabs · Esc back"),
  },
  // Cancelled, its count falls to one and the caret stays on the first row, now the monitor's (the alarm's row went;
  // cmd/prime/prime-dock-automations.sim.test.tsx): the tab lists the monitor alone, in its own columns.
  cancelled: {
    tabs: exact("◆ 0 subagents  ·  1 automation"),
    caret: "row 0",
    rows: [/^[◆◇] echo still-waiting {2}still-waiting +watching +\d+s {2}checked \d+s ago$/],
    hints: exact("Enter detail · Ctrl+D cancel · ←/→ tabs · Esc back"),
  },
  // The one tab still lists the monitor, with its last output, the caret on its row.
  monitor: { tabs: ANY, caret: "row 0", rows: [/^[◆◇] echo still-waiting {2}still-waiting +watching +\d+s {2}checked \d+s ago$/], hints: ANY },
} satisfies Record<string, PanelWant>

export type PanelFrame = keyof typeof PANEL

/**
 * Whether the alarm's row and the monitor's (the automations frame's two rows) share their columns: the state starts
 * in one column, and the alarm's next time ends where the monitor's does, before its last check.
 */
export const alignedRows = ([alarm = "", monitor = ""]: ReadonlyArray<string>) =>
  alarm.indexOf("pending") > 0 && alarm.indexOf("pending") === monitor.indexOf("watching") &&
  monitor.indexOf("  checked") > 0 && alarm.length === monitor.indexOf("  checked")

/** Whether the dock in `frame` shows all `PANEL[name]` asserts. */
export function panelShows(name: PanelFrame, frame: ReadonlyArray<string>, lit: ReadonlyArray<string>) {
  const shown = panel(frame, lit)
  const want: PanelWant = PANEL[name]
  return shown.open && shown.caret === want.caret && fitsAll(want.rows, shown.rows) && fits(want.tabs, shown.tabs) && fits(want.hints, shown.hints)
}

/** The alarm's whole entry, Enter on its row: its id, its repeat and its mode in words. */
export const DETAIL: ReadonlyArray<Want> = [/Wake w[0-9a-z]{6}/, /Repeat: once/, /Mode: wake: its fire starts a turn/]

export const detailShows = (frame: ReadonlyArray<string>) => DETAIL.every((want) => want.test(frame.join("\n")))

/** The dock's count line with the panel closed: the monitor alone. */
export const CLOSED = "◆ 0 subagents  ·  1 automation"

export const closedDock = (frame: ReadonlyArray<string>) => (frame.find((line) => line.includes("subagents  ·")) ?? "").trim()

/** The dock's rule, the last one in the frame. */
const ruleOf = (frame: ReadonlyArray<string>) => frame.findLastIndex((line) => /^ ─{20,}$/.test(line))

/** Nothing active: no count anywhere, and under the rule only the gap row before the host's footer. */
export function noneShows(frame: ReadonlyArray<string>) {
  const counted = frame.some((line) => /◆ \d+ subagents?|\d+ shells?\b|\d+ automations?\b/.test(line))
  return !counted && ruleOf(frame) > 0 && fitsAll([exact(""), /Server/], underRule(frame, 2))
}

/**
 * One automation alone: the count line back right under the rule, counting it, then the line its tab's one row
 * takes (the rows keep the tallest tab's lines whether the dock holds the keys or not, 0f2a4b46; the line counts the
 * automation's tab with the dock at rest since 854cbe48), blank with no subagent to show, then the gap row and the footer.
 */
export const ALARM: ReadonlyArray<Want> = [exact("◆ 0 subagents  ·  1 automation"), exact(""), exact(""), /Server/]

export const underRule = (frame: ReadonlyArray<string>, rows: number) => {
  const rule = ruleOf(frame)
  return frame.slice(rule + 1, rule + 1 + rows).map((line) => line.trim())
}

export const alarmShows = (frame: ReadonlyArray<string>) => ruleOf(frame) > 0 && fitsAll(ALARM, underRule(frame, ALARM.length))
