// The owner's answer to a background question in the transcript (answer.ts):
// each answer a row drawn as his typed prompt is (PromptBand), under a reply
// header that quotes the question it answers, as a chat app shows a reply.
// Closed, the header is one muted line: `╭─`, the question's id, `differs`
// when the answer is not what the asker assumed, and the question cut to the
// row's width; a click opens it (the question whole, its choices, what the
// asker assumed) and the next closes it, and Ctrl+O's last level opens it, as
// a call's row opens. Two answers given together are two rows, each with its
// own header.
import type { BoxRenderable } from "@opentui/core"
import { createMemo, createSignal, For, Index, Show, type Accessor } from "solid-js"
import { ownerAnswers, replyHeader, replyOpened, type OwnerAnswer } from "../answer.ts"
import type { Detail } from "../detail.ts"
import { underNoticeRow } from "../notices.ts"
import type { Host } from "./host.ts"
import { PromptBand } from "./transcript.tsx"

/** The owner's answers `messageID` carries, read against its transcript; empty for any other message. */
export function useOwnerAnswers(host: Host, sessionID: string, messageID: string): Accessor<ReadonlyArray<OwnerAnswer>> {
  return createMemo(() => {
    const messages = host.messages(sessionID)
    const message = host.message(sessionID, messageID)
    return message === undefined ? [] : ownerAnswers(messages, message)
  })
}

/** The rows of a letter of the owner's answers: each answer under its reply header, a blank row between two. */
export function AnswerRows(props: { host: Host; sessionID: string; messageID: string; detail: Accessor<Detail> }) {
  const answers = useOwnerAnswers(props.host, props.sessionID, props.messageID)
  // The host stacks a notice tight under a notice's row; the answer stands apart from one, as a prompt does.
  const apart = createMemo(() => underNoticeRow(props.host.messages(props.sessionID), props.messageID))
  return (
    <box flexDirection="column" flexShrink={0} paddingTop={apart() ? 1 : 0}>
      <Index each={[...answers()]}>
        {(answer, at) => (
          <box flexDirection="column" flexShrink={0} paddingTop={at > 0 ? 1 : 0}>
            <ReplyHeader host={props.host} answer={answer()} detail={props.detail} />
            <PromptBand host={props.host} text={answer().answer} />
          </box>
        )}
      </Index>
    </box>
  )
}

/** The reply header over an answer: one muted line closed, the question whole with its choices and assumption opened. */
function ReplyHeader(props: { host: Host; answer: OwnerAnswer; detail: Accessor<Detail> }) {
  const [clicked, setClicked] = createSignal(false)
  const [over, setOver] = createSignal(false)
  // Unmeasured, the line keeps its length and the host's truncate cuts it.
  const [width, setWidth] = createSignal(Number.POSITIVE_INFINITY)
  const opened = () => clicked() || props.detail() === "all"
  const theme = () => props.host.theme()
  const tone = () => (over() ? theme().text.base : theme().text.muted)
  return (
    <box
      width="100%"
      flexDirection="column"
      flexShrink={0}
      onSizeChange={function (this: BoxRenderable) {
        const value = this.width
        queueMicrotask(() => setWidth(value))
      }}
      onMouseOver={() => setOver(true)}
      onMouseOut={() => setOver(false)}
      onMouseUp={() => {
        if (props.host.selecting()) return
        setClicked((open) => !open)
      }}
    >
      <Show
        when={opened()}
        fallback={
          <text wrapMode="none" truncate fg={tone()}>
            {replyHeader(props.answer, width())}
          </text>
        }
      >
        <For each={[...replyOpened(props.answer)]}>
          {(line, at) => (
            <box paddingLeft={at() > 0 ? 3 : 0} flexShrink={0}>
              <text wrapMode="word" fg={tone()}>
                {line}
              </text>
            </box>
          )}
        </For>
      </Show>
    </box>
  )
}
