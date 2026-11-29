// The dock's Wakes and Monitors tabs (tui/chrome.tsx `Dock`): the session's
// pending alarms, or its monitors, one row each in the panel's columns
// (tui/panel.tsx), soonest first, the time live. On the caret's row Enter
// shows the entry whole, ctrl+d cancels it as `wake_cancel` does. The words
// are ../wakes.ts.
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { spinner } from "@dotfiles/opencode-subagents/line"
import { createEffect, createMemo, Show } from "solid-js"
import { wakeLine, widths } from "../panel.ts"
import { EMPTY, tabEntries, wakeDetail, type WakeTab as Tab } from "../wakes.ts"
import { CaretRows, type BodyProps } from "./dock.tsx"
import { PanelLine, useSeconds } from "./panel.tsx"

export function WakeTab(props: BodyProps & { readonly tab: Tab }) {
  const reading = props.host.wakes(() => props.sessionID)
  const entries = createMemo(() => tabEntries(reading(), props.tab))
  const current = () => {
    const at = props.caret()
    return at === undefined ? undefined : entries()[at]
  }

  createEffect(() => {
    const entry = current()
    if (entry === undefined) return props.actions([])
    const detail = () => {
      const shown = wakeDetail(entry, reading()?.now ?? TuiClock.now())
      props.host.showDetail(shown.title, shown.message)
    }
    const cancel = () =>
      void props.host.cancelWake(props.sessionID, entry.id).then((refused) => {
        if (refused !== undefined) props.host.notify(`Not cancelled: ${refused}`, "error")
      })
    props.actions([
      { label: "detail", shortcut: "enter", bind: "return", run: detail },
      { label: "cancel", shortcut: "ctrl+d", bind: "ctrl+d", run: cancel },
    ])
  })

  // Every row's time turns once a second while the tab lists any, in columns the tab's rows share.
  const now = useSeconds(() => entries().length > 0)
  const lines = createMemo(() => entries().map((entry) => wakeLine(entry, now(), spinner(now()))))
  const cols = createMemo(() => widths(lines()))

  return (
    <CaretRows
      host={props.host}
      caret={props.caret}
      total={entries().length}
      empty={EMPTY[props.tab]}
      row={(index) => <Show when={lines()[index]}>{(line) => <PanelLine host={props.host} line={line()} widths={cols()} />}</Show>}
    />
  )
}
