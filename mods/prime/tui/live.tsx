// The dock's subagent list beneath the composer: one row per unit the route's
// family works (../units.ts), its name, its track from new to landed, its stage,
// how many agents work it now, what its newest agent does and how long. A row
// opens its newest agent's session on click and brightens under the pointer;
// inside a subagent the unit of the one shown is marked. Landed and done units
// (../units.ts `hidden`) hide until ctrl+o shows them (tui/dock-nav.tsx). They show whether or not the host
// shows the session's sidebar, which carries only the queue. A phone-sized
// terminal (rows.ts, `compact`) draws none until the dock's caret goes down into
// them (dock.ts, `opened`); resized back, they return. Past six rows the wheel
// over them scrolls them in place, the count line under them saying where they are.
import { landsOf, recordOf, unavailableOf } from "@dotfiles/decider/dock-record"
import { rowOf, type PaneWorkerView } from "@dotfiles/opencode-pane-agent/worker"
import { keptMemo } from "@dotfiles/opencode-subagents/solid/kept"
import { subagents } from "@dotfiles/opencode-subagents/subagent-row"
import type { BoxRenderable, MouseEvent, RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { Match, Option } from "effect"
import { createEffect, createMemo, createSignal, Index, on, onCleanup, Show, type Accessor } from "solid-js"
import { wholeSecond } from "../clock.ts"
import { follow, position } from "../dock.ts"
import { CAP, countLine, scrolled, windowed } from "../rows.ts"
import { hidden, shownUnits, toneOf, unitColumns, unitLine, unitsOf, type StateTone, type Unit, type UnitColumns, type UnitKind, type UnitSegment } from "../units.ts"
import { useNow } from "./clock.ts"
import { FootLine, type DockFoot } from "./dock.tsx"
import { Words } from "./words.tsx"
import type { Host } from "./host.ts"
import { useSessionLink } from "./link.ts"

/**
 * The dock's caret over the rows (tui/chrome.tsx): the row it is on, none on
 * the tab line; whether the dock holds the keys, when the caret's row's name
 * is underlined; where the rows' ids go as they change; whether they are
 * drawn (not on a collapsed dock); where the line under them takes the dock's
 * hints; whether the landed units show (ctrl+o), and where their count goes.
 */
export type Caret = {
  readonly row: Accessor<Option.Option<number>>
  readonly on: Accessor<boolean>
  readonly rows: (ids: ReadonlyArray<string>) => void
  readonly shows: Accessor<boolean>
  readonly foot: DockFoot
  readonly landed: Accessor<boolean>
  readonly landedCount: (count: number) => void
}

/**
 * The units of `sessionID`'s family; `child` when the route is one of the subagents, whose unit is then marked.
 * While the dock's line shows (`lined`) they all show; once it does not, only a subagent's view keeps a row, its own unit's.
 */
export function SubagentRows(props: { host: Host; sessionID: string; child: boolean; lined: boolean; caret: Caret }) {
  const paneWorkers = props.host.paneAgents(() => Option.some(props.sessionID))
  const paneById = createMemo(() => new Map(paneWorkers().map((worker) => [worker.id, worker] as const)))
  const family = createMemo(() => props.host.subagents(props.sessionID))
  // Every subagent, live or not: a unit with none live stays at its last stage, and its land is read from the root's dock record.
  const all = createMemo(() => [...subagents(family(), family().root), ...paneWorkers().map(rowOf)])
  // The root's dock record (decider/dock-record.ts): the candidate batches its verifies built, a batch's verifier shown
  // on its units' rows. The session holds it, so a TUI opened later reads it too.
  const record = createMemo(() => recordOf(Option.fromUndefinedOr(props.host.session(family().root))))
  const batches = () => record().batches
  // The units as the host's ledger holds them (the orchestrate plugin's dock RPC): the workspaces its lands pushed, read
  // by any TUI opened at any time. A ledger that does not answer lands none, and its line says why.
  const ledger = props.host.dock(() => Option.some(family().root))
  const lands = createMemo(() => Option.match(ledger(), { onNone: () => [], onSome: landsOf }))
  const ledgerLine = createMemo(() => Option.flatMap(ledger(), unavailableOf))
  // The clock ticks while a unit is live, and settles once none is. It follows a signal set after both exist: Solid
  // may run useNow's effect at once, before a later `const` is initialised.
  const [active, setActive] = createSignal(false)
  const ticks = useNow(active)
  // The rows read the clock in whole seconds, the unit their ages show: every row's age turns on the same tick.
  const now = createMemo(() => wholeSecond(ticks()))
  const units = createMemo(() => unitsOf(all(), lands(), now(), batches()))
  createEffect(() => setActive(units().some((unit) => unit.active)))
  const list = createMemo(() => {
    if (props.lined) return shownUnits(units(), props.caret.landed())
    return units().filter((unit) => props.child && unit.ids.includes(props.sessionID))
  })
  createEffect(() => props.caret.landedCount(units().filter(hidden).length))
  // The caret walks the rows drawn; none once they are not.
  createEffect(() => props.caret.rows(list().map((unit) => unit.id)))
  onCleanup(() => props.caret.rows([]))
  onCleanup(() => props.caret.landedCount(0))
  // The strip mounts again when it was hidden (no rows, or a collapsed dock) and comes back, so its scroll starts at
  // the top then. The rows' ids go to the caret while hidden too: Down into a collapsed dock opens them.
  return (
    <Show when={list().length > 0 && props.caret.shows()}>
      <Strip host={props.host} sessionID={props.sessionID} child={props.child} list={list} paneById={paneById} caret={props.caret} notice={ledgerLine} />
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
  list: Accessor<ReadonlyArray<Unit>>
  paneById: Accessor<ReadonlyMap<string, PaneWorkerView>>
  caret: Caret
  /** A line under the rows: why the ledger does not answer, while it does not. */
  notice: Accessor<Option.Option<string>>
}) {
  const [offset, setOffset] = createSignal(0)
  // The window follows the caret, moved as little as holds it.
  createEffect(() => Option.map(props.caret.row(), (row) => setOffset((at) => follow(at, row, props.list().length, CAP))))
  const shown = createMemo(() => windowed([...props.list()], offset()))
  const caretAt = (index: number) => props.caret.on() && Option.contains(props.caret.row(), shown().offset + index)
  const footLine = () =>
    Option.getOrElse(
      Option.map(
        Option.filter(props.caret.row(), () => shown().total > CAP),
        (row) => position(row, shown().total),
      ),
      // While the dock holds the keys its hints take the place of the way down.
      () => countLine(shown(), props.child || props.caret.on()),
    )
  // Kept clamped, so a step after rows left starts from the window drawn.
  createEffect(() => {
    const clamped = shown().offset
    if (clamped !== offset()) setOffset(clamped)
  })
  const terminal = useTerminalDimensions()
  const [measured, setMeasured] = createSignal<number>()
  const width = createMemo(() => Option.getOrElse(Option.fromUndefinedOr(measured()), () => Math.max(0, terminal().width - 2)))
  // The columns are the whole list's, so a row scrolled into view lines up with the rest; inside a subagent the mark
  // column leads every row.
  const cols = createMemo(() => unitColumns(props.list(), width() - Number(props.child) * 2))
  const marked = (unit: Unit) => Option.map(Option.liftPredicate(unit, () => props.child), (shownUnit) => shownUnit.ids.includes(props.sessionID))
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
        setOffset((at) => scrolled(at, Option.getOrElse(Option.fromUndefinedOr(event.scroll?.direction), () => ""), props.list().length))
      }}
    >
      {/* By place, not by object: a tick gives every live unit a new object, and a row kept in place only redraws what changed. */}
      <Index each={shown().rows}>
        {(unit, index) => (
          <UnitRow
            caret={caretAt(index)}
            host={props.host}
            unit={unit()}
            width={width()}
            columns={cols()}
            mark={marked(unit())}
            paneWorker={props.paneById().get(unit().id)}
          />
        )}
      </Index>
      <Show when={Option.getOrUndefined(props.notice())}>
        {(line) => (
          <text wrapMode="none" truncate fg={props.host.theme().text.faint}>
            {line()}
          </text>
        )}
      </Show>
      <Show when={footLine()}>{(line) => <FootLine host={props.host} text={line()} foot={props.caret.foot} />}</Show>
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

/** Two lines of segments that read the same keep the drawn ones, so a tick that changes no word requests no frame. */
const sameLine = (a: ReadonlyArray<UnitSegment>, b: ReadonlyArray<UnitSegment>) =>
  a.length === b.length && a.every((segment, at) => segment.text === b[at]?.text && segment.kind === b[at]?.kind)

function UnitRow(props: {
  host: Host
  unit: Unit
  width: number
  columns: UnitColumns
  /** Inside a subagent: whether this unit is the shown one's; none in a session. */
  mark: Option.Option<boolean>
  paneWorker?: PaneWorkerView
  /** While the dock holds the keys: whether the caret is on this row, which underlines its name. */
  caret: boolean
}) {
  const paneWorker = () => Option.fromUndefinedOr(props.paneWorker)
  // Demand follows the rendered unit's newest agent, not the family, a timer tick, or a streamed token. A fresh TUI
  // must request the same history as a warm one.
  createEffect(
    on(
      () => props.unit.id,
      (sessionID) => {
        if (Option.isNone(paneWorker())) props.host.syncSubagentMessages(sessionID)
      },
    ),
  )
  const theme = () => props.host.theme()
  const marked = () => Option.getOrElse(props.mark, () => false)
  const link = useSessionLink(props.host, () =>
    Option.getOrUndefined(Option.filter(Option.some(props.unit.id), () => !marked() && Option.isNone(paneWorker()))),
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
  const segments = keptMemo(() => unitLine(props.unit, props.width, props.columns, props.mark), sameLine)
  const bright = () => link.hover() || paneHover() || marked()
  // The state's colour (../units.ts `toneOf`): its diamond on the track, its stage word, its count, what it waits on.
  // A landed unit's are the success colour.
  const toneColor = (tone: StateTone): RGBA =>
    Match.value(tone).pipe(
      Match.when("accent", () => theme().hue.accent[300]),
      Match.when("warning", () => theme().text.feedback.warning.base),
      Match.when("dim", () => theme().text.muted),
      Match.when("faint", () => theme().text.faint),
      Match.exhaustive,
    )
  const stateColor = (): RGBA => {
    if (props.unit.stage === "landed") return theme().text.feedback.success.base
    return toneColor(toneOf(props.unit))
  }
  const updateColor = (): RGBA => {
    if (props.unit.state === "blocked") return theme().text.feedback.warning.base
    if (props.unit.state === "failed") return theme().text.feedback.error.base
    if (bright()) return theme().text.base
    return theme().text.muted
  }
  const liveColor = (kind: UnitKind): RGBA =>
    Match.value(kind).pipe(
      Match.when("name", () => theme().text.base),
      Match.when("mark", () => theme().text.base),
      Match.when("done", () => theme().text.feedback.success.base),
      Match.whenOr("now", "stage", "count", "wait", stateColor),
      Match.when("update", updateColor),
      Match.when("model", () => theme().text.muted),
      Match.orElse(() => theme().text.faint),
    )
  // A unit with no live agent is dimmed: its name muted, the rest faint.
  const color = (kind: UnitKind): RGBA => {
    if (props.unit.active || props.unit.stage === "landed") return liveColor(kind)
    if (kind === "name" || kind === "mark") return theme().text.muted
    return theme().text.faint
  }
  return (
    <box height={1} flexShrink={0} {...handlers()}>
      <text wrapMode="none" truncate>
        <Index each={segments()}>
          {(segment) => {
            // A segment whose words change keeps its colour, and sets no style again.
            const kind = createMemo(() => segment().kind)
            return <Words text={segment().text} fg={color(kind())} on={props.caret && kind() === "name"} />
          }}
        </Index>
      </text>
    </box>
  )
}
