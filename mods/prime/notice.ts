// Notices other programs put in the session, without rendering: a
// background worker's or shell's stop notice, drawn in the tool-call group's
// grammar: a header (`● Worker finished · Fix money parsing`) over a `├`/`└`
// tree holding what it answered, folded below All as a call's output is.
// Workers that finish together read as one group (`● 3 agents finished`, a
// node per worker); the first notice of the burst draws it and the rest draw
// nothing. A worker that finished well shows its header alone below All; a
// click opens its whole answer in place and a second closes it. A shell's
// notice right below a call group on screen joins it instead (`noticeHost`):
// one piece of its header (`· 1 shell finished`) and its last node.
import { answered } from "@dotfiles/opencode-subagents/envelope"
import { Array as Arr, Boolean as Bool, Option } from "effect"
import { close, stretch } from "./burst.ts"
import type { Detail } from "./detail.ts"
import { entryKey, groupEntries, type LeadTone, type Run, type ShellTally } from "./group.ts"
import { digestResults, noticeGlyph, noticeTally } from "./notices.ts"
import { words, type AssistantMessage, type Fields, type Message, type SyntheticMessage, type ToolPart } from "./session.ts"

/** Whether a message is a subagent's notice that it finished well. */
function finished(message: Message | undefined): boolean {
  if (message?.type !== "synthetic") return false
  return message.metadata?.source === "subagent" && message.metadata?.state === "completed"
}

/** Whether a message is a stop notice the completion slot draws: a subagent's or a shell's. */
function stopNotice(message: Message | undefined): message is SyntheticMessage {
  if (message?.type !== "synthetic") return false
  return message.metadata?.source === "subagent" || message.metadata?.source === "shell"
}

/** A notice's metadata; none reads as empty. */
const fieldsOf = (message: SyntheticMessage): Fields => Option.getOrElse(Option.fromUndefinedOr(message.metadata), (): Fields => ({}))

/** Whether a message is a background shell's stop notice: finished, failed or cancelled. */
export function shellStop(message: Message): message is SyntheticMessage {
  return message.type === "synthetic" && fieldsOf(message).source === "shell"
}

/** Whether message `index` is a shell's stop notice (`shellStop`); none past the ends. */
export const shellAt = (messages: ReadonlyArray<Message>, index: number) => Option.exists(Arr.get(messages, index), shellStop)

/** Whether a message is a model step. */
const isStep = (message: Message): message is AssistantMessage => message.type === "assistant"

/**
 * The call group that ends step `at`: its first call's key, which draws its
 * header. None when the step's last drawn part is no call (answer text, a
 * thought) or `at` is no step.
 */
function closingGroup(messages: ReadonlyArray<Message>, at: number): Option.Option<string> {
  return Arr.get(messages, at).pipe(
    Option.filter(isStep),
    Option.flatMap((message) =>
      Arr.last(message.content.filter((part) => part.type === "tool" || words(part.text) !== "")).pipe(
        Option.filter((part): part is ToolPart => part.type === "tool"),
        Option.flatMap((last) => Arr.head(groupEntries(messages, message.id, last.id))),
      ),
    ),
    Option.map(entryKey),
  )
}

/**
 * The call group a shell's stop notice joins, by its first call's key: the
 * group that ends just above it, past the shell notices between. Joined, the
 * notice is a node of that group, one piece of its header and a row under it,
 * not a row of its own. None for a worker's notice, and for a shell's with no
 * group just above it (the first thing in a turn, or under text), which keeps
 * its own row.
 */
export function noticeHost(messages: ReadonlyArray<Message>, messageID: string) {
  const at = messages.findIndex((message) => message.id === messageID)
  const host = Option.flatMap(
    Option.liftPredicate(at, (index) => shellAt(messages, index)),
    (index) => {
      let above = index - 1
      while (above >= 0 && shellAt(messages, above)) above--
      return closingGroup(messages, above)
    },
  )
  return Option.getOrUndefined(host)
}

/**
 * The shell stop notices that join the group whose first call is `key`,
 * whose header message `messageID` draws: the shell notices right below the
 * step that ends it (a burst of launch steps: its last), in order.
 */
export function joinedNotices(messages: ReadonlyArray<Message>, messageID: string, key: string): SyntheticMessage[] {
  let at = messages.findIndex((message) => message.id === messageID)
  if (at < 0) return []
  const closes = (index: number) => Option.exists(closingGroup(messages, index), (found) => found === key)
  while (Option.exists(Arr.get(messages, at + 1), isStep) && closes(at + 1)) at++
  if (!closes(at)) return []
  return Arr.takeWhile(messages.slice(at + 1), shellStop)
}

/** How the joined shells ended, for their group's header and glyph (group.ts `headerRuns`). */
export function shellTally(notices: ReadonlyArray<SyntheticMessage>): ShellTally {
  const state = (notice: SyntheticMessage) => fieldsOf(notice).state
  return {
    finished: notices.filter((notice) => state(notice) !== "error" && state(notice) !== "cancelled").length,
    failed: notices.filter((notice) => state(notice) === "error").length,
    cancelled: notices.filter((notice) => state(notice) === "cancelled").length,
  }
}

/**
 * The finished-worker notices a notice folds with: the ones next to it, each
 * within the burst window of the one before. Empty for any other message.
 */
export function noticeBurst(messages: ReadonlyArray<Message>, messageID: string): Message[] {
  const at = messages.findIndex((message) => message.id === messageID)
  if (!finished(messages[at])) return []
  return stretch(messages, at, (previous, next) => finished(previous) && finished(next) && close(previous, next))
}

const titlecase = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** What a notice says the program answered: the text inside its envelope (either form, envelope.ts), else all of it. */
export const noticeResult = answered

/** One node of a notice's tree: a worker (named in a burst, unnamed alone, the header names it) and what it answered. */
export type NoticeNode = {
  readonly label?: string
  readonly lines: ReadonlyArray<string>
}

/** A notice's group, as the message that carries it draws it. */
export type NoticeGroup = {
  /** Whether this message draws the group: the first of its burst. */
  readonly drawn: boolean
  readonly glyph: { readonly char: string; readonly tone: LeadTone }
  readonly header: ReadonlyArray<Run>
  readonly nodes: ReadonlyArray<NoticeNode>
  /**
   * Whether it is workers that finished well: its tree shows at All, and
   * below All only opened by a click (`noticeLines`); a click opens no session.
   */
  readonly folds: boolean
  /** The session a click on the header opens: a failed or cancelled worker's own. */
  readonly child?: string
}

const lines = (text: string) => (text ? text.split("\n").map((line) => line.trimEnd()) : [])

/**
 * The group notice `messageID` draws. A notice outside any burst (a failure,
 * a shell) is its own burst of one, and says how it ended in its tone, as a
 * group's glyph and tail do: `● Worker finished`, `✗ Shell failed` (error),
 * `● Worker cancelled` (warning), then ` · ` and its task; its one node is
 * what it answered. A burst of several counts its agents
 * (`● 3 agents finished`), a node per agent with its task. None when the
 * message is not in `messages`.
 */
export function noticeGroup(messages: ReadonlyArray<Message>, messageID: string): NoticeGroup | undefined {
  const message = messages.find((item) => item.id === messageID)
  if (!message || message.type !== "synthetic") return undefined
  const folded = noticeBurst(messages, messageID)
  const burst = (folded.length > 0 ? folded : [message]).filter((item) => item.type === "synthetic")
  const metadata = message.metadata ?? {}
  const state = metadata.state
  const task = (item: SyntheticMessage) => (item.description ?? "").replace(/\s+/g, " ").trim()
  const childOf = (item: SyntheticMessage) =>
    item.metadata?.source === "subagent" && typeof item.metadata.childID === "string" ? item.metadata.childID : undefined
  const result = (item: SyntheticMessage) => lines(noticeResult(item.text))
  const drawn = burst[0]?.id === messageID
  // The fork's digest of background results: its results are the notices it folded, one node each.
  const results = digestResults(message)
  if (results.length > 0) {
    const records = results.map((entry, index): SyntheticMessage => {
      const record: SyntheticMessage = {
        ...message,
        id: entry.id ?? `${message.id}:${index + 1}`,
        type: "synthetic",
        text: entry.text,
        metadata: entry.metadata,
      }
      return Option.match(Option.fromUndefinedOr(entry.description), {
        onNone: () => record,
        onSome: (description) => ({ ...record, description }),
      })
    })
    const header = noticeTally(records)
    const failed = header.some((run) => run.tone === "error")
    const glyphs = Arr.dedupe(records.map(noticeGlyph))
    const shared = Option.getOrElse(Option.filter(Arr.head(glyphs), () => glyphs.length === 1), () => "◈")
    let glyph: NoticeGroup["glyph"] = { char: shared, tone: "muted" }
    if (failed) glyph = { char: "✗", tone: "error" }
    const folds = records.every(
      (item) => item.metadata?.source === "subagent" && (item.metadata?.state ?? "completed") === "completed",
    )
    return {
      drawn: true,
      glyph,
      header,
      nodes: records.map((item) => ({ label: task(item), lines: result(item) })),
      folds,
    }
  }
  if (burst.length > 1)
    return {
      drawn,
      glyph: { char: "●", tone: "muted" },
      // Counted as agents, as the launch group's header counts them.
      header: [{ text: `${burst.length} agents finished`, tone: "muted" }],
      nodes: burst.map((item) => ({ label: task(item), lines: result(item) })),
      folds: true,
    }
  const actor =
    metadata.source === "shell" ? "Shell" : titlecase(typeof metadata.agent === "string" ? metadata.agent : "subagent")
  const ending =
    state === "error"
      ? { word: "failed", tone: "error" as const, glyph: { char: "✗", tone: "error" as const } }
      : state === "cancelled"
        ? { word: "cancelled", tone: "warning" as const, glyph: { char: "●", tone: "warning" as const } }
        : { word: "finished", tone: "muted" as const, glyph: { char: "●", tone: "muted" as const } }
  const described = task(message)
  const folds = finished(message)
  const child = folds ? undefined : childOf(message)
  return {
    drawn,
    glyph: ending.glyph,
    header: [
      { text: `${actor} `, tone: "muted" },
      { text: ending.word, tone: ending.tone },
      ...(described ? [{ text: ` · ${described}`, tone: "muted" as const }] : []),
    ],
    nodes: [{ lines: result(message) }],
    folds,
    ...(child === undefined ? {} : { child }),
  }
}

/** Lines of a shell's or a failed worker's answer that show below All, as a call's output head shows. */
export const NOTICE_HEAD = 5

/** One line of a notice's tree: what leads it (a connector, the tree's rail, or blank) and its words. */
export type NoticeLine = {
  readonly lead: "├" | "└" | "│" | " "
  readonly runs: ReadonlyArray<Run>
}

/**
 * The tree under a notice's header at a level, as fx hangs a call's output:
 * a node's first line behind its connector, the rest past it beside the
 * tree's rail while nodes follow. Workers that finished well (`folds`) show
 * every line at All, whatever was clicked; below All, every line while the
 * notice is `opened` (its own clicks flip it, a level change leaves it) and
 * none otherwise. Any other lone notice shows the head of its answer below All and counts
 * the rest (`… +N lines (ctrl+o)`); All shows every line.
 */
export function noticeLines(group: NoticeGroup, detail: Detail, opened = false): NoticeLine[] {
  if (group.folds) return detail === "all" || opened ? tree(group, "all") : []
  return tree(group, detail)
}

function tree(group: NoticeGroup, detail: Detail): NoticeLine[] {
  const count = group.nodes.length
  return group.nodes.flatMap((node, index): NoticeLine[] => {
    const last = index === count - 1
    const connector = last ? "└" : "├"
    const rail = last ? " " : "│"
    const [first = "", ...rest] = node.lines
    const head: NoticeLine = {
      lead: connector,
      runs:
        node.label === undefined
          ? [{ text: first, tone: "muted" }]
          : [{ text: node.label, tone: "muted" }, ...(first ? [{ text: ` · ${first}`, tone: "faint" as const }] : [])],
    }
    // Below All a lone notice's answer shows its head (a burst, named nodes, draws only at All).
    const room = detail === "all" ? rest.length : NOTICE_HEAD - 1
    const shown = rest.slice(0, room)
    const hidden = rest.length - shown.length
    const tone = node.label === undefined ? ("muted" as const) : ("faint" as const)
    return [
      head,
      ...shown.map((line): NoticeLine => ({ lead: rail, runs: [{ text: line, tone }] })),
      ...(hidden > 0
        ? [{ lead: rail, runs: [{ text: `… +${hidden} lines (ctrl+o)`, tone: "faint" as const }] } satisfies NoticeLine]
        : []),
    ]
  })
}

/**
 * A joined shell's node under its group (`noticeHost`), as a call's row
 * hangs: its header (`Shell finished · bun run build`, the ending in its
 * tone) behind the tree's connector, `└` when it is the group's `last`
 * node, then what it answered beside the tree's rail: its head below All,
 * the rest counted (`… +N lines (ctrl+o)`), and all of it at All. Empty
 * for a message that is no notice.
 */
export function joinedLines(messages: ReadonlyArray<Message>, messageID: string, last: boolean, detail: Detail): NoticeLine[] {
  const group = noticeGroup(messages, messageID)
  if (!group) return []
  const place = Bool.match(last, {
    onTrue: () => ({ connector: "└" as const, rail: " " as const }),
    onFalse: () => ({ connector: "├" as const, rail: "│" as const }),
  })
  const answer = group.nodes.flatMap((node) => node.lines)
  const shown = Bool.match(detail === "all", { onTrue: () => answer, onFalse: () => answer.slice(0, NOTICE_HEAD) })
  const hidden = Option.liftPredicate(answer.length - shown.length, (count) => count > 0)
  return [
    { lead: place.connector, runs: group.header },
    ...shown.map((line): NoticeLine => ({ lead: place.rail, runs: [{ text: line, tone: "muted" }] })),
    ...Option.toArray(Option.map(hidden, (count): NoticeLine => ({ lead: place.rail, runs: [{ text: `… +${count} lines (ctrl+o)`, tone: "faint" }] }))),
  ]
}

/**
 * Whether the notice group of `messageID` opens with a blank row: when the
 * message just above its burst is another stop notice's, whose group it
 * would otherwise touch (the host stacks notices tight, so a folded notice
 * adds no row).
 */
export function noticeApart(messages: ReadonlyArray<Message>, messageID: string): boolean {
  const folded = noticeBurst(messages, messageID)
  const first = folded[0]?.id ?? messageID
  const at = messages.findIndex((message) => message.id === first)
  return at > 0 && stopNotice(messages[at - 1])
}
