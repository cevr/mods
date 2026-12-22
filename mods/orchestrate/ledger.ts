// The ledger a compacted root is told with its status (cmd/orchestrate
// server.ts): what it had going before the summary, from the state the host
// and the other plugins already keep, one line each. Nothing here is stored.
//
// - Its queue's items that are not done (the queue plugin's).
//   What the checkpoint above it already says is not said again: a queue item
//   or a wake it lists is left out, a running subagent stands by its id alone.
//   One the checkpoint cut or could not read (UNREAD) is said here in full.
// - Its subagents now, from the host's ledger (its children's session rows:
//   starts, latches and follow-ups, ledger/step-log.ts) and each child's session: those running, those latched, and
//   each idle one whose hand-back no later call of the root answered (a
//   follow-up to that child, or a step of the unit its hand-back names),
//   flagged `not woken since`. A verifier's `accepted` asks for no answer; a
//   unit the run tables read closed (merged, dropped) or do not hold asks
//   none either. With the tables unread, every open hand-back is flagged.
// - Its wakes, monitors and latches (the wakes' `pending`), and its jobs
//   still running (the wakes' `jobs`).
//
// When the run tables cannot be read, the status gives way to the error and
// the units the root started steps of, so the root is never left without a
// note (`unreadTables`).
import { Array as Arr, DateTime, Option, Order, Schema } from "effect"
import type { HandBack } from "./unit-moves.ts"

// ── The root's calls, from the host's ledger (ledger/step-log.ts) ──

/** A subagent the root started or latched: its session, agent, description, when it was started and last called (epoch ms). */
export const Child = Schema.Struct({
  child: Schema.String,
  agent: Schema.String,
  description: Schema.Option(Schema.String),
  startedAt: Schema.Number,
  /** Its start, or the newest follow-up the root sent it. */
  calledAt: Schema.Number,
})
export interface Child extends Schema.Schema.Type<typeof Child> {}

/** The root's subagents, newest called first, and when it last started a step of each unit (epoch ms). */
export interface Calls {
  readonly children: ReadonlyArray<Child>
  readonly units: ReadonlyMap<string, number>
}

export const NO_CALLS: Calls = { children: [], units: new Map() }

// ── What the other plugins hold ──

/** A queue item that is not done. */
export interface QueueItem {
  readonly text: string
  readonly state: string
  readonly detail: Option.Option<string>
}

/** A wake, monitor or latch the wakes keep for the root. */
export interface WakeItem {
  readonly kind: string
  readonly note: string
  /** Epoch ms: an alarm's due time, a monitor's deadline, when a latch opens. */
  readonly dueAt: number
}

/** A job of the root's that still runs. */
export interface JobItem {
  readonly note: string
  readonly state: string
}

/** What the queue and the wakes hold for the root now. */
export interface Held {
  readonly queue: ReadonlyArray<QueueItem>
  readonly wakes: ReadonlyArray<WakeItem>
  readonly jobs: ReadonlyArray<JobItem>
}

export const NOTHING_HELD: Held = { queue: [], wakes: [], jobs: [] }

// ── The subagents now ──

/** A subagent as the note shows it: running, latched, or idle after a hand-back the root has not answered. */
export const SubagentNow = Schema.TaggedUnion({
  Running: { child: Child },
  Latched: { child: Child, opensAt: Schema.Number },
  Unanswered: { child: Child, idleSince: Schema.Number, said: Schema.String },
})
export type SubagentNow = typeof SubagentNow.Type

/**
 * How far back the root's subagents are read, by their last call: every one called within it, however many. A
 * forgotten hand-back is an old one, so no count bounds the read; only this age does (72 h).
 */
export const READ_WITHIN_MS = 72 * 60 * 60 * 1000

/** The root's subagents called within `READ_WITHIN_MS` of `now`, newest called first. */
export const childrenToRead = (calls: Calls, now: number): ReadonlyArray<Child> => calls.children.filter((child) => now - child.calledAt <= READ_WITHIN_MS)

/**
 * Whether an idle child's hand-back waits on the root: it handed back (`handBack`), not a verifier's `accepted`, the
 * unit it names is open (`open`), and no call of the root came after it went idle (`idleSince`) to that child or for
 * a step of that unit.
 */
export const unanswered = (child: Child, idleSince: number, handBack: Option.Option<HandBack>, units: ReadonlyMap<string, number>, open: (unit: string) => boolean): boolean =>
  Option.match(
    Option.filter(handBack, (back) => back.verdict !== "accepted"),
    {
      onNone: () => false,
      onSome: (back) => child.calledAt <= idleSince && Option.getOrElse(Option.fromUndefinedOr(units.get(back.unit)), () => 0) <= idleSince && open(back.unit),
    },
  )

/** A unit the status script reads closed. */
export const closed = (state: string): boolean => state === "dropped" || /^merged\b/.test(state)

// ── The note ──

/** At most this many lines of each part; the rest are counted. */
export const LINES = 12

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms)).replace(/\.\d{3}Z$/, "Z")

const capped = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (lines.length <= LINES) return lines
  return [...lines.slice(0, LINES), `- and ${lines.length - LINES} more`]
}

/** A part: its heading (`none` when it has no lines, else `some`) and its lines. */
const part = (lines: ReadonlyArray<string>, none: string, some: string): ReadonlyArray<string> => {
  if (lines.length === 0) return [none]
  return [some, ...capped(lines)]
}

const named = (child: Child) => `${child.child} (${Option.getOrElse(child.description, () => child.agent)})`

const subagentLine = (now: SubagentNow): string =>
  SubagentNow.match(now, {
    Running: (running) => `- ${named(running.child)}: running`,
    Latched: (latched) => `- ${named(latched.child)}: latched, opens ${iso(latched.opensAt)}`,
    Unanswered: (idle) => `- ${named(idle.child)}: idle since ${iso(idle.idleSince)}, last said: ${idle.said}, not woken since`,
  })

/** At most this many subagent lines; the rest are counted. */
export const SUBAGENT_LINES = 15

/** Running and latched subagents first, then the unanswered, each newest called first (the order given). */
const byState = Order.mapInput(Order.Number, (now: SubagentNow) => Number(SubagentNow.guards.Unanswered(now)))

/** What the subagent lines past `SUBAGENT_LINES` are: `+N more unanswered` when every one is unanswered. */
const moreOf = (rest: ReadonlyArray<SubagentNow>): string => {
  if (rest.every(SubagentNow.guards.Unanswered)) return `- +${rest.length} more unanswered`
  return `- +${rest.length} more`
}

/** The subagent part's lines: running and latched first, then the unanswered newest first, the rest counted. */
const subagentLines = (subagents: ReadonlyArray<SubagentNow>): ReadonlyArray<string> => {
  const sorted = Arr.sort(subagents, byState)
  const shown = sorted.slice(0, SUBAGENT_LINES).map(subagentLine)
  if (sorted.length <= SUBAGENT_LINES) return shown
  return [...shown, moreOf(sorted.slice(SUBAGENT_LINES))]
}

const queueLine = (item: QueueItem) => `- [${item.state}] ${item.text}${Option.match(item.detail, { onNone: () => "", onSome: (detail) => ` (${detail})` })}`

/** The ledger's first line. */
export const LEDGER_HEADING = "Your ledger, as it stood at the compaction:"

/** What the checkpoint above the note says whole: whether it lists a queue item, a wake, a running subagent (by its session). */
export interface Said {
  readonly queue: (item: QueueItem) => boolean
  readonly wake: (wake: WakeItem) => boolean
  readonly running: (child: string) => boolean
}
/** A summary that lists none of them. */
export const SAYS_NOTHING: Said = { queue: () => false, wake: () => false, running: () => false }

/** A running subagent the checkpoint describes stands by its id alone. */
const briefly = (said: Said) => (now: SubagentNow): SubagentNow =>
  Option.match(Option.filter(Option.liftPredicate(now, SubagentNow.guards.Running), (running) => said.running(running.child.child)), {
    onNone: () => now,
    onSome: ({ child }) => SubagentNow.cases.Running.make({ child: { ...child, description: Option.none() } }),
  })

/** The queue's lines: those the checkpoint does not say, and a word for those it does. */
const queueLines = (queue: ReadonlyArray<QueueItem>, said: Said): ReadonlyArray<string> => {
  const rest = queue.filter((item) => !said.queue(item))
  if (rest.length === queue.length) return part(rest.map(queueLine), "Queue: nothing open.", "Queue, not done:")
  return part(rest.map(queueLine), "Queue, not done: as the checkpoint above lists it; the queue holds the details.", "Queue, not done, beside what the checkpoint above lists:")
}

/** The wakes' and jobs' lines: a wake the checkpoint lists is left to it. */
const wakeLines = (held: Held, said: Said): ReadonlyArray<string> => {
  const rest = held.wakes.filter((wake) => !said.wake(wake))
  const lines = [...rest.map((wake) => `- ${wake.kind} ${wake.note}, due ${iso(wake.dueAt)}`), ...held.jobs.map((job) => `- job ${job.note}: ${job.state}`)]
  if (rest.length === held.wakes.length) return part(lines, "Wakes, monitors and jobs: none.", "Wakes, monitors and jobs:")
  return part(lines, "Wakes and monitors: as the checkpoint above lists them; no job runs.", "Wakes, monitors and jobs, beside what the checkpoint above lists:")
}

/**
 * The ledger's lines: the queue not done, the subagents now, the wakes and jobs; an empty part says none. What the
 * checkpoint above the note says (`said`) is left to it.
 */
export const ledgerText = (held: Held, subagents: ReadonlyArray<SubagentNow>, said: Said = SAYS_NOTHING): string =>
  [
    LEDGER_HEADING,
    ...queueLines(held.queue, said),
    ...Arr.match(subagents, {
      onEmpty: () => ["Subagents: none running, latched or waiting on you."],
      onNonEmpty: (some) => ["Subagents now:", ...subagentLines(some.map(briefly(said)))],
    }),
    ...wakeLines(held, said),
  ].join("\n")

/** At most this many started units are named when the tables cannot be read: the newest started. */
export const UNITS_NAMED = 8

const earlierOf = (count: number) => {
  if (count === 0) return ""
  return ` and ${count} earlier`
}

/** The status a root is told when the run tables cannot be read: the error, and the units it started steps of. */
export const unreadTables = (error: string, started: ReadonlyArray<string>): string => {
  const newest = started.slice(-UNITS_NAMED)
  return [
    `orchestrate: the run tables could not be read: ${error}.`,
    `The units you started steps of: ${newest.join(", ")}${earlierOf(started.length - newest.length)}.`,
    "Read each one's newest request or findings on the ledger (`orchestrate doc-get`) before you act.",
  ].join("\n")
}
