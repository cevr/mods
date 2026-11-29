// One row of the dock's Shells, Queue, Jobs, Wakes and Monitors tabs
// (tui/dock.tsx and beside it) in the Prime look, laid out in its tab's
// columns, and the clock their times turn on. The words and the columns are
// ../panel.ts.
import { keptMemo } from "@dotfiles/opencode-subagents/solid/kept"
import type { BoxRenderable, RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, Index, type Accessor } from "solid-js"
import { wholeSecond } from "../clock.ts"
import { layout, sameCells, type Kind, type Line, type Widths } from "../panel.ts"
import { useNow } from "./clock.ts"
import type { Host } from "./host.ts"
import { markAt, Words } from "./words.tsx"
import { roleColor, toneColor } from "./tone.ts"

/** A width read from the box that draws it, the terminal's less the dock's caret column until the first layout. */
function useWidth() {
  const terminal = useTerminalDimensions()
  const [measured, setMeasured] = createSignal(0)
  return {
    width: () => measured() || Math.max(0, terminal().width - 4),
    measure: function (this: BoxRenderable) {
      const value = this.width
      queueMicrotask(() => setMeasured(value))
    },
  }
}

/**
 * One laid-out row in its tab's columns, at the width of the box that holds
 * it, in Prime's colours: the diamond and the state's word in the state's, the
 * role in its role's, the name in the text colour, what it last did muted,
 * the model faint, a stale age in the warning colour.
 */
/** The cells a row's own words are in: not its glyph or the padding after it (what the caret marks, `markAt`). */
const TEXT_KINDS: ReadonlyArray<Kind> = ["role", "name", "state", "time", "status", "stale", "model"]

/** A dock row; `on` while the caret is on it, which underlines its first words. */
export function PanelLine(props: { readonly host: Host; readonly line: Line; readonly widths: Widths; readonly on: boolean }) {
  const theme = () => props.host.theme()
  const { width, measure } = useWidth()
  // A reading that draws the same words keeps the cells, so it requests no frame.
  const cells = keptMemo(() => layout(props.line, props.widths, width()), sameCells)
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
    <box flexGrow={1} minWidth={0} height={1} onSizeChange={measure}>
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
