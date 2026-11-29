// Where the keyboard is in the dock under the composer, without rendering.
// Down from the composer (once the prompt has no line below and no history to
// walk) puts the caret on the dock's tab line, on the active tab; ←/→ move
// between the tabs, the rows below switching with them; Down goes to the
// first row and on down the rows, Up back up them to the tab line and on to
// the composer; Escape returns to the composer from anywhere in the dock. A
// tab or a row that leaves takes the caret to the nearest one still there.
// The tab line and every row show a caret column only while the dock has the
// keys (tui/chrome.tsx draws it). On a terminal too small for the rows
// (rows.ts, `compact`) the dock is its tab line alone until the caret goes down
// into a tab's rows: they stay open across ←/→ and back up on the tab line,
// and close with the keys back in the composer (`opened`).

import { Array as Arr, Match, Option } from "effect"

/** Where the keys go: the composer, the dock's tab line, or one of the active tab's rows. */
export type Focus = { readonly at: "composer" } | { readonly at: "tabs" } | { readonly at: "row"; readonly row: number }

/** The dock's keyboard state: what has the keys, and which tab the rows below the tab line are. */
export type DockState = { readonly focus: Focus; readonly tab: string }

/** What the dock shows now: its tabs in order, and how many rows each lists. */
export type DockView = { readonly tabs: ReadonlyArray<string>; readonly rows: (tab: string) => number }

/** The keys the dock moves on. */
export type DockKey = "down" | "up" | "left" | "right" | "escape"

/** The tab the dock rests on: the subagents. */
export const HOME_TAB = "subagents"
/** The Shells tab's id. */
export const SHELL_TAB = "shell"

/** The caret: the mark the look leads a marked row with (@dotfiles/opencode-subagents/line's mark column). */
export const CARET = "› "
/** A row without the caret, in the caret's column. */
export const NO_CARET = "  "

export const COMPOSER: Focus = { at: "composer" }
export const RESTING: DockState = { focus: COMPOSER, tab: HOME_TAB }

/** Whether the dock has the keys. */
export const focused = (state: DockState): boolean => state.focus.at !== "composer"

/** The row under the caret, when it is on a row. */
export const caretRow = (state: DockState): Option.Option<number> => Option.map(Option.liftPredicate(state.focus, isRow), (focus) => focus.row)

const isRow = (focus: Focus): focus is Extract<Focus, { readonly at: "row" }> => focus.at === "row"

/** The tab the view shows of `tab`: itself while it shows, else the view's first (the subagents with none). */
const shownTab = (tab: string, view: DockView): string => {
  if (view.tabs.includes(tab)) return tab
  return Option.getOrElse(Arr.head(view.tabs), () => HOME_TAB)
}

/** `next`, unless it says the same as `state`, so a settled state keeps its identity. */
const kept = (state: DockState, next: DockState): DockState => {
  if (state.tab !== next.tab) return next
  if (state.focus.at !== next.focus.at) return next
  if (isRow(state.focus) && isRow(next.focus) && state.focus.row !== next.focus.row) return next
  return state
}

/** The state put right against the view: a tab that left gives way to the first, a row past the end to the last (or to the tab line with none). */
export function settle(state: DockState, view: DockView): DockState {
  const tab = shownTab(state.tab, view)
  if (state.focus.at === "composer") return kept(state, { focus: COMPOSER, tab })
  if (view.tabs.length === 0) return { focus: COMPOSER, tab }
  if (state.focus.at === "tabs") return kept(state, { focus: state.focus, tab })
  const count = view.rows(tab)
  if (count === 0) return { focus: { at: "tabs" }, tab }
  return kept(state, { focus: { at: "row", row: Math.min(Math.max(0, state.focus.row), count - 1) }, tab })
}

/**
 * Down from the composer: the caret on the tab line, on the tab asked for (by default the subagents, whose rows the
 * dock shows while the prompt has the keys); none with no tabs.
 */
export function enter(state: DockState, view: DockView, tab = HOME_TAB): DockState {
  if (view.tabs.length === 0) return settle({ focus: COMPOSER, tab: state.tab }, view)
  return settle({ focus: { at: "tabs" }, tab }, view)
}

/** The tab one step from `tab` along the view's, round from either end. */
const nextTab = (tab: string, key: "left" | "right", view: DockView): string => {
  const step = Match.value(key).pipe(
    Match.when("right", () => 1),
    Match.orElse(() => -1),
  )
  const at = view.tabs.indexOf(tab)
  return Option.getOrElse(Arr.get(view.tabs, (at + step + view.tabs.length) % view.tabs.length), () => tab)
}

/** One key, with the dock holding the keys: where the caret goes. In the composer the dock takes no key (`enter` does). */
export function step(state: DockState, key: DockKey, view: DockView): DockState {
  const now = settle(state, view)
  const { focus, tab } = now
  if (focus.at === "composer") return now
  if (key === "escape") return { focus: COMPOSER, tab }
  // A row keeps its place across tabs where the next tab has it; settle takes it to the last row there.
  if (key === "left" || key === "right") return settle({ focus, tab: nextTab(tab, key, view) }, view)
  const count = view.rows(tab)
  if (focus.at === "tabs") {
    if (key === "up") return { focus: COMPOSER, tab }
    if (count > 0) return { focus: { at: "row", row: 0 }, tab }
    return now
  }
  if (key === "down") return { focus: { at: "row", row: Math.min(focus.row + 1, count - 1) }, tab }
  if (focus.row === 0) return { focus: { at: "tabs" }, tab }
  return { focus: { at: "row", row: focus.row - 1 }, tab }
}

/** Whether a collapsed dock's rows are open after `state`, they were (`was`) before: a row reached opens them, the tab line keeps them as they were, the composer closes them. */
export function opened(was: boolean, state: DockState): boolean {
  if (state.focus.at === "composer") return false
  if (state.focus.at === "row") return true
  return was
}

/** Whether the dock draws its tab's rows: always on a terminal with room for them, on a collapsed one once opened. */
export const rowsShown = (collapsed: boolean, open: boolean): boolean => !collapsed || open

/** The first row a window of `cap` rows shows so it holds the caret, moved as little as it can from `offset`. */
export function follow(offset: number, caret: number, total: number, cap: number): number {
  const last = Math.max(0, total - cap)
  const held = Math.min(Math.max(offset, caret - cap + 1), caret)
  return Math.min(Math.max(0, held), last)
}

/** Where the caret is among the rows, once they do not all show: `5 of 10`. */
export const position = (caret: number, total: number): string => `${caret + 1} of ${total}`
