// The rows scenarios/prime-panel.ts waits for and tests/prime-panel.test.ts
// asserts, in one place: the scenario keeps a tab's frame only once its rows
// match these, so a frame is never kept on less than the test then asks of it
// (a wait on `serving` alone matched the command's own text before the row's
// output was read, and kept a frame that still said `no output yet`).

import { Array as Arr, Option } from "effect"

/** The dock's caret, or the column it takes on a line without it (mods/prime/dock.ts). */
const CARET_COLUMN = /^ (?:› | {2})/

/**
 * The dock holding the keys, in a frame (mods/prime/tui/chrome.tsx): its tab line, its rows and its hint line, the
 * caret's column cut from each and the frame's right-hand words (the directory beside the hint line) left out.
 */
export function panelOf(frame: string) {
  const lines = frame.split("\n")
  const bar = lines.findIndex((line) => CARET_COLUMN.test(line) && /^ (?:› | {2})◆ \d+ subagents?  ·/.test(line))
  const footer = lines.findIndex((line, at) => bar >= 0 && at > bar && line.includes("Esc back"))
  const clean = (line: string) => line.replace(CARET_COLUMN, "").trimEnd()
  return {
    bar: Option.getOrElse(Option.map(Arr.get(lines, bar), clean), () => ""),
    /** Whether the caret is on the tab line. */
    onBar: (lines[bar] ?? "").startsWith(" › "),
    rows: lines
      .slice(bar + 1, Math.max(bar + 1, footer))
      .map(clean)
      .filter((line) => line !== ""),
    /** The rows the caret leads. */
    carets: lines.slice(bar + 1, Math.max(bar + 1, footer)).filter((line) => line.startsWith(" › ")).length,
    footer: Option.getOrElse(
      Option.flatMap(Arr.get(lines, footer), (line) => Arr.head(line.trim().split(/ {2,}/))),
      () => "",
    ),
  }
}

/** Each tab's rows as Prime draws them, in order, at 160 and at 80 columns alike. */
export const ROWS = {
  // The command, its last output line read from the shell, `running` and how long; running first, newest first.
  shell: [
    /^[◆◇] printf 'watching src\\n'; sleep… {3}watching src +running +\d+s$/,
    /^[◆◇] printf 'serving on :4000\\n'; sl… {2}serving on :4000 +running +\d+s$/,
  ],
  // The alarm's note, its mode and repeat, `pending` and how long until it is due.
  wakes: [/^◇ Check the deploy: the canary {2}wake · once +pending {2}in 9m \d\ds$/],
  // The monitor's command, its newest output, `watching`, how long, and when it last checked.
  monitors: [/^[◆◇] echo still-waiting {2}still-waiting +watching +\d+s {2}checked \d+s ago$/],
} as const

export type Tab = keyof typeof ROWS

/** The dock's tab line at each width: every tab with how many it lists; at 80 it still fits whole. */
export const BAR = {
  160: /^◆ 5 subagents {2}· {2}2 shells  · {2}1 wake · 1 monitor$/,
  80: /^◆ 5 subagents {2}· {2}2 shells  · {2}1 wake · 1 monitor$/,
} as const

/** A width the scenario walks the dock at. */
export type Cols = keyof typeof BAR

/** The hint line with the caret on the tab line, and on a Shells row, in Prime's words for their keys. */
export const FOOTERS = { subagents: "Down rows · ←/→ tabs · Esc back", shell: "Enter output · Ctrl+D kill · ←/→ tabs · Esc back" } as const

/** The five subagent lanes the scenario starts. */
export const SUBAGENTS = 5

/** Whether a frame's dock at `cols` is the Subagents tab as the test asserts it: the width's tab line under the caret, the hint line, five rows. */
export function subagentsShow(frame: string, cols: Cols) {
  const shown = panelOf(frame)
  return shown.onBar && BAR[cols].test(shown.bar) && shown.footer === FOOTERS.subagents && shown.rows.length === SUBAGENTS
}

/** Whether a frame's dock lists exactly the tab's rows, the caret on the first. */
export function shows(tab: Tab, frame: string) {
  const { rows, carets } = panelOf(frame)
  const want = ROWS[tab]
  return carets === 1 && rows.length === want.length && want.every((pattern, at) => pattern.test(rows[at] ?? ""))
}
