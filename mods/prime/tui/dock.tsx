// The dock's tabs other than Subagents, drawn under its tab line while the
// dock holds the keys (tui/chrome.tsx `Dock`): each tab a body that lists its
// rows in a window of the dock's row limit (rows.ts CAP) that follows the
// caret, says where the caret is once they do not all show (`5 of 10`), and
// hands the dock the keys its caret's row takes, which the dock binds and its
// hints name. The caret is an underline under its tab's label or its row's
// first words, never a fill and never a column of its own, and on a phone a row too wide for the pane
// moves as a marquee (panel.tsx `useNarrowRows`), so it reads whole. The
// hints share a line the dock already draws (`FootLine`, or the tab line's
// right end): the dock's text keeps its place whether it holds the keys or not. Jobs (jobs.tsx, a
// job's and a shell's rows), Wakes and Monitors (composer.tsx) are beside it. The caret is the dock's
// (../dock.ts); a body only draws it.
import { Array as Arr, Match, Option } from "effect"
import { createEffect, createMemo, createSignal, For, Show, type Accessor, type JSX } from "solid-js"
import { follow, position } from "../dock.ts"
import type { HintCell } from "../panel.ts"
import { CAP } from "../rows.ts"
import type { Host } from "./host.ts"

/** A key the caret's row takes: what the hint line says (`enter` `open`), and what it binds and runs. */
export type DockAction = { readonly label: string; readonly shortcut: string; readonly bind: string; readonly run: () => void | false }

/** What a tab's body is given. */
export type BodyProps = {
  readonly host: Host
  readonly sessionID: string
  /** The row the caret is on; none while it is on the tab line. */
  readonly caret: Accessor<Option.Option<number>>
  /** Where the body hands the keys its caret's row takes. */
  readonly actions: (actions: ReadonlyArray<DockAction>) => void
  /** Gives the keys back to the composer, as an action that opens something over the dock does. */
  readonly leave: () => void
  /** Where the body's line under its rows takes the dock's hints. */
  readonly foot: DockFoot
  /** The cells shift+←/→ last moved the caret's row by, on a phone (live.tsx `Caret`, marquee.ts). */
  readonly sideways: Accessor<{ readonly by: number; readonly count: number }>
}

/**
 * The hints' place on a line under a tab's rows: the cells to draw there (none
 * while the prompt has the keys), and `mount`, called by the line as it shows,
 * so the dock draws them there and not at the tab line's end.
 */
export type DockFoot = { readonly hints: Accessor<ReadonlyArray<HintCell>>; readonly mount: () => void }

/** The entry of `entries` the caret is on. */
export const caretEntry = <A,>(caret: Option.Option<number>, entries: ReadonlyArray<A>): Option.Option<A> => Option.flatMap(caret, (at) => Arr.get(entries, at))

/** The first of `total` rows a window of CAP shows, following the caret. */
export function useWindow(caret: Accessor<Option.Option<number>>, total: Accessor<number>): Accessor<number> {
  const [first, setFirst] = createSignal(0)
  createEffect(() =>
    setFirst((at) =>
      follow(
        at,
        Option.getOrElse(caret(), () => at),
        total(),
        CAP,
      ),
    ),
  )
  return first
}

/** The gap between a line's own words and the hints after them. */
const HINT_GAP = "   "

/** The hints in the hint line's words: keys in the muted colour, the rest faint; they give way first when the line is short. */
export function HintText(props: { readonly host: Host; readonly cells: ReadonlyArray<HintCell> }) {
  const color = (kind: string) =>
    Match.value(kind).pipe(
      Match.when("key", () => props.host.theme().text.muted),
      Match.orElse(() => props.host.theme().text.faint),
    )
  return (
    // Cut at the end, never in the middle: the first keys are the ones to read.
    <box flexDirection="row" flexShrink={1000} minWidth={0} overflow="hidden">
      <text wrapMode="none" flexShrink={0}>
        {HINT_GAP}
      </text>
      <text wrapMode="none" flexShrink={0}>
        <For each={props.cells}>{(cell) => <span style={{ fg: color(cell.kind) }}>{cell.text}</span>}</For>
      </text>
    </box>
  )
}

/** The line under a tab's rows (`+2 more`, `5 of 10`), and the dock's hints after it while it holds the keys. */
export function FootLine(props: { readonly host: Host; readonly text: string; readonly foot: DockFoot }) {
  props.foot.mount()
  return (
    <box flexDirection="row" height={1} flexShrink={0}>
      <text wrapMode="none" truncate flexShrink={1} minWidth={0} fg={props.host.theme().text.faint}>
        {props.text}
      </text>
      <Show when={props.foot.hints().length > 0}>
        <HintText host={props.host} cells={props.foot.hints()} />
      </Show>
    </box>
  )
}

/** Where the caret is among the rows once `hidden` lines do not show (`5 of 10`); with the caret on the tab line, how many more lines there are. */
export function Where(props: { readonly host: Host; readonly caret: Option.Option<number>; readonly total: number; readonly hidden: number; readonly foot: DockFoot }) {
  const text = () => {
    if (props.hidden <= 0) return ""
    return Option.match(props.caret, { onNone: () => `+${props.hidden} more`, onSome: (at) => position(at, props.total) })
  }
  return (
    <Show when={text()}>
      <FootLine host={props.host} text={text()} foot={props.foot} />
    </Show>
  )
}

/** A body's rows: each in the window, told whether the caret is on it (`row`'s `on`), which it marks. */
export function CaretRows(props: {
  readonly host: Host
  readonly caret: Accessor<Option.Option<number>>
  readonly total: number
  readonly empty: string
  readonly foot: DockFoot
  /** The rows in view, by place, as the window moves: a body holds a hand-scrolled row only while it shows. */
  readonly window?: (indexes: ReadonlyArray<number>) => void
  readonly row: (index: number, on: boolean) => JSX.Element
}) {
  const first = useWindow(props.caret, () => props.total)
  const indexes = createMemo(() => Array.from({ length: Math.max(0, Math.min(CAP, props.total - first())) }, (_, at) => first() + at))
  createEffect(() => props.window?.(indexes()))
  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={props.total > 0} fallback={<text fg={props.host.theme().text.muted}>{props.empty}</text>}>
        <For each={indexes()}>
          {(index) => (
            <box flexDirection="row" height={1} paddingRight={1}>
              {props.row(index, Option.contains(props.caret(), index))}
            </box>
          )}
        </For>
        <Where host={props.host} caret={props.caret()} total={props.total} hidden={props.total - indexes().length} foot={props.foot} />
      </Show>
    </box>
  )
}
