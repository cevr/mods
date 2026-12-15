// One row of the dock's Shells, Queue, Jobs, Wakes and Monitors tabs
// (tui/dock.tsx and beside it) in the Prime look, laid out in its tab's
// columns, and the clock their times turn on. The words and the columns are
// ../panel.ts. On a phone-width terminal (`useNarrowRows`, ../panel.ts
// `narrowParts`) a row drops nothing: its mark and its name stay put and the
// rest of it moves through the room left as a marquee (../marquee.ts).
import { keptMemo } from "@dotfiles/opencode-subagents/solid/kept"
import type { BoxRenderable, MouseEvent, RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { Option } from "effect"
import { createEffect, createMemo, createSignal, Index, on, onCleanup, type Accessor } from "solid-js"
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { wholeSecond } from "../clock.ts"
import { marqueeAt, MARQUEE_STEP_MS, nudged, sidewaysOf } from "../marquee.ts"
import { layout, narrowAt, narrowParts, sameCells, type Cell, type Kind, type Line, type NarrowParts, type Widths } from "../panel.ts"
import { narrow } from "../rows.ts"
import { useNow } from "./clock.ts"
import type { Host } from "./host.ts"
import { markAt, Words } from "./words.tsx"
import { roleColor, toneColor } from "./tone.ts"

/** A width read from the box that draws it, the terminal's less the dock's caret column until the first layout. */
export function useWidth(report?: (width: number) => void) {
  const terminal = useTerminalDimensions()
  const [measured, setMeasured] = createSignal(0)
  return {
    width: () => measured() || Math.max(0, terminal().width - 4),
    measure: function (this: BoxRenderable) {
      const value = this.width
      queueMicrotask(() => {
        setMeasured(value)
        report?.(value)
      })
    },
  }
}

/**
 * One laid-out row in its tab's columns, at the width of the box that holds
 * it, in Prime's colours: the diamond and the state's word in the state's, the
 * role in its role's, the name in the text colour, what it last did muted,
 * the model faint, a stale age in the warning colour. On a phone the list
 * hands it the row as drawn (`narrow`), and a sideways step of the wheel over
 * it moves it by hand (`sideways`), as a subagent's row does.
 */
/** The cells a row's own words are in: not its glyph or the padding after it (what the caret marks, `markAt`). */
const TEXT_KINDS: ReadonlyArray<Kind> = ["role", "name", "state", "time", "status", "stale", "model"]

/** A dock row; `on` while the caret is on it, which underlines its first words. */
export function PanelLine(props: {
  readonly host: Host
  readonly line: Line
  readonly widths: Widths
  readonly on: boolean
  /** A phone's row as the list draws it (`useNarrowRows`): its lead and the window of its rest; none on a wide terminal. */
  readonly narrow?: Accessor<Option.Option<ReadonlyArray<Cell>>>
  /** Where the row's width goes: the list fits every row to one width. */
  readonly measured?: (width: number) => void
  /** A sideways wheel step over the row (marquee.ts `sidewaysOf`): whether the row takes it. */
  readonly sideways?: (by: number) => boolean
}) {
  const theme = () => props.host.theme()
  const { width, measure } = useWidth(props.measured)
  // A reading that draws the same words keeps the cells, so it requests no frame.
  const cells = keptMemo(
    () => Option.getOrElse(props.narrow?.() ?? Option.none<ReadonlyArray<Cell>>(), () => layout(props.line, props.widths, width())),
    sameCells,
  )
  const mark = createMemo(() => markAt(cells(), props.on, (cell) => TEXT_KINDS.includes(cell.kind)))
  const color = (kind: Kind): RGBA => {
    if (kind === "lead" || kind === "state") return toneColor(theme(), props.line.tone)
    if (kind === "role") return roleColor(theme(), props.line.roleTone)
    if (kind === "name" || kind === "time") return theme().text.base
    if (kind === "status") return theme().text.muted
    if (kind === "stale") return theme().text.feedback.warning.base
    return theme().text.faint
  }
  return (
    <box
      flexGrow={1}
      minWidth={0}
      height={1}
      onSizeChange={measure}
      onMouseScroll={(event: MouseEvent) => {
        // A sideways step over a row that moves is the row's; any other goes on as it did.
        if (props.sideways?.(sidewaysOf(Option.getOrElse(Option.fromUndefinedOr(event.scroll?.direction), () => ""), event.modifiers.shift)) === true) event.stopPropagation()
      }}
    >
      <text wrapMode="none" truncate>
        <Index each={cells()}>
          {(cell, index) => {
            // A cell whose words change keeps its colour, and sets no style again.
            const kind = createMemo(() => cell().kind)
            return <Words text={cell().text} fg={color(kind())} on={index === mark()} />
          }}
        </Index>
      </text>
    </box>
  )
}

/**
 * A tab's rows on a phone (rows.ts `narrow`), with the marquee on them (marquee.ts): the list shares one width and one
 * timer, set only while a row in view moves that no hand holds; a sideways wheel step over a row, or shift+←/→ on the
 * caret's row, moves it `SCROLL_STEP` cells by hand (marquee.ts `nudged`) and holds it there until it leaves view.
 * `keys` name the rows, so a hold stays on its row while the others tick.
 */
export function useNarrowRows(props: {
  readonly lines: Accessor<ReadonlyArray<Line>>
  readonly keys: Accessor<ReadonlyArray<string>>
  /** The rows in view, by place (tui/dock.tsx `CaretRows`): a hold goes with the row that leaves them. */
  readonly shown: Accessor<ReadonlyArray<number>>
  readonly caret: Accessor<Option.Option<number>>
  readonly sideways: Accessor<{ readonly by: number; readonly count: number }>
}) {
  const terminal = useTerminalDimensions()
  const [reported, setReported] = createSignal(0)
  const width = createMemo(() => reported() || Math.max(0, terminal().width - 4))
  const phone = createMemo(() => narrow(terminal()))
  // A phone's rows in their two parts, and how far each one's rest can move; none on a wide terminal.
  const parts = createMemo((): ReadonlyArray<NarrowParts> => {
    if (!phone()) return []
    return props.lines().map((line) => narrowParts(line, width()))
  })
  const keyAt = (at: number): string => props.keys()[at] ?? String(at)
  /** The rows in view, by name: the list keeps a hold on a row only while it is one of them. */
  const shownKeys = createMemo(() => props.shown().map(keyAt))
  // The rows the owner moved by hand, at the offset he left each: held there until the row leaves view.
  const [held, setHeld] = createSignal<ReadonlyMap<string, number>>(new Map())
  createEffect(
    on(
      () => shownKeys().join("\n"),
      (keys) => setHeld((was) => new Map([...was].filter(([key]) => keys.split("\n").includes(key)))),
      { defer: true },
    ),
  )
  // The marquee's steps: one timer for the list of rows, set only while a row in view moves that no hand holds.
  const [tick, setTick] = createSignal(0)
  const marquee = createMemo(() => parts().some((row, at) => row.overflow > 0 && !held().has(keyAt(at))))
  createEffect(() => {
    if (!marquee()) return
    onCleanup(TuiClock.every(MARQUEE_STEP_MS, () => setTick((at) => at + 1)))
  })
  /** The offset row `at` shows: the one the owner left it at, else the marquee's at this step. */
  const offsetOf = (at: number): number =>
    Option.getOrElse(Option.fromUndefinedOr(held().get(keyAt(at))), () => Option.match(Option.fromUndefinedOr(parts()[at]), { onNone: () => 0, onSome: (row) => marqueeAt(tick(), row.overflow) }))
  /** A phone's row as drawn: its lead, then the window of its rest the marquee or a hand puts in view. None on a wide terminal. */
  const row = (at: number): Option.Option<ReadonlyArray<Cell>> => Option.map(Option.fromUndefinedOr(parts()[at]), (row) => narrowAt(row, offsetOf(at)))
  /** Moves the shown row `at` by `by` cells by hand, when it moves at all: whether it did. */
  const nudge = (at: number, by: number): boolean =>
    Option.match(Option.filter(Option.fromUndefinedOr(parts()[at]), (row) => row.overflow > 0 && by !== 0), {
      onNone: () => false,
      onSome: (row) => {
        setHeld((was) => new Map([...was, [keyAt(at), nudged(offsetOf(at), by, row.overflow)]]))
        return true
      },
    })
  // shift+←/→ on the caret's row.
  createEffect(
    on(props.sideways, (step) => Option.map(props.caret(), (at) => nudge(at, step.by)), { defer: true }),
  )
  return { width: setReported, row, nudge }
}

/**
 * The clock in whole seconds, ticking while `active` holds: the times a row
 * shows and its spinner turn once a second. `active` is read through a signal
 * set after the caller's memos exist, as live.tsx does.
 */
export function useSeconds(active: Accessor<boolean>): Accessor<number> {
  const [running, setRunning] = createSignal(false)
  const ticks = useNow(running)
  createEffect(() => setRunning(active()))
  return createMemo(() => wholeSecond(ticks()))
}
