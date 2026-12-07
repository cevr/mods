// The keys of the dock under the composer (tui/chrome.tsx `Dock`), its
// caret's state (../dock.ts) put against what the dock shows, the rows of the
// tab the caret is on, and its hints: on the line under the shown tab's rows
// while it has one (`+2 more`, `5 of 10`), else at the tab line's right end,
// never on a line of their own. Down from the prompt
// (once the prompt declines it: no line below, no history to walk) gives the
// dock the keys; ←/→ walk the tabs, ↑/↓ the tab line and the rows, Enter and
// the row's other keys act on the caret's row, Escape (or ↑ from the tab
// line, or a typed character, which types in the prompt) gives them back. A
// click on a count and the hint line's `↓ subagents` give the dock the keys
// on their tab (Host `openTab`). On the Subagents tab ctrl+o shows the landed
// and done units, and hides them again. The rows under the line take the lines of the
// tallest tab (`height`), so moving through the tabs moves nothing.
import { Array as Arr, Match as M, Option } from "effect"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, Match, on, onCleanup, Show, Switch, type Accessor, type Setter } from "solid-js"
import { caretRow, COMPOSER, enter, focused, HOME_TAB, opened, RESTING, rowsShown, settle, step, type DockKey as Move, type DockState, type DockView } from "../dock.ts"
import { JOBS_TAB, jobsOf, type Jobs } from "../jobs.ts"
import { footer, type HintCell } from "../panel.ts"
import { SCROLL_STEP } from "../marquee.ts"
import { compact, dockHeight, narrow } from "../rows.ts"
import { TAB_ID as WAKE_TAB_ID, type WakeTab as WakeKind } from "../wakes.ts"
import { WakeTab } from "./composer.tsx"
import type { BodyProps, DockAction, DockFoot } from "./dock.tsx"
import type { DockKey, Host } from "./host.ts"
import { JobTab, shellsOf } from "./jobs.tsx"
import type { Caret } from "./live.tsx"

/** The dock's keys and caret, for the Dock that draws them. */
export type DockNav = ReturnType<typeof useDockNav>

/** The keys that move the caret, with their titles. */
const MOVES: ReadonlyArray<readonly [Move, string]> = [
  ["up", "Dock: up"],
  ["down", "Dock: down"],
  ["left", "Dock: previous tab"],
  ["right", "Dock: next tab"],
  ["escape", "Dock: back to the prompt"],
]

export function useDockNav(
  host: Host,
  input: {
    readonly sessionID: Accessor<Option.Option<string>>
    /** The tabs the dock's line shows, in order, as it shows them with the dock holding the keys or not. */
    readonly tabs: (focused: boolean) => ReadonlyArray<string>
    /** The readings the line counts from, which the tabs' rows count from too. */
    readonly wakeRows: (tab: WakeKind) => number
    readonly jobs: Accessor<Option.Option<Jobs>>
  },
) {
  const [raw, setRaw] = createSignal<DockState>(RESTING)
  const [subagentIds, setSubagentIds] = createSignal<ReadonlyArray<string>>([])
  const [bodyActions, setBodyActions] = createSignal<ReadonlyArray<DockAction>>([])
  // Whether the Subagents tab lists its landed and done units (ctrl+o), and how many there are to list.
  const [landedShown, setLandedShown] = createSignal(false)
  const [landedCount, setLandedCount] = createSignal(0)
  // shift+←/→ on a row on a phone: the cells to move it by hand, counted so the same step twice moves twice. A
  // subagent's row takes it (live.tsx), and so does every tab's own row list (panel.tsx `useNarrowRows`).
  const [sideways, setSideways] = createSignal({ by: 0, count: 0 })
  const counts = (tab: string): number =>
    M.value(tab).pipe(
      M.when(HOME_TAB, () => subagentIds().length),
      M.when(JOBS_TAB, () => jobsOf(input.jobs()).length + Option.match(input.sessionID(), { onNone: () => 0, onSome: (id) => shellsOf(host, id).length })),
      M.when(WAKE_TAB_ID.alarm, () => input.wakeRows("alarm")),
      M.when(WAKE_TAB_ID.monitor, () => input.wakeRows("monitor")),
      M.orElse(() => 0),
    )
  const view: DockView = { tabs: [], rows: counts }
  // The tabs as the line names them with the focus asked for: the jobs item and its tab read the same focus.
  const tabs = createMemo(() => input.tabs(focused(raw())))
  const current = (): DockView => ({ ...view, tabs: tabs() })
  // What the dock draws: the state put right against what it shows now (a tab or a row that left).
  const state = createMemo(() => settle(raw(), current()))
  const isFocused = createMemo(() => focused(state()))
  const move = (key: Move) => void setRaw(step(state(), key, current()))
  const leave = () => void setRaw({ focus: COMPOSER, tab: state().tab })
  /** The tab whose rows show under the line: the caret's while the dock holds the keys, else the subagents. */
  const body = createMemo(() =>
    Option.getOrElse(
      Option.map(Option.liftPredicate(state(), focused), (shown) => shown.tab),
      () => HOME_TAB,
    ),
  )
  const row = createMemo(() => caretRow(state()))
  // On a phone-sized terminal the dock is its tab line until the caret is on a tab (Down, a click on a count, ←/→)
  // or one of its rows; Up or Escape from the tab line hides them again.
  const terminal = useTerminalDimensions()
  const shows = createMemo(() => rowsShown(compact(terminal()), opened(state())))
  /** The lines the rows take: the tallest tab's, while they show (rows.ts `dockHeight`). */
  const height = createMemo(() => Number(shows()) * dockHeight(tabs().map(counts)))

  // Every tab gone gives the prompt the keys for good: a tab that comes back later finds the prompt holding them.
  createEffect(() => {
    const settled = state()
    if (!focused(settled) && focused(raw())) setRaw(settled)
  })
  // A new session on screen starts from the prompt.
  createEffect(on(input.sessionID, () => setRaw(RESTING), { defer: true }))

  // The subagents' keys on the caret's row: Enter opens it, ctrl+d interrupts a running one.
  const subagentActions = createMemo((): ReadonlyArray<DockAction> => {
    const shown = Option.filter(
      Option.flatMap(row(), (at) => Arr.get(subagentIds(), at)),
      (id) => Option.isSome(Option.fromNullishOr(host.session(id))),
    )
    return Option.match(shown, {
      onNone: () => [],
      onSome: (id) => [
        {
          label: "open",
          shortcut: "enter",
          bind: "return",
          run: () => {
            leave()
            host.open(id)
          },
        },
        ...Arr.filter([{ label: "interrupt", shortcut: "ctrl+d", bind: "ctrl+d", run: () => host.interrupt(id) }], () => host.status(id) === "running"),
      ],
    })
  })
  const landedLabel = () => {
    if (landedShown()) return "hide finished"
    return "show finished"
  }
  // ctrl+o on the Subagents tab, on its tab line or its rows, while it has landed or done units: shows them, or hides them.
  const landedAction = createMemo((): ReadonlyArray<DockAction> =>
    Arr.filter(
      [{ label: landedLabel(), shortcut: "ctrl+o", bind: "ctrl+o", run: () => void setLandedShown((shown) => !shown) }],
      () => isFocused() && state().tab === HOME_TAB && landedCount() > 0,
    ),
  )
  const actions = createMemo((): ReadonlyArray<DockAction> => {
    if (Option.isNone(row())) return landedAction()
    if (body() === HOME_TAB) return [...subagentActions(), ...landedAction()]
    return bodyActions()
  })
  const hints = createMemo(() => {
    const down = Arr.filter([{ label: "rows", shortcut: "down" }], () => state().focus.at === "tabs" && counts(state().tab) > 0)
    return [...down, ...actions().map((action) => ({ label: action.label, shortcut: action.shortcut }))]
  })

  host.dockKeys(() => ({
    where: "prompt",
    keys: [
      {
        title: "Go to the dock",
        bind: "down",
        run: () => {
          // Off a session the key goes on; in one it is the dock's, even with nothing to show.
          if (Option.isNone(input.sessionID())) return false
          void setRaw(enter(state(), current()))
        },
      },
    ],
  }))
  /** Enter: the caret's row's own Enter; on the tab line, as Down. */
  const act = () =>
    Option.match(row(), {
      onNone: () => move("down"),
      onSome: () => Option.map(Arr.findFirst(actions(), (action) => action.bind === "return"), (action) => action.run()),
    })
  /** shift+←/→ on a phone's row: moves the row's words by hand (live.tsx, panel.tsx, marquee.ts). */
  const sidewaysKeys = (): ReadonlyArray<DockKey> =>
    Arr.filter(
      [
        { title: "Dock: scroll the row left", bind: "shift+left", run: () => void setSideways((was) => ({ by: -SCROLL_STEP, count: was.count + 1 })) },
        { title: "Dock: scroll the row right", bind: "shift+right", run: () => void setSideways((was) => ({ by: SCROLL_STEP, count: was.count + 1 })) },
      ],
      () => narrow(terminal()) && Option.isSome(row()),
    )
  const dockKeys = (): ReadonlyArray<DockKey> => [
    ...MOVES.map(([key, title]): DockKey => ({ title, bind: key, run: () => move(key) })),
    ...sidewaysKeys(),
    { title: "Dock: act on the row", bind: "return", run: () => void act() },
    ...actions().flatMap((action): ReadonlyArray<DockKey> => Arr.filter([{ title: `Dock: ${action.label}`, bind: action.bind, run: action.run }], () => action.bind !== "return")),
  ]
  host.dockKeys(() => ({ where: "dock", keys: Arr.filter(dockKeys(), () => isFocused()) }))
  host.holdKeys(isFocused)
  // A typed character goes to the prompt, and so do the keys.
  host.onTyped(() => {
    if (isFocused()) leave()
  })

  // A tab asked for (a click on a count, `↓ subagents`, /queue): the dock takes the keys on it, when it shows it.
  createEffect(
    on(host.wantedTab, (wanted) =>
      Option.map(wanted, (id) => {
        host.tookTab()
        if (tabs().includes(id)) setRaw(enter(state(), current(), id))
        else host.notify("Nothing to show there now", "info")
      }),
    ),
  )

  // The hints while the dock holds the keys, in the hint line's words; none while the prompt has them.
  const cells = createMemo((): ReadonlyArray<HintCell> => {
    if (!isFocused()) return []
    return footer(hints(), tabs().length)
  })
  // The lines under the rows that show now, the subagents' and the other tab's: the hints go on the shown tab's.
  const [subagentFeet, setSubagentFeet] = createSignal(0)
  const [bodyFeet, setBodyFeet] = createSignal(0)
  const slot = (set: Setter<number>): DockFoot => ({
    hints: cells,
    mount: () => {
      set((count) => count + 1)
      onCleanup(() => set((count) => count - 1))
    },
  })
  const footed = () => {
    if (body() === HOME_TAB) return subagentFeet() > 0
    return bodyFeet() > 0
  }
  /** The hints at the tab line's right end: while no line under the shown rows takes them. */
  const tabLineHints = createMemo(() => Arr.filter(cells(), () => !footed()))

  const subagentCaret: Caret = { row, on: isFocused, rows: setSubagentIds, shows, foot: slot(setSubagentFeet), landed: landedShown, landedCount: setLandedCount, sideways, seen: () => shows() && body() === HOME_TAB }
  const bodyFoot = slot(setBodyFeet)
  return { state, focused: isFocused, tabs, body, row, shows, height, leave, setActions: setBodyActions, subagentCaret, bodyFoot, tabLineHints, sideways }
}

/** The rows of the tab the caret is on, while it is not the subagents (live.tsx draws theirs). */
export function DockBody(props: { readonly host: Host; readonly sessionID: string; readonly nav: DockNav }) {
  const body: BodyProps = {
    host: props.host,
    get sessionID() {
      return props.sessionID
    },
    caret: () => props.nav.row(),
    actions: (actions) => props.nav.setActions(actions),
    leave: () => props.nav.leave(),
    foot: props.nav.bodyFoot,
    sideways: props.nav.sideways,
  }
  return (
    <Show when={props.nav.shows()}>
      <Switch>
        <Match when={props.nav.body() === JOBS_TAB}>
          <JobTab {...body} />
        </Match>
        <Match when={props.nav.body() === WAKE_TAB_ID.alarm}>
          <WakeTab {...body} tab="alarm" />
        </Match>
        <Match when={props.nav.body() === WAKE_TAB_ID.monitor}>
          <WakeTab {...body} tab="monitor" />
        </Match>
      </Switch>
    </Show>
  )
}
