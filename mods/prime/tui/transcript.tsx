// Transcript rows in the Prime look: the user prompt behind fx's heavy `┃` rail (bold text, no band)
// and plain assistant text. A thought is a node of its step's group (tools.tsx).
import { RGBA, type BoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js"
import { replyHeader } from "../answer.ts"
import { NO_PIN, pinLine, pinnedAsk } from "../ask.ts"
import type { Pinned } from "../ask.ts"
import { foldLine, pinnedFold } from "../fold-pin.ts"
import { hostZone, turnTime } from "../turn-time.ts"
import { useNow } from "./clock.ts"
import { Boolean as Bool, Option } from "effect"
import { inboxOf, isWaiting } from "../pending.ts"
import { attachedLine, promptText } from "../prompt.ts"
import type { Host, Overlay, Palette } from "./host.ts"
import type { LinkHost } from "./links.tsx"
import { Prose } from "./prose.tsx"

export type PartProps = { host: Host; sessionID: string; messageID: string; partID: string }

/** Transcript rows sit one column in from the inset; bands reach the inset. */
export const GUTTER = 1

export function usePart(props: PartProps) {
  return createMemo(() => props.host.part(props.sessionID, props.messageID, props.partID))
}

/** OpenTUI border characters with only the vertical drawn: fx's heavy user-turn rail. */
export const USER_RAIL = {
  topLeft: "",
  bottomLeft: "",
  vertical: "┃",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
}

/**
 * The reader's prompt as fx's user card draws it (user_message_card.zig): a
 * heavy `┃` rail on every row, wrapped and blank rows too, a space, then the
 * text as typed, bold, on the terminal's own background, with no panel. The rail is the text colour, as fx's marker and the rail
 * composer are. What came with the prompt (files, skills, agents) is one
 * muted line under the text. A prompt the runner has not taken draws nothing
 * here, and its row takes no gap (cmd/prime/tui.tsx's layout rule); it enters
 * the transcript, at the place the host gives it, once taken.
 */
export function UserBand(props: { host: Host; sessionID: string; messageID: string }) {
  const message = createMemo(() => {
    const found = props.host.message(props.sessionID, props.messageID)
    return found?.type === "user" ? found : undefined
  })
  const text = createMemo(() => promptText(message()))
  const attached = createMemo(() => attachedLine(message()))
  // A prompt waiting behind a running turn shows in the queued rows above the composer (chrome.tsx Queued), not here; one sent to an idle session shows here at once.
  const waiting = createMemo(() => isWaiting(inboxOf(props.host, props.sessionID), props.messageID))
  return (
    <Show when={!waiting() && (text() || attached())}>
      <PromptBand host={props.host} text={text()} attached={attached()} />
    </Show>
  )
}

/**
 * The band a prompt of the reader's draws in (UserBand): the rail, the text bold and wrapped, what came with it one
 * muted line under it. The owner's answer to a background question draws its answer in it too (tui/answer.tsx).
 */
export function PromptBand(props: { host: Host; text: string; attached?: string }) {
  const theme = () => props.host.theme()
  return (
    <box
      width="100%"
      flexDirection="column"
      flexShrink={0}
      border={["left"]}
      borderColor={theme().text.base}
      customBorderChars={USER_RAIL}
      paddingLeft={1}
      paddingRight={2}
    >
      <Show when={props.text}>
        <text fg={theme().text.base} wrapMode="word">
          <span style={{ bold: true }}>{props.text}</span>
        </text>
      </Show>
      <Show when={props.attached}>
        <text fg={theme().text.muted} wrapMode="word">
          {props.attached}
        </text>
      </Show>
    </box>
  )
}

/** The reply's text as the host's Markdown, its emphasis drawn unless the option `emphasis` is off, its Leaf links with `links` (tui/prose.tsx). */
export function AssistantText(props: PartProps & { emphasis: boolean; links: Option.Option<(sessionID: string, messageID: string) => LinkHost> }) {
  const part = usePart(props)
  const content = createMemo(() => {
    const item = part()
    return item?.type === "text" ? item.text.trim() : ""
  })
  const streaming = createMemo(() => {
    const message = props.host.message(props.sessionID, props.messageID)
    return message?.type === "assistant" && message.time.completed === undefined
  })
  return (
    <Show when={content()}>
      <box paddingLeft={GUTTER} flexShrink={0}>
        <Prose
          host={props.host}
          content={content()}
          streaming={streaming()}
          emphasis={props.emphasis}
          links={Option.map(props.links, (forMessage) => forMessage(props.sessionID, props.messageID))}
        />
      </box>
    </Show>
  )
}

/**
 * A box's width as it was laid out, for a line cut to fit it: unmeasured, Infinity, so the text keeps its length and
 * the host's truncate cuts it. Read after layout, a microtask later, so the write does not re-enter it.
 */
export function useMeasuredWidth() {
  const [width, setWidth] = createSignal(Infinity)
  return {
    width,
    onSizeChange: function (this: BoxRenderable) {
      const value = this.width
      queueMicrotask(() => setWidth(value))
    },
  }
}

/**
 * The pin's fill: the terminal's own background, opaque. A cell drawn on a
 * transparent background keeps the character under it, and the Prime theme's
 * background is transparent (the terminal's), so the pin fills with the
 * terminal's default colour instead, which looks the same; a theme with an
 * opaque background fills with that.
 */
function cover(theme: Palette) {
  const base = theme.background.base
  return base.a >= 1 ? base : RGBA.defaultBackground()
}

/**
 * While the reader is scrolled up, the prompt the top of the view answers,
 * pinned over the transcript's top row as the prompt draws (the `┃` rail, bold
 * text) on one line; a click scrolls that prompt to the top. It covers the
 * row under it rather than reserving one, so the transcript keeps its height
 * as the reader crosses the bottom; every row still reaches view, since the
 * top row the pin covers moves on with a one-row scroll and the transcript's
 * own first row is the splash's blank margin. A prompt older than the loaded
 * window comes from the session's prompts read apart from it (opencode/asks.ts);
 * a click on one reads the window back to it (the fork's reveal). The owner's
 * answer to a background question pins as it draws: its reply header, the
 * question cut to one line, over the answer's line (two lines). At the prompt's
 * right, when it was written, as a turn's end reads (turn-time.ts; `zone` is the
 * owner's); a pane too narrow for both keeps the prompt.
 */
export function PinnedAsk(props: { host: Host; input: Overlay; zone: string; rows?: (count: number) => void }) {
  const sessionID = () => props.input.sessionID
  const pin = createMemo(() => {
    if (!props.input.away) return NO_PIN
    return pinnedAsk(props.host.messages(sessionID()), props.input.messages, props.host.asks(sessionID()))
  })
  const ask = () => Option.getOrUndefined(pin().ask)
  // The rows it covers, for the fold pinned under it (TranscriptTop).
  createEffect(() => props.rows?.(Option.match(pin().ask, { onNone: () => 0, onSome: (found) => Option.match(Option.fromUndefinedOr(found.reply), { onNone: () => 1, onSome: () => 2 }) })))
  // The first page once the view leaves the bottom, a page more only when the pin needs an older prompt.
  createEffect(() => {
    if (!props.input.away) return
    if (pin().wants || !untrack(() => props.host.asks(sessionID()).read)) props.host.readAsks(sessionID())
  })
  // Prompts that arrive join the index, so it keeps them once a re-read window no longer holds them.
  // It walks the window (tracked) only once the index is read; it stops after its own write, which changes nothing more.
  createEffect(() => props.host.learnAsks(sessionID(), props.host.messages(sessionID())))
  const measured = useMeasuredWidth()
  const width = measured.width
  const [hover, setHover] = createSignal(false)
  const theme = () => props.host.theme()
  // A written prompt's time does not tick: the read is the time now, for the date's "older than today".
  const now = useNow(() => false)
  const stamp = (found: Pinned) =>
    Option.map(Option.liftPredicate(found.time, (time) => time > 0), (time) => turnTime(time, now(), props.zone, hostZone()))
  const line = (found: Pinned) => pinLine(found.text, stamp(found), width() - 2)
  return (
    <Show when={ask()}>
      {(found) => (
        <box
          width="100%"
          flexDirection="column"
          flexShrink={0}
          backgroundColor={cover(theme())}
          onSizeChange={measured.onSizeChange}
          onMouseOver={() => setHover(true)}
          onMouseOut={() => setHover(false)}
          onMouseUp={() => props.input.reveal(found().id)}
        >
          <Show when={found().reply}>
            {(reply) => (
              <text height={1} wrapMode="none" truncate fg={theme().text.muted}>
                {replyHeader(reply(), width())}
              </text>
            )}
          </Show>
          <box height={1} flexShrink={0} flexDirection="row" border={["left"]} borderColor={theme().text.base} customBorderChars={USER_RAIL} paddingLeft={1}>
            <text wrapMode="none" truncate flexGrow={1} fg={hover() ? theme().text.muted : theme().text.base}>
              <span style={{ bold: true }}>{line(found()).text}</span>
            </text>
            <Show when={Option.getOrUndefined(line(found()).stamp)}>
              {(stamp) => (
                <text wrapMode="none" flexShrink={0} fg={theme().text.faint}>
                  {stamp()}
                </text>
              )}
            </Show>
          </box>
        </box>
      )}
    </Show>
  )
}

/**
 * What sits pinned over the transcript's top (the fork's overlay slot): the prompt the top of the view answers
 * (PinnedAsk), and under it, or first when no prompt is pinned, the header of an open fold the reader scrolled into
 * (FoldPin). Both cover the rows under them rather than reserving any, so the transcript never shifts as they come
 * and go; the overlay sits over the transcript's top only, never the composer, the dock or "Jump to latest".
 */
export function TranscriptTop(props: { host: Host; input: Overlay; zone: string }) {
  const [covered, setCovered] = createSignal(0)
  return (
    <box width="100%" flexDirection="column" flexShrink={0}>
      <PinnedAsk host={props.host} input={props.input} zone={props.zone} rows={setCovered} />
      <FoldPin host={props.host} input={props.input} covered={covered()} />
    </box>
  )
}

/**
 * An opened activity row's header once it is out of sight while its rows still show (fold-pin.ts `pinnedFold`): one
 * line as the open row reads (`− 2 commands, 4 tools`), its narrow form when the width cannot hold that; a click folds
 * the run, and the host lands the folded row at the viewport's top. It reads only the folds the host lists, those in
 * the viewport; a host without them draws nothing.
 */
export function FoldPin(props: { host: Host; input: Overlay; covered: number }) {
  const fold = createMemo(() => Option.getOrUndefined(pinnedFold(Option.fromNullishOr(props.input.folds), props.covered)))
  const measured = useMeasuredWidth()
  const [hover, setHover] = createSignal(false)
  const theme = () => props.host.theme()
  return (
    <Show when={fold()}>
      {(shown) => (
        <box
          width="100%"
          height={1}
          flexShrink={0}
          paddingLeft={GUTTER}
          backgroundColor={cover(theme())}
          onSizeChange={measured.onSizeChange}
          onMouseOver={() => setHover(true)}
          onMouseOut={() => setHover(false)}
          onMouseUp={() => shown().toggle(props.covered)}
        >
          <text wrapMode="none" truncate fg={Bool.match(hover(), { onTrue: () => theme().text.base, onFalse: () => theme().text.muted })}>
            {foldLine(shown(), measured.width() - GUTTER)}
          </text>
        </box>
      )}
    </Show>
  )
}
