// The /pool pane: the account pool as bars, about one screen. Thin: it reads
// the pool's status, resets, fleet and antigravity methods every 2 seconds
// and draws the lines pane.ts projects, cut to the panel's width. An answer
// that fails or does not decode keeps the last reading (the header says it is
// stale); a pool with no fleet, resets or antigravity method hides that line.
// cmd/status/tui.tsx registers it.
import type { Plugin } from "@opencode/plugin/tui"
import { Option, Schema } from "effect"
import { createMemo, createSignal, For, onCleanup } from "solid-js"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { type Line, PaneAntigravity, PaneFleet, PanePools, PaneResets, panelLines, type Reading, type Tone } from "../pane.ts"

const decodePools = Schema.decodeUnknownOption(PanePools)
const decodeFleet = Schema.decodeUnknownOption(PaneFleet)
const decodeResets = Schema.decodeUnknownOption(PaneResets)
const decodeAntigravity = Schema.decodeUnknownOption(PaneAntigravity)

/** What an answer decodes to; a call that failed decodes to nothing. */
const answer = <A,>(result: PromiseSettledResult<unknown>, decode: (input: unknown) => Option.Option<A>) =>
  result.status === "fulfilled" ? decode(result.value) : Option.none<A>()

/** The columns the pane's padding (1 each side) and its scrollbar take from the panel's width. */
const CHROME = 3

type PanelInput = { readonly focused: boolean; readonly width: number; readonly close: () => void }

export function Pane(props: { ctx: Plugin.Context; sessionID: string; panel: PanelInput }) {
  const ctx = props.ctx
  // The pane holds focus once open; Esc or q hands it back to the prompt.
  ctx.keymap.layer(() => ({
    enabled: () => props.panel.focused,
    commands: [{ title: "Close the account pool", group: "Pool", bind: "escape,q", run: () => props.panel.close() }],
  }))
  const [reading, setReading] = createSignal<Reading>({})
  // Set with each read; the header reads it only once a read has come.
  const [now, setNow] = createSignal(0)
  const abort = new AbortController()
  let pending = false
  let closed = false
  const refresh = async () => {
    if (pending) return
    pending = true
    const location = ctx.location
    const rpc = ctx.client.rpc(POOL_STATUS)
    const [pools, resets, fleet, antigravity] = await Promise.allSettled([
      rpc.status({}, { location, signal: abort.signal }),
      rpc.resets({}, { location, signal: abort.signal }),
      rpc.fleet({}, { location, signal: abort.signal }),
      rpc.antigravity({}, { location, signal: abort.signal }),
    ])
    if (closed) return
    const read = answer(pools, decodePools)
    const at = Date.now()
    setReading((last) => ({
      ...Option.match(read, { onNone: () => last, onSome: (value) => ({ ...last, pools: value, readAt: at }) }),
      stale: Option.isNone(read),
      resets: Option.getOrUndefined(answer(resets, decodeResets)),
      fleet: Option.getOrUndefined(answer(fleet, decodeFleet)),
      antigravity: Option.getOrUndefined(answer(antigravity, decodeAntigravity)),
    }))
    setNow(at)
    pending = false
  }
  void refresh()
  const timer = setInterval(() => void refresh(), 2000)
  onCleanup(() => {
    closed = true
    abort.abort()
    clearInterval(timer)
  })
  const lines = createMemo(() => panelLines(reading(), now(), Math.max(20, props.panel.width - CHROME)))
  const theme = () => ctx.theme
  const colour = (tone: Tone) => {
    const text = theme().text
    if (tone === "ok") return text.feedback.success.base
    if (tone === "warn") return text.feedback.warning.base
    if (tone === "danger") return text.feedback.error.base
    if (tone === "muted") return text.muted
    return text.base
  }
  const row = (line: Line) => (
    <text wrapMode="none" fg={theme().text.base}>
      <For each={line}>{(span) => (span.tone === "title" ? <b>{span.text}</b> : <span style={{ fg: colour(span.tone) }}>{span.text}</span>)}</For>
    </text>
  )
  return (
    <scrollbox flexGrow={1}>
      <box flexDirection="column" paddingLeft={1} paddingRight={1}>
        <For each={lines()}>{row}</For>
      </box>
    </scrollbox>
  )
}
