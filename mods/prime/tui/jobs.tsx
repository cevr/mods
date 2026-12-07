// The dock's Jobs tab (tui/chrome.tsx `Dock`): the session's jobs and shells
// as one list (../jobs.ts `jobRows`), running first and then those that ended
// lately, one row each in the dock's columns (tui/panel.tsx): which it is, its
// words, its state, how long it ran and when it started, the time live; under
// them the caret's row's output tail. On the caret's row Enter shows a job
// whole, or a shell's output; ctrl+d kills a running one.
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { spinner } from "@dotfiles/opencode-subagents/line"
import { Array as Arr, Option } from "effect"
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js"
import { jobDetail, jobRows, jobsOf, logLines, NO_JOBS, type JobRow } from "../jobs.ts"
import { jobRowLine, widths } from "../panel.ts"
import { sessionShells } from "../shells.ts"
import { caretEntry, CaretRows, type BodyProps, type DockAction } from "./dock.tsx"
import type { Host } from "./host.ts"
import { PanelLine, useNarrowRows, useSeconds } from "./panel.tsx"

/** The session's shells as the Jobs tab lists them: the host's registry, running first, newest first within each. */
export const shellsOf = (host: Host, sessionID: string) => sessionShells(host.shellList(sessionID), sessionID)

/** How often a running shell's row reads its output again. */
const OUTPUT_MS = 2000

/** A row's name for its hold on a phone: which it is, and its id (panel.tsx `useNarrowRows`). */
const keyOf = (row: JobRow): string => {
  if (row.kind === "job") return `job ${row.job.id}`
  return `shell ${row.shell.id}`
}

export function JobTab(props: BodyProps) {
  const reading = props.host.jobs(() => Option.some(props.sessionID))
  const rows = createMemo(() => jobRows(jobsOf(reading()), shellsOf(props.host, props.sessionID)))
  const theme = () => props.host.theme()
  const current = createMemo(() => caretEntry(props.caret(), rows()))
  const readNow = () => Option.match(reading(), { onNone: TuiClock.now, onSome: (read) => read.now })

  const kill = (row: JobRow): DockAction => ({
    label: "kill",
    shortcut: "ctrl+d",
    bind: "ctrl+d",
    run: () => {
      if (row.kind === "shell") return props.host.killShell(row.id)
      void props.host.killJob(props.sessionID, row.id).then(Option.map((refused) => props.host.notify(`Not killed: ${refused}`, "error")))
    },
  })
  const open = (row: JobRow): DockAction => {
    if (row.kind === "shell") return { label: "output", shortcut: "enter", bind: "return", run: () => props.host.showShell(props.sessionID, row.id) }
    return {
      label: "detail",
      shortcut: "enter",
      bind: "return",
      run: () => {
        const shown = jobDetail(row.job, readNow())
        props.host.showDetail(shown.title, shown.message)
      },
    }
  }
  createEffect(() =>
    props.actions(
      Option.match(current(), {
        onNone: () => [],
        onSome: (row) => [open(row), ...Arr.filter([kill(row)], () => row.running)],
      }),
    ),
  )

  // The times turn once a second while a row runs, in columns the tab's rows share.
  const now = useSeconds(() => rows().some((row) => row.running))
  // Each running shell's output tail, read again every OUTPUT_MS of the clock; a job's comes with its reading.
  const [outputs, setOutputs] = createSignal<ReadonlyMap<string, string>>(new Map())
  createEffect(
    on(
      () => Math.floor(now() / OUTPUT_MS),
      () =>
        rows().forEach((row) => {
          if (row.kind === "shell") void props.host.shellTail(row.id).then((output) => setOutputs((was) => new Map([...was, [row.id, output]])))
        }),
    ),
  )
  const output = (row: JobRow) => {
    if (row.kind === "job") return row.job.logTail
    return Option.getOrElse(Option.fromUndefinedOr(outputs().get(row.id)), () => "")
  }
  const lines = createMemo(() => rows().map((row) => jobRowLine(row, now(), output(row), spinner(now()))))
  const cols = createMemo(() => widths(lines()))
  // On a phone each row is drawn in its two parts, its mark and name put and the rest moving (panel.tsx `useNarrowRows`).
  const keys = createMemo(() => rows().map(keyOf))
  const [inView, setInView] = createSignal<ReadonlyArray<number>>([])
  const phone = useNarrowRows({ lines, keys, shown: inView, caret: props.caret, sideways: props.sideways })
  const tail = createMemo(() => logLines(Option.match(current(), { onNone: () => "", onSome: output })))
  const quiet = createMemo(() => Option.match(current(), { onNone: () => "", onSome: (row) => `${row.id} · no output yet` }))

  return (
    <box flexDirection="column" flexShrink={0}>
      <CaretRows
        host={props.host}
        foot={props.foot}
        caret={props.caret}
        total={rows().length}
        window={setInView}
        empty={NO_JOBS}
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
      {/* The caret's row's output tail, while the caret is on a row. */}
      <Show when={Option.isSome(current())}>
        <box flexDirection="column" paddingLeft={2}>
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
