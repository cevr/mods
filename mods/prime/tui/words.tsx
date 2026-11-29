// The dock's caret as it draws: an underline under the words of the focused tab's
// label or of the focused row's first text cell (a subagent row's agent name),
// never a fill: the same characters in the same cells, on no ground of their
// own, whether the caret is on them or not (tui/dock.tsx, tui/panel.tsx,
// tui/live.tsx, tui/queue.tsx, tui/chrome.tsx).
import type { RGBA } from "@opentui/core"
import { createMemo, Show } from "solid-js"

/** A cell's words apart from the spaces around them: what the caret underlines, and what it leaves. */
export const wordsOf = (text: string) => {
  const word = text.trim()
  const lead = text.slice(0, text.length - text.trimStart().length)
  return { lead, word, trail: text.slice(lead.length + word.length) }
}

/**
 * The cell of a row the caret marks: the first whose words are the row's own (`isText`: not its glyph, its mark or
 * the padding between them), its agent's name on a subagent's row; none while the caret is elsewhere.
 */
export const markAt = <A extends { readonly text: string }>(cells: ReadonlyArray<A>, on: boolean, isText: (cell: A) => boolean): number =>
  Number(on) * (cells.findIndex((cell) => isText(cell) && cell.text.trim() !== "") + 1) - 1

/**
 * A cell's text in its colour, its words underlined while `on` (the caret's mark) and the spaces around them not:
 * the same characters in the same cells either way, on no ground of its own.
 */
export function Words(props: { readonly text: string; readonly fg: RGBA; readonly on: boolean }) {
  const parts = createMemo(() => wordsOf(props.text))
  return (
    <Show when={props.on} fallback={<span style={{ fg: props.fg }}>{props.text}</span>}>
      <span style={{ fg: props.fg }}>{parts().lead}</span>
      <span style={{ fg: props.fg, underline: true }}>{parts().word}</span>
      <span style={{ fg: props.fg }}>{parts().trail}</span>
    </Show>
  )
}
