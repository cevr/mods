// The fx-style tool-call group, without rendering: a step's run of calls
// reads as one header (`Read 3 files · ran 2 commands · 1 failed`) with one
// tree row per run of one tool under it. A thought stands between the runs of
// calls it came between, as a short block of its own (`thoughtBlock`).
import { shellAction } from "@dotfiles/opencode-subagents/shell"
import { Array as Arr, Match, Option, Result } from "effect"
import { close, stretch } from "./burst.ts"
import {
  agentReplySlot,
  background,
  canonical,
  codeLine,
  editedFiles,
  latched,
  movedToBackground,
  outcome,
  subagentName,
  toolInput,
  toolMetadata,
  toolOutput,
  toolPreview,
  type Call,
  type EditedFile,
  type Outcome,
} from "./call.ts"
import { blink } from "./clock.ts"
import type { Detail } from "./detail.ts"
import { asPart, cellCalls, expand, operations, toolsInCode } from "./kernel.ts"
import { words, type AssistantMessage, type Fields, type Message, type Part, type ToolPart } from "./session.ts"

/** Whether a part draws a transcript row: a call, or text or reasoning with words in it. */
function drawn(part: Part) {
  return part.type === "tool" || words(part.text) !== ""
}

/** Whether a part ends a run of calls: answer text or a thought with words in it. Blank text does not. */
function bounds(part: Part | undefined) {
  if (!part || part.type === "tool") return false
  return words(part.text) !== ""
}

/** What a part of a step draws: its share of a group of calls, a thought's block, or nothing. */
export type PartDraw = "group" | "thought" | "none"

/** What a part draws (`PartDraw`): `none` for blank words and answer text. */
function drawOf(part: Part): PartDraw {
  if (part.type === "tool") return "group"
  if (part.type === "reasoning" && words(part.text) !== "") return "thought"
  return "none"
}

/** What part `key` of message `messageID` draws (`PartDraw`); `none` for a part the message does not hold. */
export function partDraws(messages: ReadonlyArray<Message>, messageID: string, key: string): PartDraw {
  const message = messages.find((item) => item.id === messageID)
  if (message?.type !== "assistant") return "none"
  return Option.match(Arr.get(message.content, indexOfKey(message.content, key)), { onNone: () => "none", onSome: drawOf })
}

/**
 * The host's id for part `index` of a step: a call's own id, and
 * `text:<n>`/`reasoning:<n>` (the nth part of that type) for words, as the
 * host's slots name them.
 */
export function partKey(content: ReadonlyArray<Part>, index: number): string {
  const part = content[index]
  if (!part) return ""
  if (part.type === "tool") return part.id
  return `${part.type}:${content.slice(0, index).filter((item) => item.type === part.type).length}`
}

/** Where the part the host names `key` sits in a step's content; -1 when it is none of them. */
function indexOfKey(content: ReadonlyArray<Part>, key: string) {
  return content.findIndex((_, index) => partKey(content, index) === key)
}

/**
 * Whether the transcript row just above part `firstKey` (a group's first
 * call, or a thought) is a call of another group. The host gives each part its own row, so row gaps cannot tell two
 * steps' groups apart, nor a thought from the calls around it; the group's
 * header, and a thought's block, add the blank row above themselves. A
 * thought just above introduces the group, which follows it with no blank row.
 */
export function followsGroup(messages: ReadonlyArray<Message>, messageID: string, firstKey: string): boolean {
  const at = messages.findIndex((message) => message.id === messageID)
  const message = messages[at]
  if (message?.type !== "assistant") return false
  const start = indexOfKey(message.content, firstKey)
  const before = message.content.slice(0, Math.max(0, start)).filter(drawn).at(-1)
  if (before) return before.type === "tool"
  const previous = messages[at - 1]
  if (previous?.type !== "assistant") return false
  return previous.content.filter(drawn).at(-1)?.type === "tool"
}

/** One call of a group, in the order the step made them. */
export type Entry = { readonly type: "call"; readonly call: Call }

/** The calls among a group's entries. */
export function entryCalls(entries: ReadonlyArray<Entry>): Call[] {
  return entries.map((entry) => entry.call)
}

/** The host's id for the part an entry draws under. */
export function entryKey(entry: Entry) {
  return entry.call.part.id
}

/** The entries of a step's content: each call (a kernel call as its cell's calls). */
function entriesOf(message: AssistantMessage, from = 0, to = message.content.length - 1): Entry[] {
  return message.content
    .slice(from, to + 1)
    .filter((part): part is ToolPart => part.type === "tool")
    .flatMap((part) => expand({ tool: canonical(part.name), part }, canonical))
    .map((call): Entry => ({ type: "call", call }))
}

/**
 * The run around call `key`: one step's calls, never across steps, so
 * each model step (a kernel cell, a batch of parallel calls) is a group of
 * its own and the newest call is always a line at the transcript's end.
 * Within the step, blank text between calls does not end the run; answer
 * text and a thought do (`bounds`). Each kernel call stands as the calls its
 * cell made (kernel.ts). Empty when `key` is no call of message `at`.
 */
export function stepEntries(messages: ReadonlyArray<Message>, at: number, key: string): Entry[] {
  const message = messages[at]
  if (message?.type !== "assistant") return []
  const content = message.content
  const index = indexOfKey(content, key)
  const part = content[index]
  if (!part || part.type !== "tool") return []
  // Back to the start of the run, then forward to its end, both within the step.
  let start = index
  while (start > 0 && !bounds(content[start - 1])) start--
  let end = index
  while (end < content.length - 1 && !bounds(content[end + 1])) end++
  return entriesOf(message, start, end)
}

/** The calls of the run around call `partID` of message `at` (`stepEntries`). */
export function toolRun(messages: ReadonlyArray<Message>, at: number, partID: string): Call[] {
  return entryCalls(stepEntries(messages, at, partID))
}

/** Whether a message is a step that only starts background agents: every row it draws is such a launch. */
function launches(message: Message | undefined): boolean {
  if (message?.type !== "assistant") return false
  const shown = message.content.filter(drawn)
  return (
    shown.length > 0 &&
    shown.every((part) => part.type === "tool" && canonical(part.name) === "subagent" && (background(part) || latched(part)))
  )
}

/**
 * The entries a part's group draws: its step's run, or, for a step that only
 * starts background agents, every such step next to it in the transcript,
 * each starting within the burst window of the one before.
 */
export function groupEntries(messages: ReadonlyArray<Message>, messageID: string, key: string): Entry[] {
  const at = messages.findIndex((message) => message.id === messageID)
  const message = messages[at]
  if (message?.type !== "assistant") return []
  const own = stepEntries(messages, at, key)
  if (!launches(message) || own.length === 0) return own
  return stretch(messages, at, (previous, next) => launches(previous) && launches(next) && close(previous, next)).flatMap(
    (step) => (step.type === "assistant" ? entriesOf(step) : []),
  )
}

/** The calls a call's group draws (`groupEntries`). */
export function groupRun(messages: ReadonlyArray<Message>, messageID: string, partID: string): Call[] {
  return entryCalls(groupEntries(messages, messageID, partID))
}

type Kind = { readonly key: string; readonly past: string; readonly running: string; readonly unit: (count: number) => string }

const plural = (word: string) => (count: number) => `${count} ${word}${count === 1 ? "" : "s"}`
const times = (word: string) => (count: number) => `${word} ${count}×`

/** A single call adds no count to a kind that names whom. */
const ONCE: ReadonlyMap<number, string> = new Map([[1, ""]])

/**
 * A kind whose verb names whom, in the header and on its rows alike: `Asked the orchestrator`, `Asked the
 * orchestrator 2×` (calls), `Asking the orchestrator` while one runs.
 */
const whom = (key: string, verb: string, object: string): Kind => ({
  key,
  past: `${verb} ${object}`,
  running: `${verb.replace(/ed$/, "ing")} ${object}`,
  unit: (count) => ONCE.get(count) ?? `${count}×`,
})

/**
 * The background-question tools, one family: a session asks the owner (`ask_user_async`, the questions plugin) or
 * its orchestrator (`ask_orchestrator`), and an orchestrator answers its subagent (`answer_subagent`, both the
 * orchestrate plugin's). Each header names whom; each row shows the first question or answered ref (call.ts).
 */
export const BACKGROUND_QUESTIONS: ReadonlyMap<string, Kind> = new Map([
  ["ask_user_async", whom("ask_user_async", "Asked", "the owner")],
  ["ask_orchestrator", whom("ask_orchestrator", "Asked", "the orchestrator")],
  ["answer_subagent", whom("answer_subagent", "Answered", "a subagent")],
])

/** What a call does, in words: one kind per tool family, as the header names them. */
export function kind(tool: string, part?: ToolPart): Kind {
  return BACKGROUND_QUESTIONS.get(tool) ?? builtInKind(tool, part)
}

/** The kinds of the host's own tools, and of any other tool by its name. */
function builtInKind(tool: string, part?: ToolPart): Kind {
  if (tool === "read") return { key: "read", past: "Read", running: "Reading", unit: plural("file") }
  if (tool === "grep" || tool === "glob")
    return { key: "search", past: "Searched", running: "Searching", unit: plural("pattern") }
  if (tool === "websearch") return { key: "websearch", past: "Searched", running: "Searching", unit: times("the web") }
  if (tool === "webfetch") return { key: "webfetch", past: "Fetched", running: "Fetching", unit: plural("page") }
  if (tool === "patch" || tool === "edit") return { key: "edit", past: "Edited", running: "Editing", unit: plural("file") }
  if (tool === "write") return { key: "write", past: "Wrote", running: "Writing", unit: plural("file") }
  if (tool === "shell") return shellKind(part ? toolInput(part) : {})
  // The background-shell tools older transcripts used, before the shell tool's handles took their place.
  if (tool === "shell_list")
    return { key: "shell_list", past: "Listed", running: "Listing", unit: (count) => (count === 1 ? "shells" : `shells ${count}×`) }
  if (tool === "shell_read") return { key: "shell_read", past: "Read", running: "Reading", unit: plural("shell output") }
  if (tool === "shell_kill") return { key: "shell_kill", past: "Killed", running: "Killing", unit: plural("command") }
  if (tool === "kernel") return { ...CODE, key: "kernel" }
  if (tool === "subagent" && part && latched(part))
    return { key: "subagent-latch", past: "Latched", running: "Latching", unit: plural("agent") }
  if (tool === "subagent" && part && background(part))
    return { key: "subagent-start", past: "Started", running: "Starting", unit: plural("agent") }
  if (tool === "subagent") return { key: "subagent", past: "Ran", running: "Running", unit: plural("agent") }
  if (tool === "question") return { key: "question", past: "Asked", running: "Asking", unit: plural("question") }
  return { key: tool, past: "", running: "", unit: times(tool) }
}

/**
 * The shell call's action (`shellAction`, which reads an older transcript's
 * flag form the same): a command that runs (`Ran`), or starts in the
 * background (`Started`); a list of the session's shells (`Listed`); or a
 * call on one shell's handle that kills it, waits on it or checks it.
 */
function shellKind(input: Fields): Kind {
  const action = shellAction(input)
  if (action === "list")
    return { key: "shell_list", past: "Listed", running: "Listing", unit: (count) => (count === 1 ? "shells" : `shells ${count}×`) }
  if (action === "kill") return { key: "shell_kill", past: "Killed", running: "Killing", unit: plural("shell") }
  if (action === "wait") return { key: "shell-wait", past: "Waited on", running: "Waiting on", unit: plural("shell") }
  if (action === "check") return { key: "shell-check", past: "Checked", running: "Checking", unit: plural("shell") }
  if (input.background === true)
    return { key: "shell-start", past: "Started", running: "Starting", unit: (count) => `${plural("command")(count)} in the background` }
  return { key: "shell", past: "Ran", running: "Running", unit: plural("command") }
}

/** Whether a row starts its commands in the background: its subject says so. */
function startsInBackground(row: Row) {
  return row.tool === "shell" && toolInput(row.calls[0]).background === true && toolInput(row.calls[0]).command !== undefined
}

const IN_THE_BACKGROUND = " in the background"

/** A cell whose code spells out no call it can name: `ran code`, never the code. */
const CODE: Kind = {
  key: "code",
  past: "Ran",
  running: "Running",
  unit: (count) => (count === 1 ? "code" : `code ${count}×`),
}

/**
 * The kinds one call counts as, each with its units. A kernel call that
 * recorded no calls counts the calls its code spells out (`cellCalls`), else
 * `code`; the kernel call left after a recorded cell's calls counts as code
 * while it computes and only among the failures once it ends. An edit counts
 * its files.
 */
function tallies(call: Call): Array<{ readonly kind: Kind; readonly units: number }> {
  if (call.tool === "kernel") {
    if (operations(call.part).length > 0) return outcome(call.part) === "running" ? [{ kind: CODE, units: 1 }] : []
    const spelled = cellCalls(String(toolInput(call.part).code ?? ""))
    if (spelled.length === 0) return [{ kind: CODE, units: 1 }]
    return spelled.map((spell) => ({ kind: kind(canonical(spell.tool)), units: 1 }))
  }
  const which = kind(call.tool, call.part)
  return [{ kind: which, units: which.key === "edit" ? Math.max(1, editedFiles(call.part).length) : 1 }]
}

/**
 * How the background shells joined to a group ended: their stop notices,
 * which draw as nodes under the group rather than rows of their own
 * (notice.ts `noticeHost`).
 */
export type ShellTally = { readonly finished: number; readonly failed: number; readonly cancelled: number }

/** How each way a joined shell ended reads in its group's header: the word, and its tone. */
const SHELL_ENDINGS = [
  { key: "finished", tone: "muted" },
  { key: "failed", tone: "error" },
  { key: "cancelled", tone: "warning" },
] satisfies ReadonlyArray<{ readonly key: keyof ShellTally; readonly tone: Run["tone"] }>

/** A group no shell joined. */
export const NO_SHELLS: ShellTally = { finished: 0, failed: 0, cancelled: 0 }

/** One stretch of the header or a row, with the tone it is drawn in: `base` is the normal text colour, `faint` the dimmest. */
export type Run = { readonly text: string; readonly tone: "base" | "muted" | "faint" | "error" | "warning" }

/**
 * What the group's kernel cells say they do (`Call.cell`), in order and once
 * each; empty when no cell gave a description.
 */
export function cellWords(calls: ReadonlyArray<Call>): string {
  return [...new Set(calls.flatMap((call) => (call.cell === undefined ? [] : [call.cell])))].join(" · ")
}

/**
 * The titles derived for the group's undescribed kernel cells (`Call.title`):
 * what each ran, in order and once each; empty when none has one.
 */
export function cellTitles(calls: ReadonlyArray<Call>): string {
  return [...new Set(calls.flatMap((call) => Option.toArray(Option.fromUndefinedOr(call.title))))].join(" · ")
}

/** `text` cut to `width` columns, an ellipsis marking the cut. */
export function truncate(text: string, width: number) {
  if (text.length <= width) return text
  if (width <= 1) return text.slice(0, Math.max(0, width))
  return `${text.slice(0, width - 1)}…`
}

/**
 * The header's words: ended kinds first, the
 * largest count first (ties keep the order they ran in), then the kinds
 * still running, then the failures and the cancels, then how the background
 * shells joined to it ended (`shells`: `1 shell finished`, `2 shells failed`
 * in the failure's tone). Only the first phrase is
 * capitalised. Wider than `width` columns, kinds drop from the right; the
 * first kind, the failures and the cancels stay.
 *
 * A group whose kernel cell described itself (`cellWords`) reads as that
 * description instead, in the normal text colour, cut to what the failures
 * and the cancels leave of `width`; the rows beneath name what it ran.
 */
export function headerRuns(calls: ReadonlyArray<Call>, width = Number.POSITIVE_INFINITY, shells: ShellTally = NO_SHELLS): Run[] {
  const counts = (running: boolean) => {
    const totals = new Map<string, { kind: Kind; count: number }>()
    for (const call of calls) {
      if ((outcome(call.part) === "running") !== running) continue
      for (const tally of tallies(call)) {
        const entry = totals.get(tally.kind.key)
        if (entry) entry.count += tally.units
        else totals.set(tally.kind.key, { kind: tally.kind, count: tally.units })
      }
    }
    // A Map keeps the order its keys were first set in: the order the kinds ran in.
    return [...totals.values()]
  }
  const phrase = (entry: { kind: Kind; count: number }, running: boolean, first: boolean) => {
    const verb = running ? entry.kind.running : entry.kind.past
    if (!verb) return entry.kind.unit(entry.count)
    return `${first ? verb : verb.toLowerCase()} ${entry.kind.unit(entry.count)}`.trimEnd()
  }
  const ended = counts(false).toSorted((a, b) => b.count - a.count)
  const phrases = [
    ...ended.map((entry) => ({ entry, running: false })),
    ...counts(true).map((entry) => ({ entry, running: true })),
  ].map((item, index) => phrase(item.entry, item.running, index === 0))
  const failed = calls.filter((call) => outcome(call.part) === "failed").length
  const cancelled = calls.filter((call) => outcome(call.part) === "cancelled").length
  const shellCount = plural("shell")
  const tail: Run[] = [
    ...(failed ? [{ text: `${failed} failed`, tone: "error" as const }] : []),
    ...(cancelled ? [{ text: `${cancelled} cancelled`, tone: "warning" as const }] : []),
    // The background shells that ended just below the group, joined to it (notice.ts `noticeHost`).
    ...Arr.filterMap(SHELL_ENDINGS, (ending) =>
      Result.liftPredicate(shells[ending.key], (count) => count > 0, () => ending.key).pipe(
        Result.map((count): Run => ({ text: `${shellCount(count)} ${ending.key}`, tone: ending.tone })),
      ),
    ),
  ]
  const joined = (runs: ReadonlyArray<Run>) =>
    runs.flatMap((part, index) => (index === 0 ? [part] : [{ text: " · ", tone: "muted" as const }, part]))
  const described = cellWords(calls)
  const room = width - tail.reduce((sum, part) => sum + 3 + part.text.length, 0)
  if (described) return joined([{ text: truncate(described, Math.max(1, room)), tone: "base" }, ...tail])
  // A cell with no description is titled by what it ran, muted: words the model did not write.
  const titled = cellTitles(calls)
  if (titled) return joined([{ text: truncate(titled, Math.max(1, room)), tone: "muted" }, ...tail])
  const parts = (kept: number): Run[] => [
    ...(kept > 0 ? [{ text: phrases.slice(0, kept).join(" · "), tone: "muted" as const }] : []),
    ...tail,
  ]
  const text = (kept: number) => parts(kept).map((part) => part.text).join(" · ")
  let kept = phrases.length
  while (kept > 1 && text(kept).length > width) kept--
  return joined(parts(kept))
}

/** One tree row: a run of calls to one tool with one outcome, named by its first call. */
export type Row = {
  readonly tool: string
  readonly outcome: Outcome
  readonly calls: readonly [ToolPart, ...ToolPart[]]
  /** The call the row is drawn under: its first. */
  readonly owner: string
}

/** A row of one call. */
function single(call: Call): Row {
  return { tool: call.tool, outcome: outcome(call.part), calls: [call.part], owner: call.part.id }
}

/**
 * The tree rows of a run: calls to one tool with one outcome fold into a
 * row; a failure, a cancel, a nonzero exit or an agent always stands alone.
 */
export function rows(calls: ReadonlyArray<Call>): Row[] {
  const result: Row[] = []
  for (const call of calls) {
    const state = outcome(call.part)
    const last = result.at(-1)
    const same = last && last.tool === call.tool && kind(last.tool, last.calls[0]).key === kind(call.tool, call.part).key
    const alone = state === "failed" || state === "warning" || state === "cancelled"
    // Each agent keeps its own row: it is a worker to follow, not one of a batch of reads.
    if (last && same && last.outcome === state && !alone && call.tool !== "subagent")
      result[result.length - 1] = { ...last, calls: [...last.calls, call.part] }
    else result.push(single(call))
  }
  return result
}

/** The tree rows a group's calls show at a level, in order: a row per call at All, a row per run of one tool at Details. */
export function levelRows(calls: ReadonlyArray<Call>, detail: Detail): Row[] {
  return detail === "all" ? calls.map(single) : rows(calls)
}

/** One node of a group's tree as a level draws it: a row of calls. */
export type Node = { readonly type: "row"; readonly row: Row }

/** The nodes a group shows at a level, in the order the step made them (`levelRows`). */
export function levelNodes(entries: ReadonlyArray<Entry>, detail: Detail): Node[] {
  return levelRows(entryCalls(entries), detail).map((row) => ({ type: "row", row }))
}

/** The host's id for the part a node draws under: its row's first call. */
export function nodeOwner(node: Node) {
  return node.row.owner
}

/** The rows among a group's nodes. */
export function nodeRows(nodes: ReadonlyArray<Node>): Row[] {
  return nodes.flatMap((node) => (node.type === "row" ? [node.row] : []))
}

/** The group's last command row once it has ended: the one row whose output shows at Details. */
export function lastCommand(shown: ReadonlyArray<Row>, running: boolean): Row | undefined {
  return running ? undefined : shown.findLast((row) => row.tool === "shell")
}

/**
 * Whether a group's one node stands alone as its line, with no header: a
 * group of one row of calls, unless a kernel cell in it described itself,
 * whose description heads the row.
 */
export function alone(calls: ReadonlyArray<Call>, shown: ReadonlyArray<Node>, joined = 0) {
  return shown.length + joined === 1 && !cellWords(calls)
}

/** The header's words for a group's entries and the shells joined to it: the calls' header (`headerRuns`). */
export function groupHeader(entries: ReadonlyArray<Entry>, width = Number.POSITIVE_INFINITY, shells: ShellTally = NO_SHELLS): Run[] {
  return headerRuns(entryCalls(entries), width, shells)
}

/** What leads a thought's block, on its first line. */
export const THOUGHT_MARK = "∴"
/** The lines a thought's block keeps below All. */
export const THOUGHT_LINES = 2

/** `line` broken at spaces into lines of at most `width` columns; a word longer than that is broken where it reaches it. */
function wrapped(line: string, width: number): string[] {
  const lines: string[] = []
  let current = ""
  for (const word of line.split(/\s+/).filter((item) => item !== "")) {
    let rest = word
    while (rest.length > width) {
      if (current !== "") lines.push(current)
      lines.push(rest.slice(0, width))
      rest = rest.slice(width)
      current = ""
    }
    if (current === "") current = rest
    else if (current.length + 1 + rest.length <= width) current = `${current} ${rest}`
    else {
      lines.push(current)
      current = rest
    }
  }
  if (current !== "") lines.push(current)
  return lines
}

/**
 * A thought as the short block that stands between the calls it came
 * between: its paragraphs' words (the markdown emphasis dropped) wrapped to
 * `width` columns behind `∴ `, the rest of the lines indented as far.
 * Below All it keeps its first two lines, an ellipsis where it was cut; at
 * All it is whole.
 */
export function thoughtBlock(text: string, detail: Detail, width: number): string[] {
  const room = Math.max(1, width - 2)
  const lines = words(text)
    .replace(/\*\*|__/g, "")
    .split("\n")
    .flatMap((line) => wrapped(line.trim(), room))
  const marked = (shown: ReadonlyArray<string>) =>
    shown.map((line, index) => `${Match.value(index).pipe(Match.when(0, () => THOUGHT_MARK), Match.orElse(() => " "))} ${line}`)
  if (detail === "all" || lines.length <= THOUGHT_LINES) return marked(lines)
  return marked([...lines.slice(0, THOUGHT_LINES - 1), truncate(`${lines.slice(THOUGHT_LINES - 1, THOUGHT_LINES).join("")}…`, room)])
}

/** A tree row's place: its connector (none for a row alone) and whether its body keeps the rail. */
export type Branch = { readonly connector?: "├" | "└"; readonly rail: boolean }

/**
 * Where row `index` of `count` sits in the tree: its connector, `├` while
 * rows follow and `└` on the last, and whether what hangs under it keeps the
 * tree's `│` rail, as fx's continuation rows do (`│ ` while rows follow,
 * blank past the last). A row `alone` is the group's line, behind the
 * group's glyph: no connector and no rail. Every level draws its rows by it.
 */
export function branch(index: number, count: number, alone: boolean): Branch {
  if (alone) return { rail: false }
  const last = index >= count - 1
  return { connector: last ? "└" : "├", rail: !last }
}

/** The tone a group's glyph is drawn in. */
export type LeadTone = "error" | "accent" | "warning" | "muted"

/**
 * The group's glyph: `✗` when a call failed, a blinking `○`/`●` while one
 * runs, else `●`, warning-coloured after a nonzero exit or a cancel (a cut
 * call is no failure).
 */
export function groupLead(calls: ReadonlyArray<Call>, now: number, shells: ShellTally = NO_SHELLS): { readonly char: string; readonly tone: LeadTone } {
  const states = calls.map((call) => outcome(call.part))
  if (states.includes("failed") || shells.failed > 0) return { char: "✗", tone: "error" }
  if (states.includes("running")) return { char: blink(now) ? "○" : "●", tone: "accent" }
  if (states.includes("warning") || states.includes("cancelled") || shells.cancelled > 0) return { char: "●", tone: "warning" }
  return { char: "●", tone: "muted" }
}

/**
 * What hangs under one call's row at the all level: each edited file's
 * whole diff, the agent's reply for a foreground subagent that finished, and
 * the output's tail (none for a patch, whose diff says it). Empty when the
 * row has nothing under it.
 */
export function callBody(call: Call): {
  readonly files: ReadonlyArray<EditedFile>
  readonly reply: boolean
  readonly output: string
} {
  return {
    files: editedFiles(call.part),
    reply: call.tool === "subagent" && agentReplySlot(call.part),
    output: call.tool === "patch" ? "" : toolOutput(call.part),
  }
}

/** Whether a call's all-level body draws anything. */
export function hasBody(body: ReturnType<typeof callBody>) {
  return body.files.length > 0 || body.reply || body.output !== ""
}

/**
 * Subjects joined by commas, as many as fit `width` columns, then `+N`
 * counting the rest. The first always shows.
 */
export function listed(subjects: ReadonlyArray<string>, width = Number.POSITIVE_INFINITY) {
  const text = (kept: number) => {
    const shown = subjects.slice(0, kept).join(", ")
    return kept < subjects.length ? `${shown} +${subjects.length - kept}` : shown
  }
  let kept = subjects.length
  while (kept > 1 && text(kept).length > width) kept--
  return text(kept)
}

/** A row's subject: what its calls touched, as one line of at most `width` columns' worth of subjects. */
export function subject(row: Row, width = Number.POSITIVE_INFINITY): string {
  const first = row.calls[0]
  // Kernel calls that recorded no calls (kernel.ts): the tools their code spells out, once each, else their code's first lines.
  if (row.tool === "kernel") {
    const codes = row.calls.map((part) => String(toolInput(part).code ?? ""))
    const names = [...new Set(codes.flatMap(toolsInCode))]
    if (names.length > 0) return `code calling ${names.join(", ")}`
    const firsts = codes.map((code) => codeLine(code).replace(/^code ?/, "")).filter((line) => line !== "")
    return Arr.match(firsts, { onEmpty: () => "code", onNonEmpty: (lines) => `code ${listed(lines, width - 5)}` })
  }
  if (row.tool === "grep") {
    const input = toolInput(first)
    const path = typeof input.path === "string" ? ` in ${input.path}` : ""
    return `/${String(input.pattern ?? "")}/${path}`
  }
  if (row.tool === "subagent") {
    const input = toolInput(first)
    // The description is the model's own short label for the task; the prompt is the brief behind it.
    if (typeof input.description === "string" && input.description.trim()) return input.description.trim()
    const task = toolPreview("subagent", input)
    return task ? `${subagentName(input)} · ${task}` : subagentName(input)
  }
  const subjects = row.calls.map((part) => toolPreview(row.tool, toolInput(part)))
  if (startsInBackground(row)) return `${listed(subjects, width - IN_THE_BACKGROUND.length)}${IN_THE_BACKGROUND}`
  return listed(subjects, width)
}

/**
 * What a row says ended it: a command's exit
 * status, `failed`, or `cancelled`, in its tone; for a command the host moved
 * to the background, that it did, muted. None for a row that ran or still
 * runs.
 */
export function rowEnding(row: Row): Run | undefined {
  if (row.outcome === "cancelled") return { text: "cancelled", tone: "warning" }
  if (row.outcome !== "failed" && row.outcome !== "warning") {
    const moved = row.calls.filter(movedToBackground).length
    if (moved === 0 || row.outcome === "running") return undefined
    return { text: row.calls.length === 1 ? "moved to the background" : `${moved} moved to the background`, tone: "muted" }
  }
  const exit = toolMetadata(row.calls[0]).exit
  if (typeof exit === "number" && exit !== 0) return { text: `exit ${exit}`, tone: "error" }
  return { text: "failed", tone: "error" }
}

/**
 * The columns a row's subjects get: what the verb, the running timer and
 * the ending leave of `width`, each of the last two behind a ` · `.
 */
export function subjectRoom(row: Row, width: number, timer: string) {
  const tail = [timer, rowEnding(row)?.text ?? ""].filter(Boolean).reduce((sum, text) => sum + 3 + text.length, 0)
  return width - verb(row).length - 1 - tail
}

/** The row's verb, in the tense of its outcome; empty for a tool with no verb. */
export function verb(row: Row) {
  const which = kind(row.tool, row.calls[0])
  if (!which.past) return row.tool
  return row.outcome === "running" ? which.running : which.past
}

/**
 * What a kernel call does now, in words: the call it has running (`Running bun test`), `Writing code` while its
 * code streams in, else `Running code`; none once it ended.
 */
export function kernelWork(part: ToolPart): Option.Option<string> {
  if (part.state.status === "streaming") return Option.some("Writing code")
  if (part.state.status !== "running") return Option.none()
  const kernel = part
  return Option.some(
    Option.match(Arr.findLast(operations(part), (operation) => operation.status === "running"), {
      onNone: () => "Running code",
      onSome: (operation) => {
        const tool = canonical(operation.tool)
        const which = kind(tool, asPart(kernel, operation))
        return [which.running || tool, toolPreview(tool, operation.input ?? {})].filter((word) => word !== "").join(" ")
      },
    }),
  )
}

/** Whether a row draws its edited files and their counts in place of a subject. */
export function edits(row: Row) {
  return row.tool === "patch" || row.tool === "edit"
}

/** The edited files of an edit row, with their line counts. */
export function rowFiles(row: Row) {
  return row.calls.flatMap((part) => editedFiles(part))
}
