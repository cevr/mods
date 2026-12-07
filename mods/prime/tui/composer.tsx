// The dock's Automations tab (tui/chrome.tsx `Dock`): the session's pending
// automations — alarms and monitors alike — one row each in the dock's columns
// (tui/panel.tsx), soonest next time first, the time live. On the caret's row
// Enter shows the entry whole, ctrl+d cancels it as `wake_cancel` does. The
// words are ../wakes.ts.
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { spinner } from "@dotfiles/opencode-subagents/line"
import { Option } from "effect"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import { wakeLine, widths } from "../panel.ts"
import { automationEntries, EMPTY, wakeDetail, type WakeEntry } from "../wakes.ts"
import { caretEntry, CaretRows, type BodyProps, type DockAction } from "./dock.tsx"
import { PanelLine, useNarrowRows, useSeconds } from "./panel.tsx"

export function AutomationsTab(props: BodyProps) {
  const reading = props.host.wakes(() => props.sessionID)
  const entries = createMemo(() => automationEntries(Option.fromNullishOr(reading())))
  const readAt = () =>
    Option.match(Option.fromNullishOr(reading()), {
      onNone: TuiClock.now,
      onSome: (shown) => shown.now,
    })
  const actionsOf = (entry: WakeEntry): ReadonlyArray<DockAction> => [
    {
      label: "detail",
      shortcut: "enter",
      bind: "return",
      run: () => {
        const shown = wakeDetail(entry, readAt())
        props.host.showDetail(shown.title, shown.message)
      },
    },
    {
      label: "cancel",
      shortcut: "ctrl+d",
      bind: "ctrl+d",
      run: () =>
        void props.host
          .cancelWake(props.sessionID, entry.id)
          .then((refused) => Option.map(Option.fromNullishOr(refused), (why) => props.host.notify(`Not cancelled: ${why}`, "error"))),
    },
  ]
  createEffect(() => props.actions(Option.match(caretEntry(props.caret(), entries()), { onNone: () => [], onSome: actionsOf })))

  // Every row's time turns once a second while the tab lists any, in columns the tab's rows share.
  const now = useSeconds(() => entries().length > 0)
  const lines = createMemo(() => entries().map((entry) => wakeLine(entry, now(), spinner(now()))))
  const cols = createMemo(() => widths(lines()))
  // On a phone each row is drawn in its two parts, its mark and name put and the rest moving (panel.tsx `useNarrowRows`).
  const keys = createMemo(() => entries().map((entry) => entry.id))
  const [inView, setInView] = createSignal<ReadonlyArray<number>>([])
  const phone = useNarrowRows({ lines, keys, shown: inView, caret: props.caret, sideways: props.sideways })

  return (
    <CaretRows
      host={props.host}
      foot={props.foot}
      caret={props.caret}
      total={entries().length}
      window={setInView}
      empty={EMPTY}
      row={(index, on) => (
        <Show when={lines()[index]}>
          {(line) => (
            <PanelLine
              host={props.host}
              line={line()}
              widths={cols()}
              on={on}
              narrow={() => phone.row(index)}
              measured={phone.width}
              sideways={(by) => phone.nudge(index, by)}
            />
          )}
        </Show>
      )}
    />
  )
}
