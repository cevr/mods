// What the runner has not taken yet, without rendering: the prompts that wait
// in the session's inbox, the queued rows above the composer that show them
// until the runner takes them, and when the loader shows and what it times.
import { Array as Arr, Match, Option } from "effect"
import { isOwnerAnswer } from "./answer.ts"
import { oneLine } from "./ask.ts"
import { canonical } from "./call.ts"
import { kernelWork } from "./group.ts"
import type { Message, ToolPart } from "./session.ts"

/**
 * One item of the session's inbox, as the host lists it (`data.session.pending`):
 * a prompt the reader sent (`user`), a program's message (`synthetic`), a
 * compaction asked for, or a move. `steer` goes in at the runner's next step,
 * `queue` once the turn and every steer are done.
 */
export type PendingItem = {
  readonly id: string
  readonly type: string
  readonly time: { readonly created: number }
  readonly delivery: "steer" | "queue"
  readonly payload?: unknown
}

/** A prompt the runner has not taken: its inbox id, its text and when it goes in. */
export type WaitingPrompt = { readonly id: string; readonly text: string; readonly delivery: "steer" | "queue" }

function textOf(payload: unknown) {
  if (typeof payload !== "object" || payload === null || !("text" in payload)) return ""
  return typeof payload.text === "string" ? payload.text : ""
}

/** What decides whether a session's prompts wait: its inbox, its messages and whether the host says it runs. */
export type Inbox = {
  readonly pending: ReadonlyArray<PendingItem>
  readonly messages: ReadonlyArray<Message>
  readonly status: "idle" | "running"
}

/** The session's Inbox as the host reads it; inside a Solid computation each read stays reactive. */
export function inboxOf(
  host: {
    pending(sessionID: string): ReadonlyArray<PendingItem>
    messages(sessionID: string): ReadonlyArray<Message>
    status(sessionID: string): "idle" | "running"
  },
  sessionID: string,
): Inbox {
  return { pending: host.pending(sessionID), messages: host.messages(sessionID), status: host.status(sessionID) }
}

/** Whether the message is still in the inbox: a prompt the runner has not taken. */
function untaken(pending: ReadonlyArray<PendingItem>, messageID: string) {
  return pending.some((item) => item.id === messageID && item.type === "user")
}

/**
 * Whether the runner is on a turn a prompt would wait behind: the host says
 * the session runs and the current run (after its last idle marker) holds
 * something the runner took, a prompt, a program's message, a model step or
 * a compaction. An idle session has nothing to wait behind, and neither has a
 * run that has taken nothing yet: it starts with the prompts in the inbox.
 */
function busy(inbox: Inbox) {
  if (inbox.status !== "running") return false
  const run = inbox.messages.slice(inbox.messages.findLastIndex((message) => message.type === "idle") + 1)
  return run.some((message) => !inbox.pending.some((item) => item.id === message.id))
}

/**
 * The prompts the queued rows show, as one list, oldest first: while the
 * runner is busy on a turn, the reader's steers it has not taken and the
 * prompts sent to the queue. A prompt sent to an idle session is none: it is
 * just being sent, and shows in the transcript at once. The list replaces
 * the host's own queued box (`N queued · …`, the fork's
 * `session.composer.queued` slot), and the transcript leaves out exactly
 * these prompts (`isWaiting`), so a prompt shows once, as a row or a message.
 */
export function waitingPrompts(inbox: Inbox): ReadonlyArray<WaitingPrompt> {
  if (!busy(inbox)) return []
  return inbox.pending
    .filter((item) => item.type === "user")
    .toSorted((a, b) => a.time.created - b.time.created)
    .map((item) => ({ id: item.id, text: textOf(item.payload), delivery: item.delivery }))
}

/**
 * Whether the message is a prompt the queued rows show (`waitingPrompts`):
 * the transcript leaves it out until the runner takes it, its row's gap too
 * (the layout rule's `messageID`, cmd/prime/tui.tsx), so it takes no space.
 */
export function isWaiting(inbox: Inbox, messageID: string) {
  return busy(inbox) && untaken(inbox.pending, messageID)
}

/** The lead of a queued row: a steer goes in at the runner's next step, a queued prompt once the turn ends. */
export function lead(delivery: WaitingPrompt["delivery"]) {
  return delivery === "steer" ? "◌ queued · " : "◌ after the turn · "
}

/**
 * A queued row in `width` cells, its text on one line, cut to fit:
 * `◌ queued · Also update the docs.` for a steer, `◌ after the turn · Then
 * bump the version.` for a prompt sent to the queue.
 */
export function queuedRow(prompt: WaitingPrompt, width: number) {
  const head = lead(prompt.delivery)
  return head + oneLine(prompt.text, Math.max(1, width - [...head].length))
}

/**
 * The escape plugin's Ctrl+Enter command (`SEND_COMMAND` in
 * mods/escape/send.ts): interrupt the turn and send what waits. The hint
 * reads its key by this id, so it shows only while that plugin binds one.
 */
export const SEND_COMMAND = "dotfiles.escape.send"

/** A key as the hint line writes it (`Ctrl+O`): each part capitalised, `return` as `Enter`. */
export function keyLabel(shortcut: string) {
  return shortcut
    .split("+")
    .map((part) => (part.toLowerCase() === "return" ? "Enter" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("+")
}

/**
 * The keys of a leader chord waiting for its next key (`ctrl+x`), read from the host keymap's pending sequence;
 * none while nothing waits, or while what waits did not start with the leader.
 */
export function pendingLeader(pending: ReadonlyArray<{ readonly key: string; readonly token?: string }>): Option.Option<string> {
  return Arr.head(pending).pipe(
    Option.filter((first) => first.token === "leader"),
    Option.map(() => pending.map((item) => item.key).join(" ")),
  )
}

/** A pending leader chord in Prime's key words, each step labelled: `ctrl+x` reads `Ctrl+X`. */
export function leaderLabel(keys: string) {
  return keys.split(" ").map(keyLabel).join(" ")
}

/** What follows the pending leader's keys on the hint line: the chord waits for its next key. */
export const LEADER_REST = " …"

/**
 * The hint above the composer for the send key, while a turn runs and a
 * prompt waits behind it: `Ctrl+Enter interrupt and send`. Empty otherwise,
 * or when no key is bound to the command.
 */
export function sendHint(input: { readonly shortcut: string | undefined; readonly running: boolean; readonly waiting: number }) {
  if (!input.shortcut || !input.running || input.waiting === 0) return ""
  return `${keyLabel(input.shortcut)} interrupt and send`
}

/** What a queued row's click offers, as the host's own pending rows do; `value` is the inbox move. */
export type PendingAction = {
  readonly title: string
  readonly value: "steer" | "queue" | "cancel"
  readonly description?: string
}

/**
 * A steer can move to the queue or go; a queued prompt can be sent now (a
 * steer, the host picker's Enter) or go.
 */
export function pendingActions(delivery: WaitingPrompt["delivery"]): ReadonlyArray<PendingAction> {
  const remove: PendingAction = { title: "Delete", value: "cancel" }
  return delivery === "steer"
    ? [{ title: "Move to queue", value: "queue", description: "after the turn, not at its next step" }, remove]
    : [{ title: "Send now", value: "steer", description: "at the turn's next step" }, remove]
}

/**
 * Since when the loader counts (undefined: from when it saw the run), and whether the model is thinking: the run's
 * newest part is a thought still being written. It reads `Thinking` then, else `Executing`.
 */
export type Loader = {
  readonly since: number | undefined
  readonly thinking: boolean
  /** The work a kernel call has in flight, when the run's newest part is one (group.ts `kernelWork`): `Running bun test`. */
  readonly work: Option.Option<string>
}

/** The most characters of the work the loader names; the time after it stays on screen. */
const WORK_CHARS = 60

/** The loader's word: `Thinking` while the model writes a thought, else the kernel call's work in flight, else `Executing`. */
export const loaderWord = (shown: Loader) =>
  Match.value(shown.thinking).pipe(
    Match.when(true, () => "Thinking"),
    Match.orElse(() =>
      Option.getOrElse(shown.work, () => "Executing"),
    ),
  )

/** The work of the run's newest part when it is a kernel call in flight (group.ts `kernelWork`). */
const workIn = (run: ReadonlyArray<Message>): Option.Option<string> =>
  Option.fromUndefinedOr(run.findLast((message) => message.type === "assistant")).pipe(
    Option.filter((message) => message.type === "assistant"),
    Option.flatMap((message) => Option.fromUndefinedOr(message.content.findLast((part) => part.type === "tool" || part.text.trim() !== ""))),
    Option.filter((part): part is ToolPart => part.type === "tool" && canonical(part.name) === "kernel"),
    Option.flatMap(kernelWork),
    Option.map((work) => oneLine(work, WORK_CHARS)),
  )

/** Whether the newest part of run `run` is a thought still being written. */
const thinkingIn = (run: ReadonlyArray<Message>) =>
  Option.fromUndefinedOr(run.findLast((message) => message.type === "assistant")).pipe(
    Option.filter((message) => message.type === "assistant"),
    Option.flatMap((message) => Option.fromUndefinedOr(message.content.findLast((part) => part.type === "tool" || part.text.trim() !== ""))),
    Option.exists((part) => part.type === "reasoning" && Option.isNone(Option.fromUndefinedOr(part.time?.completed))),
  )

/** Whether the model stopped at this step: it answered with no call. */
const stopped = (message: Message) => message.type === "assistant" && !message.content.some((part) => part.type === "tool")

/** Whether the message is the host's notice that the server restarted mid-turn (metadata `notice: "restart"`). */
const restartNotice = (message: Message) =>
  message.type === "synthetic" && Option.exists(Option.fromUndefinedOr(message.metadata), (metadata) => metadata["notice"] === "restart")

/**
 * Where the current turn starts: after the newest of an idle marker (an execution's end, an interrupt's), the
 * server's restart notice, and a step at which the model stopped that a later step follows (that step answered input
 * that arrived meanwhile, so it starts a turn even with no idle marker between).
 */
const turnStart = (messages: ReadonlyArray<Message>) => {
  const last = messages.findLastIndex((message) => message.type === "assistant")
  return messages.findLastIndex((message, index) => message.type === "idle" || restartNotice(message) || (index < last && stopped(message))) + 1
}

/**
 * Whether the `Executing` loader shows, and since when it counts. While a
 * compaction of the current turn (`turnStart`) runs, none
 * shows: the compaction's own row carries the spinner and its time
 * (compaction.ts `compactionLine`), so the wait reads as one row. Otherwise
 * it counts from the turn's first model step, which starts when the runner
 * takes the prompt (a prompt that waited behind a compaction counts from
 * then, not from when it was sent). Before that first step it counts from
 * the run's newest prompt the runner took (the owner's answer to a background
 * question is one, answer.ts), and with none from when the loader saw the run
 * (undefined); a waiting prompt never moves the clock.
 */
export function loader(messages: ReadonlyArray<Message>, pending: ReadonlyArray<PendingItem>): Loader | undefined {
  const run = messages.slice(turnStart(messages))
  const compaction = run.findLast((message) => message.type === "compaction")
  if (compaction?.type === "compaction" && compaction.status === "running") return undefined
  const thinking = thinkingIn(run)
  const step = run.find((message) => message.type === "assistant")
  if (step) return { since: step.time.created, thinking, work: workIn(run) }
  const taken = run.filter((message) => (message.type === "user" || isOwnerAnswer(messages, message)) && !untaken(pending, message.id))
  const prompt = taken.at(-1)
  return { since: prompt?.time.created, thinking, work: Option.none() }
}
