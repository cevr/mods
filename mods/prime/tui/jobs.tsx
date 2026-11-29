// The dock's Jobs tab (tui/chrome.tsx `Dock`): the session's jobs, running
// first and then those that ended lately, one row each in the panel's columns
// (tui/panel.tsx), the time live, and under them the caret's job's log tail.
// On the caret's row Enter shows the whole job, ctrl+d kills a running one,
// as the Shells tab kills a shell. The words are ../jobs.ts.
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { spinner } from "@dotfiles/opencode-subagents/line"
import { Option } from "effect"
import { createEffect, createMemo, For, Show } from "solid-js"
import { NO_CARET } from "../dock.ts"
import { jobDetail, jobsOf, logLines, NO_JOBS, runs } from "../jobs.ts"
import { jobLine, widths } from "../panel.ts"
import { CaretRows, type BodyProps } from "./dock.tsx"
import { PanelLine, useSeconds } from "./panel.tsx"

export function JobTab(props: BodyProps) {
  const reading = props.host.jobs(() => Option.some(props.sessionID))
  const entries = createMemo(() => jobsOf(reading()))
  const theme = () => props.host.theme()
  const current = createMemo(() => Option.flatMap(Option.fromUndefinedOr(props.caret()), (at) => Option.fromNullishOr(entries()[at])))

  createEffect(() =>
    props.actions(
      Option.match(current(), {
        onNone: () => [],
        onSome: (job) => [
          {
            label: "detail",
            shortcut: "enter",
            bind: "return",
            run: () => {
              const shown = jobDetail(job, Option.match(reading(), { onNone: TuiClock.now, onSome: (read) => read.now }))
              props.host.showDetail(shown.title, shown.message)
            },
          },
          ...(runs(job)
            ? [
                {
                  label: "kill",
                  shortcut: "ctrl+d",
                  bind: "ctrl+d",
                  run: () =>
                    void props.host.killJob(props.sessionID, job.id).then(Option.map((refused) => props.host.notify(`Not killed: ${refused}`, "error"))),
                },
              ]
            : []),
        ],
      }),
    ),
  )

  // The times turn once a second while a job runs, in columns the tab's rows share.
  const now = useSeconds(() => entries().some(runs))
  const lines = createMemo(() => entries().map((job) => jobLine(job, now(), spinner(now()))))
  const cols = createMemo(() => widths(lines()))
  const tail = createMemo(() => logLines(Option.match(current(), { onNone: () => "", onSome: (job) => job.logTail })))
  const quiet = createMemo(() => Option.match(current(), { onNone: () => "", onSome: (job) => `${job.id} · no output yet` }))

  return (
    <box flexDirection="column" flexShrink={0}>
      <CaretRows
        host={props.host}
        caret={props.caret}
        total={entries().length}
        empty={NO_JOBS}
        row={(index) => <Show when={lines()[index]}>{(line) => <PanelLine host={props.host} line={line()} widths={cols()} />}</Show>}
      />
      {/* The caret's job's log tail, while the caret is on a job. */}
      <Show when={Option.isSome(current())}>
        <box flexDirection="column" paddingLeft={NO_CARET.length + 2}>
          <Show when={tail().length > 0} fallback={<text fg={theme().text.faint}>{quiet()}</text>}>
            <For each={tail()}>
              {(line) => (
                <text wrapMode="none" truncate fg={theme().text.faint}>
                  {line}
                </text>
              )}
            </For>
          </Show>
        </box>
      </Show>
    </box>
  )
}
