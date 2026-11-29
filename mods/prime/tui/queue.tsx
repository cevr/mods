// The dock's Queue tab (tui/chrome.tsx `Dock`, once a queue plugin answers):
// the root session's queue as a plan, the queue mod's `plan`
// (../../queue/plan.ts), one line each: every item a block with its outcomes,
// what waits on it nested under it, in a window of the dock's row limit. The
// caret moves between items; Enter answers the caret's item: it opens the
// host's question form with the item's whole block, the choices the agent
// gave it (or the queue mod's own: done, still needed) and a line to type
// one's own, and the submit goes to the agent as one message
// (../../queue/answer.ts). ctrl+o opens a linked subagent's session.
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { formOf } from "@dotfiles/opencode-queue/answer"
import type { Mark } from "@dotfiles/opencode-queue/board"
import { plan, planText, segments, type ItemLine, type Tone } from "@dotfiles/opencode-queue/plan"
import type { RGBA } from "@opentui/core"
import { Array as Arr, Option } from "effect"
import { createEffect, createMemo, Index, Show } from "solid-js"
import { CAP } from "../rows.ts"
import { caretEntry, useWindow, Where, type BodyProps } from "./dock.tsx"
import { markAt, Words } from "./words.tsx"
import type { QueueReading } from "./host.ts"

/** The tab's id among the dock's. */
export const QUEUE_TAB = "queue"

/** What an empty queue says. */
export const EMPTY = "Nothing queued."

/** The queue as the tab lays it out: one line each. */
export const planOf = (reading: Option.Option<QueueReading>) =>
  Option.match(reading, { onNone: () => [], onSome: (shown) => plan(shown.items, shown.live, TuiClock.now()) })

/** The index of each item's own line: the lines the caret moves between. */
export const itemLines = (lines: ReturnType<typeof planOf>): ReadonlyArray<number> =>
  Arr.filter(Arr.map(lines, (line, index) => [line.kind, index] as const), ([kind]) => kind === "item").map(([, index]) => index)

export function QueueTab(props: BodyProps) {
  const theme = () => props.host.theme()
  const reading = props.host.queue(() => Option.some(props.sessionID))
  const lines = createMemo(() => planOf(reading()))
  const items = createMemo(() => itemLines(lines()))
  /** The caret's item's own line. */
  const caretLine = () => caretEntry(props.caret(), items())
  const at = () => Option.getOrElse(caretLine(), () => -1)

  const highlighted = () => Option.filter(Arr.get(lines(), at()), (line): line is ItemLine => line.kind === "item")

  // The highlighted item's answer form, with its block whole; the dock gives the keys back for it.
  const answer = () =>
    Option.map(
      Option.flatMap(reading(), (shown) =>
        Option.map(
          Option.flatMap(highlighted(), (line) => Arr.findFirst(shown.items, (each) => each.id === line.key)),
          (item) => formOf(shown.root, item, detailOf(item.id)),
        ),
      ),
      (form) =>
        props.host.answerQueue(props.sessionID, form).then((opened) => {
          if (opened === "failed") return props.host.notify("The answer form did not open", "error")
          props.leave()
        }),
    )
  /** An item's block whole, as the tab draws it. */
  const detailOf = (id: string) =>
    lines()
      .filter((each) => each.key === id)
      .map((each) => planText({ ...each, depth: 0 }).trim())
      .join("\n")

  // A linked item opens its subagent's session; another hands the key on.
  const session = () =>
    Option.match(
      Option.flatMap(highlighted(), (line) => line.session),
      {
        onNone: () => false as const,
        onSome: (id) => props.host.open(id),
      },
    )

  createEffect(() =>
    props.actions(
      Option.match(highlighted(), {
        onNone: () => [],
        onSome: (line) => [
          { label: "answer", shortcut: "enter", bind: "return", run: () => void answer() },
          ...Arr.filter([{ label: "session", shortcut: "ctrl+o", bind: "ctrl+o", run: session }], () => Option.isSome(line.session)),
        ],
      }),
    ),
  )

  // The window of CAP lines that holds the caret's item line.
  const first = useWindow(caretLine, () => lines().length)
  const shown = createMemo(() => lines().slice(first(), first() + CAP))

  const color = (tone: Tone): RGBA => {
    const text = theme().text
    const marks: Readonly<Record<Mark, RGBA>> = {
      "needs-you": text.feedback.warning.base,
      blocked: text.feedback.warning.base,
      failed: text.feedback.error.base,
      running: text.feedback.info.base,
      next: text.base,
      scheduled: text.base,
      waiting: text.muted,
      done: text.muted,
    }
    if (tone === "text") return text.base
    if (tone === "arrow") return text.feedback.warning.base
    if (tone === "label" || tone === "muted") return text.muted
    if (tone === "guide" || tone === "faint") return text.faint
    return marks[tone]
  }

  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={lines().length > 0} fallback={<text fg={theme().text.muted}>{EMPTY}</text>}>
        <Index each={shown()}>
          {(line, index) => (
            <box flexDirection="row" height={1}>
              <text wrapMode="none" truncate>
                <Index each={segments(line())}>
                  {(segment, cell) => (
                    // The caret marks the item's own words, its first text: not its guide, its glyph or its time.
                    <Words text={segment().text} fg={color(segment().tone)} on={cell === markAt(segments(line()), first() + index === at(), (each) => each.tone === "text")} />
                  )}
                </Index>
              </text>
            </box>
          )}
        </Index>
        <Where host={props.host} caret={props.caret()} total={items().length} hidden={lines().length - shown().length} foot={props.foot} />
      </Show>
    </box>
  )
}
