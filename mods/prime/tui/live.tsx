// The dock's subagent list beneath the composer: one row per unit the route's
// family works (../units.ts), its name, its track (plan, implement, verify), its stage,
// how many agents work it now, what its newest agent does and how long. A row
// opens its newest agent's session on click and brightens under the pointer;
// inside a subagent the unit of the one shown is marked. Landed and done units
// (../units.ts `hidden`) hide until ctrl+o shows them (tui/dock-nav.tsx). They show whether or not the host
// shows the session's sidebar, which carries only the queue. A phone-sized
// terminal (rows.ts, `compact`) draws none until the dock's caret is on a tab or
// one of its rows (dock.ts, `opened`); resized back, they return. Past six rows the wheel
// over them scrolls them in place, the count line under them saying where they are.
// On a phone (rows.ts, `narrow`) a row keeps its name, its track and its model with
// its effort, drops its stage word, and what does not fit after the track moves as a
// marquee (marquee.ts): one timer for the strip, set only while a shown row moves. A
// sideways wheel step, shift with the wheel or shift+←/→ on the caret's row moves the
// row by hand and holds it there until it leaves view.
import { landsOf, recordOf, unavailableOf } from "@dotfiles/decider/dock-record"
import { once } from "@dotfiles/opencode-subagents/activity"
import { is, list as listOf } from "@dotfiles/opencode-subagents/same"
import { rowOf, type PaneWorkerView } from "@dotfiles/opencode-pane-agent/worker"
import { keptMemo } from "@dotfiles/opencode-subagents/solid/kept"
import { startLoaded, stepped, subagents, type Row } from "@dotfiles/opencode-subagents/subagent-row"
import type { BoxRenderable, MouseEvent, RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { Equal, Match, Option } from "effect"
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { createEffect, createMemo, createSignal, Index, on, onCleanup, Show, type Accessor } from "solid-js"
import { wholeSecond } from "../clock.ts"
import { follow, position } from "../dock.ts"
import { cellsOf, marqueeAt, MARQUEE_STEP_MS, nudged, overflowOf, sidewaysOf, windowOf } from "../marquee.ts"
import { CAP, countLine, narrow, rowWidth, scrolled, windowed } from "../rows.ts"
import { keptUnits, narrowColumns, shownUnits, toneOf, unitColumns, unitLine, unitParts, type StateTone, type Unit, type UnitColumns, type UnitKind, type UnitSegment } from "../units.ts"
import { useNow } from "./clock.ts"
import { dockSteps } from "./dock-steps.ts"
import { sameIDs } from "./family.ts"
import { FootLine, type DockFoot } from "./dock.tsx"
import { Words } from "./words.tsx"
import type { Host } from "./host.ts"
import { useSessionLink } from "./link.ts"

/** A pane worker's row: one object while the worker's reading is, as a subagent's is while its session is. */
const paneRow = once((worker: PaneWorkerView): Row => rowOf(worker))
const sameRows = listOf(is<Row>())

/**
 * The dock's caret over the rows (tui/chrome.tsx): the row it is on, none on
 * the tab line; whether the dock holds the keys, when the caret's row's name
 * is underlined; where the rows' ids go as they change; whether they are
 * drawn (not on a collapsed dock); where the line under them takes the dock's
 * hints; whether the landed units show (ctrl+o), and where their count goes;
 * the cells shift+←/→ last moved the caret's row by, on a phone; whether the rows are on screen.
 */
export type Caret = {
  readonly row: Accessor<Option.Option<number>>
  readonly on: Accessor<boolean>
  readonly rows: (ids: ReadonlyArray<string>) => void
  readonly shows: Accessor<boolean>
  readonly foot: DockFoot
  readonly landed: Accessor<boolean>
  readonly landedCount: (count: number) => void
  readonly sideways: Accessor<{ readonly by: number; readonly count: number }>
  /** Whether the subagents' rows are on screen: shown, and their tab the one under the line (else they wait unseen). */
  readonly seen: Accessor<boolean>
}

/**
 * The units of `sessionID`'s family; `child` when the route is one of the subagents, whose unit is then marked.
 * While the dock's line shows (`lined`) they all show; once it does not, only a subagent's view keeps a row, its own unit's.
 */
export function SubagentRows(props: { host: Host; sessionID: string; child: boolean; lined: boolean; caret: Caret }) {
  const paneWorkers = props.host.paneAgents(() => Option.some(props.sessionID))
  const paneById = createMemo(() => new Map(paneWorkers().map((worker) => [worker.id, worker] as const)))
  const family = createMemo(() => props.host.subagents(props.sessionID))
  // The root alone, so a change in the family reads neither its record nor its ledger again.
  const root = createMemo(() => family().root)
  // The root's dock record (decider/dock-record.ts): the candidate batches its verifies built, a batch's verifier shown
  // as one row that counts its units. The session holds it, so a TUI opened later reads it too.
  const batches = keptMemo(() => recordOf(Option.fromUndefinedOr(props.host.session(root()))).batches, Equal.equals)
  // The units as the host's ledger holds them (the orchestrate plugin's dock RPC): the workspaces its lands pushed, read
  // by any TUI opened at any time. A ledger that does not answer lands none, and its line says why.
  // Between its polls it is read again when a unit starts or stops being worked and when ctrl+o lists the finished
  // units, whose rows say `landed`; never on what a worker says.
  const [worked, setWorked] = createSignal<ReadonlyArray<string>>([], { equals: sameIDs })
  // It names the rows shown whose step this TUI does not know (dock-steps.ts), set once the rows are.
  const kept = dockSteps()
  const [asked, setAsked] = createSignal<ReadonlyArray<string>>([], { equals: sameIDs })
  const [answers, setAnswers] = createSignal(0)
  const answered = (children: ReadonlyArray<string>) => {
    kept.answered(children)
    setAnswers((count) => count + 1)
  }
  const ledger = props.host.dock(() => Option.some(root()), { children: asked, answered }, () => [...worked(), String(props.caret.landed())])
  // Every subagent, live or not: a unit with none live stays at its last stage, and its land is read from the ledger. A
  // child whose start this TUI has not loaded (it opened later) has its step from the ledger too.
  // A change that leaves every row the object it was changes no unit.
  const steps = createMemo(() => kept.take(ledger()))
  const all = keptMemo((): ReadonlyArray<Row> => [...stepped(family(), subagents(family(), family().root), steps()), ...paneWorkers().map(paneRow)], sameRows)
  const lands = keptMemo(() => Option.match(ledger(), { onNone: () => [], onSome: landsOf }), Equal.equals)
  const ledgerLine = createMemo(() => Option.flatMap(ledger(), unavailableOf))
  // The clock ticks while a unit is live, and settles once none is. It follows a signal set after both exist: Solid
  // may run useNow's effect at once, before a later `const` is initialised.
  const [active, setActive] = createSignal(false)
  const ticks = useNow(active)
  // The rows read the clock in whole seconds, the unit their ages show: every row's age turns on the same tick.
  const now = createMemo(() => wholeSecond(ticks()))
  // The units are kept (../units.ts `keptUnits`): a change takes the rows that changed, and a tick reads the units shown
  // alone, the finished ones only while ctrl+o lists them.
  const take = keptUnits()
  const units = createMemo(() => take(all(), lands(), batches()))
  createEffect(() => {
    setActive(units().working.length > 0)
    setWorked(units().working)
  })
  const front = createMemo(() => units().front(now()))
  const list = createMemo(() => {
    if (!props.lined) return [props.sessionID].filter(() => props.child).flatMap((id) => units().holding(id, now()))
    if (props.caret.landed()) return shownUnits(units().every(now()), true)
    return front()
  })
  createEffect(() => {
    answers()
    steps()
    setAsked(kept.ask(list().flatMap((unit) => unit.ids), startLoaded(family())))
  })
  const ids = keptMemo(() => list().map((unit) => unit.id), sameIDs)
  // What ctrl+o adds: the units not shown without it (a parent kept for its live descendants is shown already).
  createEffect(() => props.caret.landedCount(units().size - front().length))
  // The caret walks the rows drawn; none once they are not.
  createEffect(() => props.caret.rows(ids()))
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
  const width = createMemo(() => Option.getOrElse(Option.fromUndefinedOr(measured()), () => rowWidth(terminal().width)))
  // The columns are the whole list's, so a row scrolled into view lines up with the rest; inside a subagent the mark
  // column leads every row.
  const phone = createMemo(() => narrow(terminal()))
  const cols = createMemo(() => {
    if (phone()) return narrowColumns(props.list(), width(), Number(props.child) * 2)
    return unitColumns(props.list(), width() - Number(props.child) * 2)
  })
  const marked = (unit: Unit) => Option.map(Option.liftPredicate(unit, () => props.child), (shownUnit) => shownUnit.ids.includes(props.sessionID))
  // On a phone, each shown row in its two parts, and how far the part after the track can move in the room left.
  const moves = createMemo(() =>
    shown().rows.map((unit) => {
      const parts = unitParts(unit, cols(), marked(unit))
      const room = width() - cellsOf(parts.lead)
      return { id: unit.id, parts, room, overflow: Number(phone()) * overflowOf(cellsOf(parts.rest), room) }
    }),
  )
  // The rows the owner moved by hand, at the offset he left each: held there, until the row leaves view.
  const [held, setHeld] = createSignal<ReadonlyMap<string, number>>(new Map())
  createEffect(
    on(
      () => shown().rows.map((unit) => unit.id).join("\n"),
      (ids) => setHeld((was) => new Map([...was].filter(([id]) => ids.split("\n").includes(id)))),
      { defer: true },
    ),
  )
  // The marquee's steps: one timer for the strip, set only while it is on screen and a row moves that no hand holds.
  const [tick, setTick] = createSignal(0)
  const marquee = createMemo(() => props.caret.seen() && moves().some((row) => row.overflow > 0 && !held().has(row.id)))
  createEffect(() => {
    if (!marquee()) return
    onCleanup(TuiClock.every(MARQUEE_STEP_MS, () => setTick((at) => at + 1)))
  })
  const offsetOf = (row: { readonly id: string; readonly overflow: number }) => Option.getOrElse(Option.fromUndefinedOr(held().get(row.id)), () => marqueeAt(tick(), row.overflow))
  /** The part of a phone's row after its lead: the window the marquee or a hand puts in view, or all of it when it fits. */
  const shownRest = (row: (typeof moves extends () => ReadonlyArray<infer R> ? R : never)): ReadonlyArray<UnitSegment> => {
    if (row.overflow === 0) return row.parts.rest
    return windowOf(row.parts.rest, offsetOf(row), row.room)
  }
  /** A phone's row as drawn: its lead, then the window of the rest the marquee or a hand puts in view. None when wide. */
  const lineAt = (index: number): Option.Option<ReadonlyArray<UnitSegment>> =>
    Option.map(
      Option.filter(Option.fromUndefinedOr(moves()[index]), () => phone()),
      (row): ReadonlyArray<UnitSegment> => [...row.parts.lead, ...shownRest(row)],
    )
  /** Moves the shown row `index` by `by` cells by hand, when it moves at all: whether it did. */
  const nudge = (index: number, by: number): boolean =>
    Option.match(Option.filter(Option.fromUndefinedOr(moves()[index]), (row) => row.overflow > 0 && by !== 0), {
      onNone: () => false,
      onSome: (row) => {
        setHeld((was) => new Map([...was, [row.id, nudged(offsetOf(row), by, row.overflow)]]))
        return true
      },
    })
  // shift+←/→ on the caret's row, while the subagents' rows are the ones on screen (another tab's list takes its own).
  createEffect(
    on(
      props.caret.sideways,
      (step) => {
        if (!props.caret.seen()) return
        Option.map(props.caret.row(), (row) => nudge(row - shown().offset, step.by))
      },
      { defer: true },
    ),
  )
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
            line={lineAt(index)}
            sideways={(by) => nudge(index, by)}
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
  /** On a phone, the row as the strip draws it (its lead and the window of the rest); none when wide. */
  line: Option.Option<ReadonlyArray<UnitSegment>>
  /** A sideways wheel step over the row, by its cells: whether the row moved. */
  sideways: (by: number) => boolean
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
  const segments = keptMemo(() => Option.getOrElse(props.line, () => unitLine(props.unit, props.width, props.columns, props.mark)), sameLine)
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
    if (props.unit.landed) return theme().text.feedback.success.base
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
    if (props.unit.active || props.unit.landed) return liveColor(kind)
    if (kind === "name" || kind === "mark") return theme().text.muted
    return theme().text.faint
  }
  return (
    <box
      height={1}
      flexShrink={0}
      {...handlers()}
      onMouseScroll={(event: MouseEvent) => {
        // A sideways step over a row that moves is the row's; any other goes on to the strip, which scrolls the rows.
        if (props.sideways(sidewaysOf(Option.getOrElse(Option.fromUndefinedOr(event.scroll?.direction), () => ""), event.modifiers.shift))) event.stopPropagation()
      }}
    >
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
