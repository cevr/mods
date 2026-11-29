// The live subagent rows beneath the composer: one line per subagent of the
// route's family, as `@dotfiles/opencode-subagents` reads and formats it. A
// row opens its session on click and brightens under the pointer; inside a
// subagent the current one is marked. They show whether or not the host shows
// the session's sidebar, which carries only the queue. A phone-sized terminal
// (rows.ts, `compact`) draws none, the count line above them still opening
// every one; resized back, they return. Past six rows the wheel over them
// scrolls them in place, the count line under them saying where they are.
import { rowOf, type PaneWorkerView } from "@dotfiles/opencode-pane-agent/worker"
import { columns, format, sameSegments, spinner, stateTone, type Columns, type Kind } from "@dotfiles/opencode-subagents/line"
import { keptMemo } from "@dotfiles/opencode-subagents/solid/kept"
import { subagents, visible, type Row as SubagentRow } from "@dotfiles/opencode-subagents/subagent-row"
import type { BoxRenderable, MouseEvent, RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { Option } from "effect"
import { createEffect, createMemo, createSignal, Index, on, onCleanup, Show, type Accessor } from "solid-js"
import { wholeSecond } from "../clock.ts"
import { follow, position } from "../dock.ts"
import { CAP, compact, countLine, scrolled, windowed } from "../rows.ts"
import { useNow } from "./clock.ts"
import type { Host } from "./host.ts"
import { useSessionLink } from "./link.ts"
import { roleColor } from "./tone.ts"

/**
 * The dock's caret over the rows (tui/chrome.tsx): the row it is on, none on
 * the tab line; whether the dock holds the keys, when every row leads with the
 * caret's column; and where the rows' ids go as they change.
 */
export type Caret = {
  readonly row: Accessor<Option.Option<number>>
  readonly on: Accessor<boolean>
  readonly rows: (ids: ReadonlyArray<string>) => void
}

/** Where the dock's caret is for one row: the dock without the keys, on this row, or on another. */
type RowCaret = "off" | "here" | "away"

/** A row's mark column: the dock's caret while it holds the keys, else the shown subagent's mark inside a subagent. */
function markOf(caret: RowCaret, marking: boolean, marked: boolean) {
  if (caret === "here") return MARKS.marked
  if (caret === "away") return MARKS.unmarked
  if (!marking) return MARKS.none
  if (marked) return MARKS.marked
  return MARKS.unmarked
}
const MARKS = {
  marked: { mark: "marked" },
  unmarked: { mark: "unmarked" },
  none: {},
} satisfies Record<string, { readonly mark?: "marked" | "unmarked" }>

/** The rows for `sessionID`'s family; `child` when the route is one of the subagents, which is then marked. */
export function SubagentRows(props: { host: Host; sessionID: string; child: boolean; caret: Caret }) {
  const terminal = useTerminalDimensions()
  // Unmounted while compact, so no clock ticks for rows that are not drawn.
  return (
    <Show when={!compact(terminal())}>
      <Rows host={props.host} sessionID={props.sessionID} child={props.child} caret={props.caret} />
    </Show>
  )
}

function Rows(props: { host: Host; sessionID: string; child: boolean; caret: Caret }) {
  const paneWorkers = props.host.paneAgents(() => Option.some(props.sessionID))
  const paneById = createMemo(() => new Map(paneWorkers().map((worker) => [worker.id, worker] as const)))
  const all = createMemo(() => {
    const family = props.host.subagents(props.sessionID)
    const subagentList = subagents(family, family.root)
    const paneRows = paneWorkers().map(rowOf)
    if (paneRows.length === 0) return subagentList
    return [...subagentList, ...paneRows]
  })
  // The clock ticks while a row works or waits, and settles once none does.
  // Whether rows are live depends on the clock, so the clock follows a signal set after both
  // exist: Solid may run useNow's effect at once, before a later `const` is initialised.
  const [active, setActive] = createSignal(false)
  const ticks = useNow(active)
  // The rows read the clock in whole seconds, the unit their elapsed time shows: every row's
  // time and spinner turn on the same tick, once a second, and the ticks between draw nothing.
  const now = createMemo(() => wholeSecond(ticks()))
  const live = createMemo(() => visible(all(), now()).length > 0)
  createEffect(() => setActive(live()))
  const current = () => (props.child ? { current: props.sessionID } : {})
  const list = createMemo(() => visible(all(), now(), current()))
  // The caret walks the rows drawn; none once they are not.
  createEffect(() => props.caret.rows(list().map((row) => row.id)))
  onCleanup(() => props.caret.rows([]))
  // The strip mounts again when it was hidden (no rows) and comes back, so its scroll starts at the top then.
  return (
    <Show when={list().length > 0}>
      <Strip host={props.host} sessionID={props.sessionID} child={props.child} list={list} now={now} paneById={paneById} caret={props.caret} />
    </Show>
  )
}

/**
 * The rows in view and the count line. The wheel over them scrolls them a row
 * a step, in place: the strip keeps its height, and the transcript behind it
 * stays. The offset is a place in the list, so ticks and rows changing state
 * keep it, and a row leaving while scrolled clamps it (rows.ts, `windowed`).
 */
function Strip(props: {
  host: Host
  sessionID: string
  child: boolean
  list: Accessor<ReadonlyArray<SubagentRow>>
  now: Accessor<number>
  paneById: Accessor<ReadonlyMap<string, PaneWorkerView>>
  caret: Caret
}) {
  const [offset, setOffset] = createSignal(0)
  // The window follows the caret, moved as little as holds it.
  createEffect(() => Option.map(props.caret.row(), (row) => setOffset((at) => follow(at, row, props.list().length, CAP))))
  const shown = createMemo(() => windowed(props.list(), offset()))
  const caretAt = (index: number): RowCaret => {
    if (!props.caret.on()) return "off"
    if (Option.contains(props.caret.row(), shown().offset + index)) return "here"
    return "away"
  }
  const footLine = () =>
    Option.getOrElse(
      Option.map(
        Option.filter(props.caret.row(), () => shown().total > CAP),
        (row) => position(row, shown().total),
      ),
      () => countLine(shown(), props.child),
    )
  // Kept clamped, so a step after rows left starts from the window drawn.
  createEffect(() => {
    const clamped = shown().offset
    if (clamped !== offset()) setOffset(clamped)
  })
  const cols = createMemo(() => columns(shown().rows))
  const terminal = useTerminalDimensions()
  const [measured, setMeasured] = createSignal<number>()
  const width = createMemo(() => measured() ?? Math.max(0, terminal().width - 2))
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      onSizeChange={function (this: BoxRenderable) {
        const value = this.width
        queueMicrotask(() => setMeasured(value))
      }}
      onMouseScroll={(event: MouseEvent) => {
        // The strip takes every wheel step over it, moved or not: none reaches the transcript.
        event.stopPropagation()
        setOffset((at) => scrolled(at, event.scroll?.direction ?? "", props.list().length))
      }}
    >
      {/* By place, not by object: a tick gives every live row a new object, and a row kept in place only redraws what changed. */}
      <Index each={shown().rows}>
        {(row, index) => (
          <Row
            caret={caretAt(index)}
            host={props.host}
            row={row()}
            width={width()}
            columns={cols()}
            now={props.now}
            marked={props.child && row().id === props.sessionID}
            marking={props.child}
            paneWorker={props.paneById().get(row().id)}
          />
        )}
      </Index>
      <Show when={footLine()}>
        {(line) => (
          <text wrapMode="none" truncate fg={props.host.theme().text.faint}>
            {line()}
          </text>
        )}
      </Show>
    </box>
  )
}

const paneDetailMessage = (worker: PaneWorkerView): string => {
  const lines = [
    `Harness: ${worker.harness}`,
    `State: ${worker.state} (${worker.update})`,
    `Rex pane: ${worker.blockId} (session ${worker.rexSessionId})`,
    `Result file: ${worker.resultFile}`,
  ]
  const tail = Option.filter(Option.fromUndefinedOr(worker.lastLines), (text) => text.length > 0)
  if (Option.isSome(tail)) {
    lines.push("", "Last lines:", tail.value)
  }
  return lines.join("\n")
}

function Row(props: {
  host: Host
  row: SubagentRow
  width: number
  columns: Columns
  now: Accessor<number>
  marked: boolean
  marking: boolean
  paneWorker?: PaneWorkerView
  /** While the dock holds the keys: whether the caret is on this row. */
  caret: RowCaret
}) {
  const paneWorker = () => Option.fromUndefinedOr(props.paneWorker)
  // Demand follows the rendered child, not the family, a timer tick, or a
  // streamed token. A fresh TUI must request the same history as a warm one.
  createEffect(
    on(
      () => props.row.id,
      (sessionID) => {
        if (Option.isNone(paneWorker())) props.host.syncSubagentMessages(sessionID)
      },
    ),
  )
  const theme = () => props.host.theme()
  const link = useSessionLink(props.host, () =>
    Option.getOrUndefined(
      Option.filter(Option.some(props.row.id), () => !props.marked && Option.isNone(paneWorker())),
    ),
  )
  const [paneHover, setPaneHover] = createSignal(false)
  const handlers = () =>
    Option.match(paneWorker(), {
      onNone: () => link.handlers,
      onSome: (worker) => ({
        onMouseOver: () => setPaneHover(true),
        onMouseOut: () => setPaneHover(false),
        onMouseUp: () => {
          if (!props.host.selecting()) {
            props.host.showDetail(`${worker.role} ${worker.harness} · ${worker.unit}`, paneDetailMessage(worker))
          }
        },
      }),
    })
  // A reading that draws the same words keeps the segments, so it requests no frame.
  const segments = keptMemo(
    () =>
      format(props.row, props.width, {
        columns: props.columns,
        // One clock for every spinner, so the rows turn together.
        spinner: spinner(props.now()),
        // The dock's caret takes the mark column while the dock holds the keys.
        ...markOf(props.caret, props.marking, props.marked),
      }),
    sameSegments,
  )
  // The state shows only as the leading diamond, so its colour carries it (line.ts, `stateTone`).
  const stateColor = (): RGBA => {
    const tone = stateTone(props.row.state)
    if (tone === "success") return theme().text.feedback.success.base
    if (tone === "warning") return theme().text.feedback.warning.base
    if (tone === "error") return theme().text.feedback.error.base
    if (tone === "info") return theme().text.feedback.info.base
    return theme().text.muted
  }
  const bright = () => link.hover() || paneHover() || props.marked || props.caret === "here"
  const color = (kind: Kind): RGBA => {
    if (kind === "lead") return stateColor()
    if (kind === "role") return roleColor(theme(), props.row.tone)
    if (kind === "mark") return theme().text.base
    if (kind === "faint" || kind === "model") return theme().text.faint
    if (kind === "stale") return theme().text.feedback.warning.base
    if (kind === "update" && props.row.state === "blocked") return theme().text.feedback.warning.base
    if (kind === "update" && props.row.state === "failed") return theme().text.feedback.error.base
    return bright() ? theme().text.base : theme().text.muted
  }
  return (
    <box height={1} flexShrink={0} {...handlers()}>
      <text wrapMode="none" truncate>
        <Index each={segments()}>
          {(segment) => {
            // A segment whose words change keeps its colour, and sets no style again.
            const kind = createMemo(() => segment().kind)
            return <span style={{ fg: color(kind()) }}>{segment().text}</span>
          }}
        </Index>
      </text>
    </box>
  )
}
