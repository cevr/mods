// The dock's tabs other than Subagents, drawn under its tab line while the
// dock holds the keys (tui/chrome.tsx `Dock`): each tab a body that lists its
// rows in a window of the dock's row limit (rows.ts CAP) that follows the
// caret, says where the caret is once they do not all show (`5 of 10`), and
// hands the dock the keys its caret's row takes, which the dock binds and its
// hints name. The caret is a highlight, never a column of its own, and the
// hints share a line the dock already draws (`FootLine`, or the tab line's
// right end): the dock's text keeps its place whether it holds the keys or not. The Shells tab is here; Queue (queue.tsx), Jobs (jobs.tsx),
// Wakes and Monitors (composer.tsx) are beside it. The caret is the dock's
// (../dock.ts); a body only draws it.
import { spinner } from "@dotfiles/opencode-subagents/line"
import type { RGBA } from "@opentui/core"
import { Array as Arr, Match, Option } from "effect"
import { createEffect, createMemo, createSignal, For, on, Show, type Accessor, type JSX } from "solid-js"
import { follow, position } from "../dock.ts"
import { shellLine, widths, type HintCell } from "../panel.ts"
import { CAP } from "../rows.ts"
import { sessionShells } from "../shells.ts"
import type { Host } from "./host.ts"
import { PanelLine, useSeconds } from "./panel.tsx"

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
}

/**
 * The hints' place on a line under a tab's rows: the cells to draw there (none
 * while the prompt has the keys), and `mount`, called by the line as it shows,
 * so the dock draws them there and not at the tab line's end.
 */
export type DockFoot = { readonly hints: Accessor<ReadonlyArray<HintCell>>; readonly mount: () => void }

/** The ground of the caret's tab or row: the host's highlighted list row. */
export const highlight = (host: Host): RGBA => host.theme().background.action.primary.focused

/** The ground of a row or a tab: highlighted under the caret, else none. */
export const groundOf = (host: Host, on: boolean): RGBA | "transparent" =>
  Match.value(on).pipe(
    Match.when(true, () => highlight(host)),
    Match.orElse(() => "transparent" as const),
  )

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

/** A body's rows: each in the window, the caret's highlighted. */
export function CaretRows(props: {
  readonly host: Host
  readonly caret: Accessor<Option.Option<number>>
  readonly total: number
  readonly empty: string
  readonly foot: DockFoot
  readonly row: (index: number) => JSX.Element
}) {
  const first = useWindow(props.caret, () => props.total)
  const indexes = createMemo(() => Array.from({ length: Math.max(0, Math.min(CAP, props.total - first())) }, (_, at) => first() + at))
  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={props.total > 0} fallback={<text fg={props.host.theme().text.muted}>{props.empty}</text>}>
        <For each={indexes()}>
          {(index) => (
            <box flexDirection="row" height={1} paddingRight={1} backgroundColor={groundOf(props.host, Option.contains(props.caret(), index))}>
              {props.row(index)}
            </box>
          )}
        </For>
        <Where host={props.host} caret={props.caret()} total={props.total} hidden={props.total - indexes().length} foot={props.foot} />
      </Show>
    </box>
  )
}

/** The Shells tab's rows: the session's commands, running first, newest first within each. */
export const shellsOf = (host: Host, sessionID: string) => sessionShells(host.shellList(sessionID), sessionID)

/** How often a Shells row reads its command's output again, while it runs. */
const OUTPUT_MS = 2000

/** The Shells tab: the session's commands, running first, each its state, title, last output line and time. Enter shows its output, ctrl+d kills it. */
export function ShellTab(props: BodyProps) {
  const shells = createMemo(() => shellsOf(props.host, props.sessionID))
  const now = useSeconds(() => shells().some((shell) => shell.status === "running"))
  // Each running command's last output line, read again every OUTPUT_MS of the clock.
  const [outputs, setOutputs] = createSignal<ReadonlyMap<string, string>>(new Map())
  createEffect(
    on(
      () => Math.floor(now() / OUTPUT_MS),
      () =>
        shells().forEach((shell) => {
          void props.host.shellTail(shell.id).then((output) => setOutputs((was) => new Map([...was, [shell.id, output]])))
        }),
    ),
  )
  const output = (id: string) => Option.getOrElse(Option.fromUndefinedOr(outputs().get(id)), () => "")
  const lines = createMemo(() => shells().map((shell) => shellLine(shell, now(), output(shell.id), spinner(now()))))
  const cols = createMemo(() => widths(lines()))
  createEffect(() =>
    props.actions(
      Option.match(caretEntry(props.caret(), shells()), {
        onNone: () => [],
        onSome: (shell) => [
          { label: "output", shortcut: "enter", bind: "return", run: () => props.host.showShell(props.sessionID, shell.id) },
          ...Arr.filter([{ label: "kill", shortcut: "ctrl+d", bind: "ctrl+d", run: () => props.host.killShell(shell.id) }], () => shell.status === "running"),
        ],
      }),
    ),
  )
  return (
    <CaretRows
      host={props.host}
      foot={props.foot}
      caret={props.caret}
      total={shells().length}
      empty="No shell commands"
      row={(index) => <Show when={lines()[index]}>{(line) => <PanelLine host={props.host} line={line()} widths={cols()} />}</Show>}
    />
  )
}
