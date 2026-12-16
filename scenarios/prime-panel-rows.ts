// The rows scenarios/prime-panel.ts waits for and tests/prime-panel.test.ts
// asserts, in one place: the scenario keeps a tab's frame only once its rows
// match these, so a frame is never kept on less than the test then asks of it
// (a wait on `serving` alone matched the command's own text before the row's
// output was read, and kept a frame that still said `no output yet`).

import { dockOf } from "./dock-frame.ts"

/**
 * The dock holding the keys, in a frame (mods/prime/tui/chrome.tsx, read by scenarios/dock-frame.ts): its tab line,
 * its rows and its hints, the host's directory left out. `lit` is the frame's lit words (cmd/prime/dock-lit.ts): the
 * caret is an underline, on the tab line or on a row.
 */
export function panelOf(frame: string, lit: ReadonlyArray<string>) {
  const dock = dockOf(frame.split("\n"))
  // A row is lit when the lit words lie in it, or it begins them (a lit run longer than the row); a Jobs
  // output tail, which a lit job row merely contains, is not.
  const lights = (line: string) => lit.some((words) => line.includes(words) || words.startsWith(line.trim()))
  return {
    bar: dock.tabs,
    /** Whether the caret is on the tab line. */
    onBar: lit.some((words) => dock.tabs.includes(words)),
    rows: dock.rows.filter((line) => line !== ""),
    /** The rows the caret lights. */
    carets: dock.rows.filter((line) => line !== "" && lights(line)).length,
    footer: dock.hints,
  }
}

/** Each tab's rows as Prime draws them, in order, at 160 and at 80 columns alike. */
export const ROWS = {
  // The Jobs tab: each job's kind, its command, its last output line, `running`, how long and, where it fits, when it started; running first, newest first.
  jobs: [
    /^[◆◇] shell {2}printf 'watching src\\n'; sleep… {3}watching src +running +\d+s(?: {2}started \d\d:\d\d)?$/,
    /^[◆◇] shell {2}printf 'serving on :4000\\n'; sl… {2}serving on :4000 +running +\d+s(?: {2}started \d\d:\d\d)?$/,
    // Under them the caret's row's output tail: the first row's.
    /^ {2}watching src$/,
  ],
  // The Automations tab's rows, soonest next time first: the alarm's note, its mode and repeat, `pending` and how
  // long until it is due; then the monitor's command, its newest output, `watching`, how long, and, where it fits (at
  // 160 columns, not at 80), when it checked.
  // Both kinds share the tab's columns (62dfa79c): a shorter name or state is padded to the column's width.
  automations: [
    /^◇ Check the deploy: the canary {2}wake · once +pending +in 9m \d\ds$/,
    /^[◆◇] echo still-waiting {2,}still-waiting +watching +\d+s(?: {2}checked \d+s ago)?$/,
  ],
} as const

export type Tab = keyof typeof ROWS

/** The dock's tab line at each width: every tab with how many it lists; at 80 it still fits whole. */
export const BAR = {
  160: /^◆ 5 subagents {2}· {2}2 jobs  · {2}2 automations$/,
  80: /^◆ 5 subagents {2}· {2}2 jobs  · {2}2 automations$/,
} as const

/** A width the scenario walks the dock at. */
export type Cols = keyof typeof BAR

/** The hints with the caret on the tab line, and on a Jobs row, in Prime's words for their keys. */
export const FOOTERS = { subagents: "Down rows · ←/→ tabs · Esc back", jobs: "Enter output · Ctrl+D kill · ←/→ tabs · Esc back" } as const

/**
 * Whether `shown` is the hints `want` as a width shows them: whole at 160 columns; at 80 cut at their end, where the
 * tab line leaves them no room (they give way before any tab), their first key still whole.
 */
const FITS: Record<Cols, (shown: string, want: string) => boolean> = {
  160: (shown, want) => shown === want,
  80: (shown, want) => shown.length >= want.split(" · ")[0]!.length && want.startsWith(shown),
}
export const hintsFit = (shown: string, want: string, cols: Cols) => FITS[cols](shown, want)

/** The five subagent lanes the scenario starts. */
export const SUBAGENTS = 5

/** Whether a frame's dock at `cols` is the Subagents tab as the test asserts it: the width's tab line lit, its hints, five rows. */
export function subagentsShow(frame: string, lit: ReadonlyArray<string>, cols: Cols) {
  const shown = panelOf(frame, lit)
  return shown.onBar && BAR[cols].test(shown.bar) && hintsFit(shown.footer, FOOTERS.subagents, cols) && shown.rows.length === SUBAGENTS
}

/** Whether a frame's dock lists exactly the tab's rows, the caret on the first. */
export function shows(tab: Tab, frame: string, lit: ReadonlyArray<string>) {
  const { rows, carets } = panelOf(frame, lit)
  const want = ROWS[tab]
  return carets === 1 && lit.some((words) => (rows[0] ?? "").includes(words)) && rows.length === want.length && want.every((pattern, at) => pattern.test(rows[at] ?? ""))
}
