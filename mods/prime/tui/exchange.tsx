// A subagent's question and its answer as rows of the transcript (exchange.ts): one line each, its words whole, that a
// click opens into what was asked and closes again; at All each is open. A call draws the rows it made (tools.tsx), a
// question or answer letter the rows it carries (notice.tsx).
import { Option } from "effect"
import { createMemo, createSignal, For, type Accessor } from "solid-js"
import type { Detail } from "../detail.ts"
import { exchangeLines, exchangeRowsOf, type ExchangeRow, type Same } from "../exchange.ts"
import type { Host } from "./host.ts"
import { toneColor } from "./tone.ts"
import { GUTTER } from "./transcript.tsx"

/** The rows message `messageID` draws: those of its call `partID`, or a notice's (none). */
export function ExchangeRows(props: {
  host: Host
  sessionID: string
  messageID: string
  partID: Option.Option<string>
  detail: Accessor<Detail>
  same: Same
}) {
  const rows = createMemo(() => exchangeRowsOf(props.host.messages(props.sessionID), props.same, props.messageID, props.partID))
  return <For each={rows()}>{(row) => <ExchangeLine host={props.host} row={row} detail={props.detail()} />}</For>
}

/** One question or answer row; a click opens its body under it and a second closes it. */
function ExchangeLine(props: { host: Host; row: ExchangeRow; detail: Detail }) {
  const [clicked, setClicked] = createSignal(false)
  const lines = createMemo(() => exchangeLines(props.row, props.detail, clicked()))
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      paddingLeft={GUTTER}
      onMouseUp={() => {
        if (!props.host.selecting()) setClicked((open) => !open)
      }}
    >
      <For each={lines()}>
        {(line) => (
          <text wrapMode="word">
            <For each={line}>{(run) => <span style={{ fg: toneColor(props.host.theme(), run.tone) }}>{run.text}</span>}</For>
          </text>
        )}
      </For>
    </box>
  )
}
