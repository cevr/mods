// Session rows that are no call: a background worker's or shell's stop
// notice, drawn as a tool-call group (a header over a `├`/`└` tree of what it
// answered, notice.ts), and how a step ended badly. Workers that finish
// together read as one group (`● 3 agents finished`, a node per worker); the
// first notice of the burst draws it and the rest draw nothing. A shell's
// notice right below a call group on screen is that group's last node instead
// (notice.ts `noticeHost`), with no row of its own. A worker that
// finished well is its header alone below All; a click opens its whole answer
// in place, and the next closes it (the Subagents picker opens its session). A step's end
// draws its session row: `↻` a retry, `■` an interrupt, `✗` an error, and
// nothing for a step that ended well (Prime closes a turn with no agent,
// model or duration line; step-end.ts).
import { Boolean as Bool, Option } from "effect"
import { createMemo, createSignal, For, Show, type Accessor } from "solid-js"
import type { Detail } from "../detail.ts"
import type { Run } from "../group.ts"
import { joinedLines, noticeApart, noticeGroup, noticeHost, noticeLines, shellAt } from "../notice.ts"
import { hostNoticeText, noticeFold } from "../notices.ts"
import { stepEndRow } from "../step-end.ts"
import { hostZone, turnEnd } from "../turn-time.ts"
import { useNow } from "./clock.ts"
import type { Host } from "./host.ts"
import { useSessionLink } from "./link.ts"
import { groupShown } from "./shown.ts"
import { toneColor } from "./tone.ts"
import { GUTTER } from "./transcript.tsx"

/**
 * Whether notice `messageID` is a node of the call group above it, which is
 * on screen (notice.ts `noticeHost`, tui/shown.ts): it draws no row of its
 * own then, and takes no blank row.
 */
export function joinedNotice(host: Host, sessionID: string, messageID: string): boolean {
  return Option.exists(Option.fromUndefinedOr(noticeHost(host.messages(sessionID), messageID)), (key) => groupShown(sessionID, key))
}

export function Completion(props: { host: Host; sessionID: string; messageID: string; detail: Accessor<Detail> }) {
  const joined = createMemo(() => joinedNotice(props.host, props.sessionID, props.messageID))
  return (
    <Show when={joined()} fallback={<OwnNotice {...props} />}>
      <JoinedNotice {...props} />
    </Show>
  )
}

/** A shell's stop notice as the last nodes of the call group above it: its header behind the tree's connector, its answer beside the rail. */
function JoinedNotice(props: { host: Host; sessionID: string; messageID: string; detail: Accessor<Detail> }) {
  const theme = () => props.host.theme()
  const lines = createMemo(() => {
    const messages = props.host.messages(props.sessionID)
    const at = messages.findIndex((message) => message.id === props.messageID)
    return joinedLines(messages, props.messageID, !shellAt(messages, at + 1), props.detail())
  })
  return (
    <box flexDirection="column" flexShrink={0}>
      <For each={lines()}>
        {(line) => (
          <box paddingLeft={GUTTER}>
            <text wrapMode="none" truncate fg={theme().text.muted}>
              {line.lead} <NoticeRuns host={props.host} runs={line.runs} hover={false} />
            </text>
          </box>
        )}
      </For>
    </box>
  )
}

/** A notice's own row: its group header over its tree. */
function OwnNotice(props: { host: Host; sessionID: string; messageID: string; detail: Accessor<Detail> }) {
  const group = createMemo(() => noticeGroup(props.host.messages(props.sessionID), props.messageID))
  const apart = createMemo(
    () => noticeApart(props.host.messages(props.sessionID), props.messageID),
  )
  // A failed or cancelled worker opens its session from its header.
  const link = useSessionLink(props.host, () => group()?.child)
  // Workers that finished well open their whole answer in place on a click, and close it on the next.
  const fold = useFold(props.host, () => group()?.folds === true)
  const theme = () => props.host.theme()
  const hover = () => link.hover() || fold.hover()
  // A notice either folds or has a session to open (notice.ts), so the header runs both: one of them acts.
  const header = {
    onMouseOver: () => {
      link.handlers.onMouseOver()
      fold.handlers.onMouseOver()
    },
    onMouseOut: () => {
      link.handlers.onMouseOut()
      fold.handlers.onMouseOut()
    },
    onMouseUp: () => {
      link.handlers.onMouseUp()
      fold.handlers.onMouseUp()
    },
  }
  return (
    <Show when={group()?.drawn ? group() : undefined}>
      {(shown) => (
        <box flexDirection="column" flexShrink={0} paddingTop={apart() ? 1 : 0}>
          <box paddingLeft={GUTTER} {...header}>
            <text wrapMode="none" truncate fg={theme().text.muted}>
              <span style={{ fg: toneColor(theme(), shown().glyph.tone) }}>{shown().glyph.char}</span>{" "}
              <NoticeRuns host={props.host} runs={shown().header} hover={hover()} />
            </text>
          </box>
          <For each={noticeLines(shown(), props.detail(), fold.opened())}>
            {(line) => (
              <box paddingLeft={GUTTER} {...fold.handlers}>
                <text wrapMode="none" truncate fg={theme().text.muted}>
                  {line.lead} <NoticeRuns host={props.host} runs={line.runs} hover={fold.hover()} />
                </text>
              </box>
            )}
          </For>
        </box>
      )}
    </Show>
  )
}

/**
 * Any other notice a program put in the session (the host's notice row): a
 * run of them is one line that tallies them (notices.ts), drawn by its first
 * notice; the rest draw nothing. A click on the line opens each notice's own
 * row under it, as the host drew it, and the next closes it; Ctrl+O's last
 * level opens every line. A host notice that is no program's (`Instructions
 * updated`) keeps the host's row.
 */
export function Notice(props: { host: Host; sessionID: string; messageID: string; detail: Accessor<Detail> }) {
  const fold = createMemo(() => Option.getOrUndefined(noticeFold(props.host.messages(props.sessionID), props.messageID)))
  const pointer = useFold(props.host, () => true)
  const theme = () => props.host.theme()
  const own = createMemo(() => hostNoticeText(Option.fromUndefinedOr(props.host.message(props.sessionID, props.messageID))))
  const row = (glyph: string, text: string, hover: boolean) => (
    <box flexDirection="row" flexShrink={0}>
      <text width={2} flexShrink={0} fg={theme().text.muted}>
        {glyph}
      </text>
      <text flexGrow={1} fg={Bool.match(hover, { onTrue: () => theme().text.base, onFalse: () => theme().text.muted })}>
        {text}
      </text>
    </box>
  )
  return (
    <Show when={fold()} fallback={<box paddingLeft={GUTTER}>{row("◈", own(), false)}</box>}>
      {(shown) => (
        <Show when={shown().drawn}>
          <box flexDirection="column" flexShrink={0}>
            <box paddingLeft={GUTTER} {...pointer.handlers}>
              {row(shown().glyph, shown().header, pointer.hover())}
            </box>
            <Show when={pointer.opened() || props.detail() === "all"}>
              <For each={[...shown().rows]}>{(each) => <box paddingLeft={GUTTER + 2}>{row(each.glyph, each.text, false)}</box>}</For>
            </Show>
          </box>
        </Show>
      )}
    </Show>
  )
}

/**
 * Pointer handlers that open and close a notice's answer on click (when it
 * `folds`), and whether the pointer is over it. A drag that selected text is
 * a copy, not a click.
 */
function useFold(host: Host, folds: Accessor<boolean>) {
  const [opened, setOpened] = createSignal(false)
  const [over, setOver] = createSignal(false)
  return {
    opened,
    hover: () => over() && folds(),
    handlers: {
      onMouseOver: () => setOver(true),
      onMouseOut: () => setOver(false),
      onMouseUp: () => {
        if (host.selecting() || !folds()) return
        setOpened((open) => !open)
      },
    },
  }
}

/** A notice's line in runs; hovered, its muted words brighten to the text colour, as a call row's do. */
function NoticeRuns(props: { host: Host; runs: ReadonlyArray<Run>; hover: boolean }) {
  return (
    <For each={[...props.runs]}>
      {(run) => (
        <span style={{ fg: props.hover && run.tone === "muted" ? props.host.theme().text.base : toneColor(props.host.theme(), run.tone) }}>
          {run.text}
        </span>
      )}
    </For>
  )
}

/** Where a session row's glyph sits: the column a group's glyph sits in. */
const GLYPH = GUTTER

/**
 * The end of a turn (the host draws this slot once a step ends the turn, well,
 * interrupted or with an error, or waits on a retry): the step's row when it
 * ended badly, then, once no retry is pending, when the turn ended, on the
 * right in the dock's faint colour (turn-time.ts). `zone` is the owner's.
 */
export function StepEnd(props: { host: Host; sessionID: string; messageID: string; detail: Accessor<Detail>; zone: string }) {
  const message = createMemo(() => {
    const found = props.host.message(props.sessionID, props.messageID)
    return found?.type === "assistant" ? found : undefined
  })
  // A pending retry counts down; nothing else ticks.
  const now = useNow(() => message()?.retry !== undefined)
  const row = createMemo(() => {
    const found = message()
    return found ? stepEndRow({ error: found.error, retry: found.retry }, now(), props.detail()) : undefined
  })
  // The step's own end, not the render's (turn-time.ts `turnEnd`).
  const ended = createMemo(() => Option.getOrUndefined(Option.flatMap(Option.fromNullishOr(message()), (found) => turnEnd(found, now(), props.zone, hostZone()))))
  return (
    <>
      <Show when={row()}>
        {(shown) => (
          <box marginTop={1} paddingLeft={GLYPH} flexDirection="row" flexShrink={0}>
            <text width={2} flexShrink={0} fg={toneColor(props.host.theme(), shown().tone)}>
              {shown().glyph}
            </text>
            <text flexGrow={1} flexShrink={1} wrapMode="word" fg={toneColor(props.host.theme(), shown().tone)}>
              {shown().text}
            </text>
          </box>
        )}
      </Show>
      <Show when={ended()}>
        {(text) => (
          <box flexDirection="row" justifyContent="flex-end" flexShrink={0}>
            <text wrapMode="none" fg={props.host.theme().text.faint}>
              {text()}
            </text>
          </box>
        )}
      </Show>
    </>
  )
}
