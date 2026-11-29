// Where the keyboard is in the dock under the composer, without rendering.
// Down from the composer (once the prompt has no line below and no history to
// walk) puts the caret on the dock's tab line, on the active tab; ←/→ move
// between the tabs, the rows below switching with them; Down goes to the
// first row and on down the rows, Up back up them to the tab line and on to
// the composer; Escape returns to the composer from anywhere in the dock. A
// tab or a row that leaves takes the caret to the nearest one still there.
// The tab line and every row show a caret column only while the dock has the
// keys (tui/chrome.tsx draws it).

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
export const caretRow = (state: DockState): number | undefined => (state.focus.at === "row" ? state.focus.row : undefined)

/** The state put right against the view: a tab that left gives way to the first, a row past the end to the last (or to the tab line with none). */
export function settle(state: DockState, view: DockView): DockState {
  const tab = view.tabs.includes(state.tab) ? state.tab : (view.tabs[0] ?? HOME_TAB)
  if (state.focus.at === "composer") return state.tab === tab ? state : { focus: COMPOSER, tab }
  if (view.tabs.length === 0) return { focus: COMPOSER, tab }
  if (state.focus.at === "tabs") return state.tab === tab ? state : { focus: state.focus, tab }
  const count = view.rows(tab)
  if (count === 0) return { focus: { at: "tabs" }, tab }
  const row = Math.min(Math.max(0, state.focus.row), count - 1)
  return row === state.focus.row && tab === state.tab ? state : { focus: { at: "row", row }, tab }
}

/** Down from the composer: the caret on the tab line, on the tab asked for (the active one by default); none with no tabs. */
export function enter(state: DockState, view: DockView, tab = state.tab): DockState {
  if (view.tabs.length === 0) return settle({ focus: COMPOSER, tab: state.tab }, view)
  return settle({ focus: { at: "tabs" }, tab }, view)
}

/** One key, with the dock holding the keys: where the caret goes. In the composer the dock takes no key (`enter` does). */
export function step(state: DockState, key: DockKey, view: DockView): DockState {
  const now = settle(state, view)
  const { focus, tab } = now
  if (focus.at === "composer") return now
  if (key === "escape") return { focus: COMPOSER, tab }
  if (key === "left" || key === "right") {
    const at = view.tabs.indexOf(tab)
    const next = view.tabs[(at + (key === "right" ? 1 : -1) + view.tabs.length) % view.tabs.length] ?? tab
    // A row keeps its place across tabs where the next tab has it; settle takes it to the last row there.
    return settle({ focus, tab: next }, view)
  }
  const count = view.rows(tab)
  if (focus.at === "tabs") {
    if (key === "up") return { focus: COMPOSER, tab }
    return count > 0 ? { focus: { at: "row", row: 0 }, tab } : now
  }
  if (key === "up") return focus.row === 0 ? { focus: { at: "tabs" }, tab } : { focus: { at: "row", row: focus.row - 1 }, tab }
  return { focus: { at: "row", row: Math.min(focus.row + 1, count - 1) }, tab }
}

/** The first row a window of `cap` rows shows so it holds the caret, moved as little as it can from `offset`. */
export function follow(offset: number, caret: number, total: number, cap: number): number {
  const last = Math.max(0, total - cap)
  const held = Math.min(Math.max(offset, caret - cap + 1), caret)
  return Math.min(Math.max(0, held), last)
}

/** Where the caret is among the rows, once they do not all show: `5 of 10`. */
export const position = (caret: number, total: number): string => `${caret + 1} of ${total}`
