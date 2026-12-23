// A subagent row: which role works on which unit on which model, how it
// stands and for how long, what it last said or did, and how long ago when
// that was a while; one per subagent of a session family.
//
//   ◐ implementor opus 5.5  Fix money parsing   editing src/money.ts · 1m 12s
//   ◷ verifier    sol 6.1   closure-flake r1    flock gate.lock ./gate.sh · 37m · updated 26m ago
//   ✓ planner     opus 5.5  Plan month padding  3 steps
//   ◇ verifier    sol 6.1   Check the export    pace · opens 14:30 · 2m 10s
//
// The role is the orchestrate step's role noun, as the skill and the agents
// name it: a worker whose call's description says `closure-flake verifier r1`
// reads `verifier` with the unit `closure-flake r1`.
//
// `rows(family, rootSessionID, now)` gives the rows worth showing at `now`;
// `format(row, width)` (line.ts) draws one as a line of coloured segments.
// Everything is read from the family's data: the child session's agent and
// run status, its running shells, its waiting permissions and questions, its
// messages, and the parent's subagent call and stop notice. Whether a row is
// live is the host's live state alone (works.ts, as the dock's count and the
// host's Subagents panel read it): a row whose words would say live while
// that state has nothing of it in flight reads `unknown`, so the dock's rows
// and its count are one answer. The transcript only supplies the words.
// Nothing is guessed: a stopped row with no evidence of how it ended reads
// `idle`.
//
// Working and waiting are told apart so a row says whether anything moves:
// - working: its turn runs and it generates or runs a call that works;
// - waiting: its turn runs a call that only waits (a sleep or poll loop, or a
//   shell call whose description says it waits; shell.ts), or its turn ended
//   while a shell it started still runs (the host's shell registry lists it)
//   or a subagent under it works. The host wakes it when that work stops, and
//   only then hands its answer back, so it is not done. A shell the registry
//   no longer lists has stopped, stop notice or not.
// - latched: a held start (orchestrate's pace or the Sabbath) kept as a wake
//   of its parent's: its child is made and not yet prompted, and starts by
//   itself when the latch opens. Its row says what holds it and when it
//   opens, timed since it latched. A cancelled latch reads cancelled, a
//   failed one failed.
// The time is how long it has been in that state, not since it started.
import { dateFormat } from "./date-format.ts"
import { isStep } from "@dotfiles/opencode-orchestrate/described"
import { canonical, firstSentence, lastHeard, lastSentence, liveCall, once, running, runningUpdate, sayings, waiting, waits } from "./activity.ts"
import { unwrap } from "./envelope.ts"
import type { Call, Family, Latch, Lifecycle, Message, Session, StepShown } from "./family.ts"
import { modelName, type ModelName } from "./model.ts"
import { fields, is } from "./same.ts"
import { label } from "./shell.ts"
import { answered, childrenOf, waitingForWake, worksNow, type Answered } from "./works.ts"

/**
 * How a subagent stands. `working`, `waiting` and `latched` are live (see
 * above), `blocked` waits on the owner; `idle` is a stopped one whose end the
 * data does not say.
 */
export type State = "working" | "waiting" | "blocked" | "latched" | "done" | "failed" | "cancelled" | "idle" | "unknown"

/** The states a row stays in view for, timed. A latched row is queued work, so it counts as live. */
export function live(state: State): boolean {
  switch (state) {
    case "working":
    case "waiting":
    case "blocked":
    case "latched": return true
    case "done":
    case "failed":
    case "cancelled":
    case "idle":
    case "unknown": return false
  }
  return state satisfies never
}

/** The colour family a role draws in: the orchestrate roles each have one, other agents share one. */
export type Tone = "planner" | "implementor" | "verifier" | "worker" | "general" | "other"

export type Row = {
  /** The subagent's session. */
  readonly id: string
  /** 0 for a child of the root, 1 for its child, and so on. */
  readonly depth: number
  /**
   * The orchestrate step it runs, else its agent: the child session's agent
   * (planner, implementor, verifier, worker, general, or another agent), or,
   * for a worker or general child whose call's description names a step in
   * the skill's form (`<role> <unit> r<N>`, `<unit> <role>[ rN]`), that role.
   */
  readonly role: string
  readonly tone: Tone
  /** The model it runs on, by its short name (model.ts), when the data says. */
  readonly model?: ModelName
  /** The id of that model as its session says it, with `:effort` when the session names one (`claude-fable-5-2:medium`). */
  readonly modelID?: string
  /**
   * What the parent called the work: the subagent call's description, without
   * the role word when it names the row's role, else the child's title.
   */
  readonly unit: string
  readonly state: State
  /** One short sentence of what it is doing now, or how it ended. */
  readonly update: string
  /** While live: when it entered its state. */
  readonly since?: number
  /** While live: when it last wrote or did anything, if the data says. */
  readonly heard?: number
  /** Once it stopped: when, if the data says. */
  readonly ended?: number
  /** While live: how long it has been in its state at the `now` the rows were read at, in ms. */
  readonly elapsed?: number
  /** While live: how long since it last wrote or did anything at that `now`, in ms. */
  readonly quiet?: number
  /** The session it runs under: the root, or the subagent that started it. */
  readonly parent?: string
  /** While waiting, blocked or latched: what it waits on, as the data records it. */
  readonly wait?: Wait
}

/**
 * What a live row that does not work waits on: a hold (`held`: what holds it, the rate limit, the Sabbath, an agy quota,
 * a sign-in, and `until` when it opens, if a time opens it), its own shell, a subagent under it (by its session, when
 * the data names it), the owner (a question by its title, or a permission), or the host (a wake, a recovery, an
 * undetermined end).
 */
export type Wait =
  | { readonly on: "held"; readonly what: string; readonly until?: number }
  | { readonly on: "shell" }
  | { readonly on: "child"; readonly id: string }
  | { readonly on: "you"; readonly what: string }
  | { readonly on: "host" }

/** A hold as a row carries it: what holds it and, when a time opens it, that time. */
export type Held = Extract<Wait, { readonly on: "held" }>

/** A hold the acp-agent plugin gave an agy start: its reasons name agy. */
const AGY = /\bagy\b/

/** The first clause of `text`, stopping at a stop, colon or parenthetical outside parentheses. */
const firstClause = (text: string): string => {
  let depth = 0
  for (let at = 0; at < text.length; at++) {
    const ch = text[at]!
    if (ch === "(") {
      if (depth === 0 && at > 0 && text.slice(0, at).trim() !== "") return text.slice(0, at).trim()
      depth += 1
    } else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (depth === 0) {
      if (ch === ";" || ch === ":") return text.slice(0, at).trim()
      if (ch === "." && (at + 1 === text.length || /\s/u.test(text[at + 1]!))) return text.slice(0, at).trim()
    }
  }
  return text.trim()
}

/** The cause a hold's recorded reason names, in the few words a row shows (the same rule as decider/hold-reason.ts). */
const holdCause = (reason: string): string => {
  let text = reason.trim()
  for (let pass = 0; pass < 3; pass++) {
    const before = text
    text = text
      .replace(/^dotfiles-opencode\.pool:\s*/i, "")
      .replace(/^held by the pool until .*?: not an error of the task; retry at or after that time\.\s*/i, "")
      .replace(/^the request is held:\s*/i, "")
    if (text === before) break
  }
  const allHeld = /^all pool accounts are held:\s*(.+)$/i.exec(text)
  let lead = text
  if (allHeld) lead = allHeld[1]!
  const clause = firstClause(lead)
  if (clause === "") return reason
  return clause
}

/** The code of a start the fleet's launch agreement holds, and its words: `fleet-unavailable: workbox` (as decider/hold-reason.ts). */
const FLEET_UNAVAILABLE = "fleet-unavailable"
const fleetWords = (reason: string): string => `${FLEET_UNAVAILABLE}: ${reason.replace(/^launch agreement unavailable: /, "")}`

/**
 * A latch's hold as a row carries it: `sign-in` when only a new sign-in clears it (no time), else what holds it and the
 * time it opens (`until`). An agy start keeps its own words, up to the first stop, with a time only for a quota or pace.
 */
export function heldWait(latch: Latch): Held {
  const until = { on: "held" as const, until: latch.opensAt }
  if (latch.hold === "sabbath" || /\bSabbath\b/.test(latch.reason)) return { ...until, what: "Sabbath" }
  // No time opens it, only the silent peer: its words name the peer, and carry no time left.
  if (latch.reasonCode === FLEET_UNAVAILABLE) return { on: "held", what: fleetWords(latch.reason) }
  if (/sign.?in|no logins/i.test(latch.reason)) return { on: "held", what: "sign-in" }
  if (AGY.test(latch.reason)) {
    const words = latch.reason.split(/[;:.](?:\s|$)/)[0] ?? latch.reason
    if (/quota|pace/.test(words)) return { ...until, what: words }
    return { on: "held", what: words }
  }
  return { ...until, what: holdCause(latch.reason) }
}

/**
 * A latch's hold in a few words with the clock time it opens: `rate limit until 14:20`, `Sabbath until Sat 17:12`
 * (its weekday only when it opens on another day than it latched), `sign-in` with no time. The words for a reader
 * that is not a ticking row; the dock's rows say how long is left instead (mods/prime/held.ts).
 */
export function heldOf(latch: Latch, timeZone?: string): string {
  const held = heldWait(latch)
  const sameDay = day(latch.opensAt, timeZone) === day(latch.at, timeZone)
  const until = ["until", weekday(latch.opensAt, timeZone), clock(latch.opensAt, timeZone)].filter((_, at) => at !== 1 || !sameDay).join(" ")
  // The clock words only for a hold a time opens (`until` set to the latch's `opensAt`).
  return [held.what, until].filter((_, at) => at === 0 || "until" in held).join(" ")
}

/** What its first background work makes it wait on: its shell, a subagent under it, else the host's wake. */
const waitOf = (pendings: ReadonlyArray<Pending>): Wait => {
  for (const pending of pendings) {
    if (pending.child === "") return { on: "shell" }
    return { on: "child", id: pending.child }
  }
  return { on: "host" }
}

/** The subagent under it that its continuing turn waits on, the first that works; "" when the data names none. */
const childWaited = (pendings: ReadonlyArray<Pending>): Wait => {
  for (const pending of pendings) if (pending.child !== "") return { on: "child", id: pending.child }
  return { on: "child", id: "" }
}

/** What a continuing turn waits on, as the host says: its shell, a subagent under it, else the host's wake. */
const continuing = (waitingOn: Lifecycle["waitingOn"], pendings: () => ReadonlyArray<Pending>): Wait => {
  if (waitingOn === "Shell") return { on: "shell" }
  if (waitingOn === "Child") return childWaited(pendings())
  return { on: "host" }
}

/** What the owner is asked, by what the host says the row is blocked on: its question's title, its permission, else that word. */
const ownersAsk = (session: Session, waitingOn: Lifecycle["waitingOn"]): string => {
  const asks = [...session.questions.filter(() => waitingOn === "question"), ...session.permissions.filter(() => waitingOn === "permission").map((each) => `permission ${each}`)]
  for (const ask of asks) return ask
  return waitingOn
}

const TONES: ReadonlyArray<Tone> = ["planner", "implementor", "verifier", "worker", "general"]

export function tone(role: string): Tone {
  return TONES.find((known) => known === role) ?? "other"
}

/**
 * Every subagent under `rootSessionID` in the order they started, depth first
 * (the order the Prime transcript's `Started` rows list them), siblings by
 * creation time. The root itself is not a subagent.
 */
export function order(family: Family, rootSessionID: string): ReadonlyArray<{ readonly session: Session; readonly depth: number }> {
  const children = childrenOf(family.sessions.toSorted((a, b) => a.time.created - b.time.created))
  const walk = (id: string, path: ReadonlySet<string>, depth: number): Array<{ readonly session: Session; readonly depth: number }> =>
    (children.get(id) ?? []).flatMap((session) =>
      path.has(session.id) ? [] : [{ session, depth }, ...walk(session.id, new Set([...path, session.id]), depth + 1)],
    )
  return walk(rootSessionID, new Set([rootSessionID]), 0)
}

/** The calls a message's step made in order, each with the step's call that made it: itself, or the kernel cell it ran in. */
const callsOf = (message: Message): ReadonlyArray<{ readonly call: Call; readonly by: Call }> => {
  if (message.type !== "assistant") return []
  return message.parts.flatMap((part) => {
    if (part.type !== "call") return []
    return [part, ...(part.calls ?? [])].map((call) => ({ call, by: part }))
  })
}

type Launch = { readonly call?: Call; readonly notice?: Extract<Message, { type: "notice" }> }

/** Each child's launch in a parent's messages (its own call or a kernel cell's), by child id: read once per messages list, not once per child. */
const launches = once((parent: ReadonlyArray<Message>): ReadonlyMap<string, Launch> => {
  const by = new Map<string, { call?: Call; notice?: Extract<Message, { type: "notice" }> }>()
  const of = (child: string) => {
    let found = by.get(child)
    if (found === undefined) {
      found = {}
      by.set(child, found)
    }
    return found
  }
  for (const message of parent) {
    for (const { call } of callsOf(message)) {
      const child = canonical(call.tool) === "subagent" ? call.metadata.sessionID : undefined
      // The newest call wins: a reused child works on its latest description.
      if (typeof child === "string") of(child).call = call
    }
    if (message.type === "notice") of(message.childID).notice = message
  }
  return by
})

/** The parent's newest subagent call that runs `child`, and the parent's stop notice for it. */
const launch = (parent: ReadonlyArray<Message>, child: string): Launch => launches(parent).get(child) ?? {}

/** The children one message names: its subagent calls' and its stop notice's. */
const childrenNamed = once((message: Message): ReadonlyArray<string> => [...launches([message]).keys()])

/** The children whose launch in a parent's messages is another in `next` than in `was`, read from the messages that changed. */
export function launchesChanged(was: ReadonlyArray<Message>, next: ReadonlyArray<Message>): ReadonlySet<string> {
  const changed = new Set<string>()
  if (was === next) return changed
  const [before, after] = [launches(was), launches(next)]
  for (let at = 0; at < Math.max(was.length, next.length); at++) {
    if (was[at] === next[at]) continue
    for (const child of [was[at], next[at]].flatMap((message) => (message && childrenNamed(message)) || []))
      if (before.get(child)?.call !== after.get(child)?.call || before.get(child)?.notice !== after.get(child)?.notice) changed.add(child)
  }
  return changed
}

/** The agent its newest step that names one ran as. */
function stepAgent(messages: ReadonlyArray<Message>): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.type === "assistant" && message.agent) return message.agent
  }
  return undefined
}

/** How many assistant steps it took. */
const stepCount = once((messages: ReadonlyArray<Message>) => messages.filter((message) => message.type === "assistant").length)

/** The short reason a failure gives: the first sentence of its message, past the host's envelope and prefix. */
function reason(text: string): string {
  const body = unwrap(text, "subagent").trim()
  return firstSentence(body.split("\n")[0] ?? "").replace(/^Subagent failed( \(sessionID: [^)]*\))?:?\s*/, "")
}

const firstLine = (value: unknown) => (typeof value === "string" ? value.split("\n")[0]?.trim() || undefined : undefined)

/**
 * One piece of background work a session still waits on: what it is, the subagent's session ("" for a shell), and the
 * step's call that started it (a kernel cell for its own calls).
 */
type Pending = { readonly what: string; readonly by?: Call; readonly child: string }

/**
 * The calls of its steps that may have started background work, in order: a
 * completed shell call that names its shell, or a completed subagent call that
 * names its session, each with the step's call that made it (a kernel cell
 * for its own calls). Read once per messages list.
 */
const backgroundCalls = once((messages: ReadonlyArray<Message>): ReadonlyArray<{ readonly call: Call; readonly by: Call }> => {
  const out: Array<{ readonly call: Call; readonly by: Call }> = []
  for (const message of messages) {
    for (const { call, by } of callsOf(message)) {
      if (call.status !== "completed") continue
      const tool = canonical(call.tool)
      const named = tool === "shell" ? call.metadata.shellID : tool === "subagent" ? call.metadata.sessionID : undefined
      if (typeof named === "string") out.push({ call, by })
    }
  }
  return out
})

/**
 * What a waiting session waits on, in the order it started it: each shell
 * the host's registry still lists as running for it, by its call's
 * description or in a few words (shell.ts), and each subagent under it that
 * works now, by its call's description. The transcript only names the work;
 * the host says whether it still runs. A running shell no call names (the
 * call's record lost) reads by the registry's own words; a working child no
 * call names, by its title.
 */
function pendingWork(session: Session, atWork: ReadonlyArray<Session>): ReadonlyArray<Pending> {
  const shells = new Map(session.shells.map((shell) => [shell.id, shell]))
  const busy = new Map(atWork.map((child) => [child.id, child]))
  const named = new Set<string>()
  const of = (call: Call): Omit<Pending, "by"> | undefined => {
    if (call.status !== "completed") return undefined
    const tool = canonical(call.tool)
    const shell = call.metadata.shellID
    if (tool === "shell" && typeof shell === "string" && shells.has(shell) && !named.has(shell)) {
      named.add(shell)
      return { what: label(call.input) || "a shell command", child: "" }
    }
    const child = call.metadata.sessionID
    if (tool === "subagent" && typeof child === "string" && busy.has(child) && !named.has(child)) {
      named.add(child)
      return { what: firstLine(call.input.description) ?? firstLine(call.input.agent) ?? "a subagent", child }
    }
    return undefined
  }
  const called = backgroundCalls(session.messages).flatMap(({ call, by }): Pending[] => {
    const found = of(call)
    return found === undefined ? [] : [{ ...found, by }]
  })
  const unnamed: ReadonlyArray<Pending> = [
    ...session.shells.flatMap((shell) =>
      named.has(shell.id) ? [] : [{ what: label({ command: shell.command, description: shell.description }) || "a shell command", child: "" }],
    ),
    ...[...busy.values()].flatMap((child) => (named.has(child.id) ? [] : [{ what: firstLine(child.title) ?? "a subagent", child: child.id }])),
  ]
  return [...called, ...unnamed]
}

type Ending = { readonly state: State; readonly at?: number; readonly why?: string }

const when = (at: number | undefined) => (at === undefined ? {} : { at })

/** Only the host session's outcome can supply a coarse end, never a notice or a launch tool reply. */
function ending(session: Session, found: ReturnType<typeof launch>): Ending {
  if (session.execution?.kind === "failed") return { state: "failed", at: session.execution.at }
  if (session.outcome === "succeeded") return { state: "done", ...when(session.time.idle) }
  if (session.outcome === "failed") return { state: "failed", ...when(session.time.idle) }
  if (session.outcome === "interrupted") return { state: "cancelled", ...when(session.time.idle) }
  // The owner's answer was not read (works.ts `answered`) and the session row records no outcome: no evidence of an end.
  if (session.lifecycle) return { state: "unknown" }
  return { state: "idle", ...when(session.time.updated), why: diagnosis(found) }
}

const diagnosis = ({ call, notice }: Launch): string => {
  if (notice?.state === "error") return reason(notice.text)
  if (call?.status === "error" && call.error) return reason(call.error)
  return ""
}

const continuationUpdate = (update: string, failed: boolean): string => {
  if (!failed) return update
  if (update === "") return "Step ended in error; work continues"
  return `Step ended in error; work continues: ${update}`
}

const waitingText = (session: Session, pendings: ReadonlyArray<Pending>): string => {
  if (pendings.length === 0 && waitingForWake(session)) return "awaiting host wake"
  return waitingUpdate(session.messages, pendings)
}

/** When a running turn last started working: its start, or the end of the latest wait call it ran since. */
function workingSince(messages: ReadonlyArray<Message>, busy: number): number {
  return Math.max(busy, waitEnd(messages))
}

/** When its latest ended wait call ended; -Infinity when none did. Read once per messages list. */
const waitEnd = once((messages: ReadonlyArray<Message>): number => {
  let end = -Infinity
  for (const message of messages)
    if (message.type === "assistant")
      for (const part of message.parts)
        if (part.type === "call" && !running(part) && waits(part) && part.completed !== undefined) end = Math.max(end, part.completed)
  return end
})

/**
 * What a subagent whose turn ended says while it waits: the latest sentence
 * it wrote after starting the work it waits on, else that work (`bun test`,
 * `Check the parser +1`), else its latest sentence.
 */
function waitingUpdate(messages: ReadonlyArray<Message>, pendings: ReadonlyArray<Pending>): string {
  const all = sayings(messages)
  const sentence = lastSentence(all)
  const started = Math.max(-1, ...pendings.map((item) => (item.by === undefined ? -1 : all.findIndex((said) => said.type === "call" && said.call === item.by))))
  const first = pendings[0]
  if (sentence?.type === "sentence" && (first === undefined || sentence.index > started)) return sentence.text
  if (first === undefined) return ""
  return `${first.what}${pendings.length > 1 ? ` +${pendings.length - 1}` : ""}`
}

const clockIn = dateFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
const dayIn = dateFormat("en-US", { weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" })
const weekdayIn = dateFormat("en-US", { weekday: "short" })

/** A clock time, `14:30`, in `timeZone` (the host's own by default). */
const clock = (ms: number, timeZone: string | undefined) => clockIn(timeZone).format(ms)
const day = (ms: number, timeZone: string | undefined) => dayIn(timeZone).format(ms)
const weekday = (ms: number, timeZone: string | undefined) => weekdayIn(timeZone).format(ms)

/**
 * What a latched row says: what holds it and when it opens, `pace · opens
 * 14:30`, or with its weekday when it opens on another day than it latched,
 * `Sabbath · opens Sat 18:12`.
 */
/** What holds a latched start, in a word: the Sabbath, agy (the acp-agent plugin's hold), else its hold. */
function holdWord(latch: Latch): string {
  if (latch.hold === "sabbath" || /\bSabbath\b/.test(latch.reason)) return "Sabbath"
  if (AGY.test(latch.reason)) return "agy"
  return latch.hold
}

export function latchUpdate(latch: Latch, timeZone?: string): string {
  if (latch.reasonCode === FLEET_UNAVAILABLE) return fleetWords(latch.reason)
  const what = holdWord(latch)
  const sameDay = day(latch.opensAt, timeZone) === day(latch.at, timeZone)
  return `${what} · opens ${sameDay ? "" : `${weekday(latch.opensAt, timeZone)} `}${clock(latch.opensAt, timeZone)}`
}

const stepLabel = (agent: string, description: string, { role = "", unit, round }: StepShown): string => {
  const named = [role, `${unit} r${round}`].slice(Number(isStep(agent) || !role)).join(" ")
  return [named, description].filter((words) => words !== "").join(" — ")
}

/**
 * The row's role and unit: the agent, and what its call's `step` names,
 * `<unit> r<N>` with the description after it; an agent that is not a role (an
 * agy worker) has the step's role in front. A call with no step is labelled by
 * its description as written.
 */
function roleAndUnit(agent: string, description: string, step: Call["step"]): { readonly role: string; readonly unit?: string } {
  if (step) return { role: agent, unit: stepLabel(agent, description, step) }
  return { role: agent, ...(description ? { unit: description } : {}) }
}

/** A row with its step's words, by the row it was made from: the same row and words are the same object. */
const relabelled = new WeakMap<Row, Row>()

const labelled = (row: Row, unit: string): Row => {
  const last = relabelled.get(row)
  if (last?.unit === unit) return last
  const next = { ...row, unit }
  relabelled.set(row, next)
  return next
}

/** Whether `messages` hold the start of `child` with its step. */
export const startIn = (messages: ReadonlyArray<Message>, child: string): boolean => Boolean(launch(messages, child).call?.step)

/** Whether the messages read of the family's root, which starts every child the ledger has a step for, hold a child's start with its step. */
export function startLoaded(family: Family): (child: string) => boolean {
  const roots = family.sessions.filter((session) => session.id === family.root)
  return (child) => roots.some((root) => startIn(root.messages, child))
}

/**
 * The rows with each child's step from `steps` (by its session) where the messages read do not hold the call that
 * started it: a view opened later loads only the newest ones, and the child's title names no unit.
 */
export function stepped(family: Family, rows: ReadonlyArray<Row>, steps: ReadonlyMap<string, StepShown>): ReadonlyArray<Row> {
  if (steps.size === 0) return rows
  const loaded = startLoaded(family)
  return rows.map((row) => steppedRow(row, steps, loaded))
}

/** One row of `stepped`. */
export function steppedRow(row: Row, steps: ReadonlyMap<string, StepShown>, loaded: (child: string) => boolean): Row {
  const step = steps.get(row.id)
  if (!step || loaded(row.id)) return row
  return labelled(row, stepLabel(row.role, row.unit, step))
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`

/** How rows read times: `timeZone` for a latched row's opening time, the host's own by default. */
export type ReadOptions = { readonly timeZone?: string }

const rowsKept = new WeakMap<Family, Map<string, ReadonlyArray<Row>>>()

/**
 * Every subagent of the family as a row, in `order`, whatever its state. A
 * family is a value, so its rows are worked out once per family, root and
 * time zone, however many views read them.
 */
export function subagents(family: Family, rootSessionID: string, options: ReadOptions = {}): ReadonlyArray<Row> {
  let kept = rowsKept.get(family)
  if (kept === undefined) {
    kept = new Map()
    rowsKept.set(family, kept)
  }
  const key = `${rootSessionID}\n${options.timeZone ?? ""}`
  const hit = kept.get(key)
  if (hit !== undefined) return hit
  const rows = rowsOf(family, rootSessionID, options)
  kept.set(key, rows)
  return rows
}

/**
 * A row whose words say it is live while the host's live state (`worksNow`)
 * has nothing of it in flight: an owner's phase as of an earlier server's
 * observation, or an undetermined end. Its state is not known now, so it
 * reads `unknown` and has no clock; the dock's count and its rows then read
 * one answer.
 */
const atRest = ({ since: _since, heard: _heard, ...row }: Row): Row => ({ ...row, state: "unknown" })

/** What a stopped row is read from besides its session: one that reads the same from the same session is the same row. */
type Read = { readonly depth: number; readonly call: Launch["call"]; readonly notice: Launch["notice"]; readonly works: ReturnType<ReturnType<typeof worksNow>>; readonly timeZone: ReadOptions["timeZone"] }
const sameRead = fields<Read>({ depth: is(), call: is(), notice: is(), works: is(), timeZone: is() })

/** A session's row as last worked out, what it was read from, and whether its words say it stopped. */
type Stood = { readonly read: Read; readonly stopped: boolean; readonly row: Row }
const stood = new WeakMap<Session, Stood>()

type AnyWait = { readonly on: Wait["on"]; readonly what?: string; readonly until?: number; readonly id?: string }
const sameWait = fields<AnyWait>({ on: is(), what: is(), until: is(), id: is() })
const sameModel = fields<ModelName>({ name: is(), version: is(), fast: is() })
/** Whether two rows say the same: a field added to `Row` fails typecheck here until it is compared too. */
export const sameRow = fields<Row>({
  id: is(), depth: is(), role: is(), tone: is(), modelID: is(), unit: is(), state: is(), update: is(),
  since: is(), heard: is(), ended: is(), elapsed: is(), quiet: is(), parent: is(),
  model: (a, b) => a === b || Boolean(a && b && sameModel(a, b)),
  wait: (a, b) => a === b || Boolean(a && b && sameWait(a, b)),
})

/** What a row reads of its family beside its own session. */
export type Around = {
  /** How a session works now. */
  readonly works: ReturnType<typeof worksNow>
  /** The sessions under one that work now, in the family's order. */
  readonly atWork: (id: string) => ReadonlyArray<Session>
  /** A session's messages, none for one the family does not hold. */
  readonly messages: (id: string) => ReadonlyArray<Message>
}

/** The family's rows (`rowIn`), in `order`. */
function rowsOf(family: Family, rootSessionID: string, options: ReadOptions): ReadonlyArray<Row> {
  const works = worksNow(family)
  const byID = new Map(family.sessions.map((session) => [session.id, session]))
  const children = childrenOf(family.sessions)
  const around: Around = {
    works,
    atWork: (id) => (children.get(id) ?? []).filter((child) => works(child.id) !== undefined),
    messages: (id) => byID.get(id)?.messages ?? [],
  }
  return order(family, rootSessionID).map((placed) => rowIn(around, placed, options))
}

/**
 * One subagent's row, kept while nothing it reads changes. A session is one object while it says the same
 * (solid/reader.ts), and a stopped row reads only it and its launch, so a finished subagent's row is worked out once.
 * Any other row is worked out again, and stays the object it was while it says the same.
 */
export function rowIn(around: Around, placed: { readonly session: Session; readonly depth: number }, options: ReadOptions = {}): Row {
  const { session, depth } = placed
  const works = around.works(session.id)
  const found = launch(around.messages(session.parentID ?? ""), session.id)
  const read: Read = { depth, call: found.call, notice: found.notice, works, timeZone: options.timeZone }
  const last = stood.get(session)
  if (last?.stopped && sameRead(last.read, read)) return last.row
  const words = wordedRow(around, placed, found, options)
  const stopped = !live(words.state)
  let row = words
  if (!stopped && !works) row = atRest(words)
  if (last && sameRow(last.row, row)) row = last.row
  stood.set(session, { read, stopped, row })
  return row
}

/** A placed session's row in its own words, before the host's live state settles it (`rowIn`). */
function wordedRow(around: Around, { session, depth }: { readonly session: Session; readonly depth: number }, found: Launch, options: ReadOptions): Row {
  const input = found.call?.input ?? {}
  const described = typeof input.description === "string" ? input.description.trim() : ""
  const agent = session.agent ?? stepAgent(session.messages) ?? (typeof input.agent === "string" ? input.agent : "subagent")
  const { role, unit } = roleAndUnit(agent, described, found.call?.step)
  const model = modelName(session.model)
  const busy = session.time.busy ?? session.time.created
  const heard = lastHeard(session.messages)
  const base = {
    id: session.id,
    depth,
    role,
    tone: tone(role),
    ...(model === undefined ? {} : { model }),
    modelID: session.model,
    unit: unit || session.title || "subagent",
    parent: session.parentID,
  }
  const timed = (since: number) => ({ since, ...(heard === undefined ? {} : { heard }) })
  const pendings = () => pendingWork(session, around.atWork(session.id))
  if (answered(session)) return ownedRow(session, session.lifecycle, base, options, timed, pendings)
  const works = around.works(session.id)
  const permission = session.permissions[0]
  if (permission !== undefined)
    return { ...base, state: "blocked", update: `permission: ${permission}`.trim(), wait: { on: "you", what: `permission ${permission}`.trim() }, ...timed(busy) }
  const question = session.questions[0]
  if (question !== undefined) return { ...base, state: "blocked", update: `question: ${question}`, wait: { on: "you", what: question }, ...timed(busy) }
  if (works === "running") {
    const call = liveCall(session.messages)
    const update = runningUpdate(session.messages)
    if (call && waiting(call)) return { ...base, state: "waiting", update, wait: { on: "shell" }, ...timed(call.started ?? busy) }
    return { ...base, state: "working", update, ...timed(workingSince(session.messages, busy)) }
  }
  // A latched child has never run: its latch says how it stands until it opens.
  const latch = session.latch
  if (works === "latched" && latch !== undefined)
    return { ...base, state: "latched", update: latchUpdate(latch, options.timeZone), wait: heldWait(latch), since: latch.at }
  if (latch !== undefined && session.time.busy === undefined && session.outcome === undefined) {
    if (latch.cancelledAt !== undefined) return { ...base, state: "cancelled", update: "", ended: latch.cancelledAt }
    if (latch.failed !== undefined)
      return { ...base, state: "failed", update: firstSentence(latch.failed), ended: session.time.updated ?? latch.at }
  }
  if (works === "waiting") {
    const pending = pendings()
    const idle = session.time.idle
    const since = idle !== undefined && idle >= busy ? idle : (heard ?? busy)
    const update = waitingText(session, pending)
    return {
      ...base,
      state: "waiting",
      update: continuationUpdate(update, session.outcome === "failed" || session.execution?.kind === "failed"),
      wait: waitOf(pending),
      ...timed(since),
    }
  }
  if (session.execution?.kind === "undetermined") {
    return {
      ...base, state: "waiting", wait: { on: "host" },
      update: "Undetermined: a step failed; its background command ended; the host does not say whether a result is still to be delivered",
      ...timed(session.execution.at),
    }
  }
  const end = ending(session, found)
  const steps = stepCount(session.messages)
  // The symbol says how it ended (line.ts); the words say only what more there is.
  const update = end.state === "done" ? plural(steps, "step") : (end.why || "")
  const row = { ...base, state: end.state, update, ...(end.at === undefined ? {} : { ended: end.at }) }
  if (end.state === "idle" && found.notice) return { ...row, heard: found.notice.at }
  return row
}

/**
 * A row as the owner's answer says it stands (`answered`: from this server's own observation, and knowing). Any
 * other answer is not read: the host's session row says how the session stands instead (wordedRow).
 */
function ownedRow(
  session: Session,
  view: Answered,
  base: Omit<Row, "state" | "update">,
  options: ReadOptions,
  timed: (since: number) => Pick<Row, "since" | "heard">,
  pendings: () => ReadonlyArray<Pending>,
): Row {
  switch (view.kind) {
    case "recovering": return { ...base, state: "waiting", update: "Recovering", wait: { on: "host" }, ...timed(view.at) }
    case "running": return { ...base, state: "working", update: runningUpdate(session.messages), ...timed(view.at) }
    case "blocked":
      return { ...base, state: "blocked", update: `waiting for ${view.waitingOn}`, wait: { on: "you", what: ownersAsk(session, view.waitingOn) }, ...timed(view.at) }
    case "latched": {
      const latch = session.latch
      if (latch)
        return { ...base, state: "latched", update: latchUpdate(latch, options.timeZone), wait: heldWait(latch), ...timed(view.at) }
      return { ...base, state: "latched", update: "Held start", wait: { on: "held", what: "start" }, ...timed(view.at) }
    }
    case "continuing": {
      const label = { Wake: "awaiting host wake", Shell: "shell still running", Child: "child still working", permission: "", question: "", "": "" }
      const what = label[view.waitingOn]
      const words = waitingUpdate(session.messages, []) || what
      return { ...base, state: "waiting", update: continuationUpdate(words, view.diagnostic), wait: continuing(view.waitingOn, pendings), ...timed(view.at) }
    }
    case "undetermined": return {
      ...base, state: "waiting", wait: { on: "host" },
      update: "Undetermined: a step failed; its background command ended; the host does not say whether a result is still to be delivered",
      ...timed(view.at),
    }
    case "done": return { ...base, state: "done", update: plural(stepCount(session.messages), "step"), ended: view.at }
    case "failed":
    case "cancelled": return { ...base, state: view.kind, update: "", ended: view.at }
  }
  return view.kind satisfies never
}

/**
 * The rows worth showing at `now`: exactly the live ones (working, waiting,
 * blocked, latched), the ones the host has work of in flight and the dock
 * counts, each with how long it has been in its state and since it last said
 * anything. A stopped, failed, cancelled, idle or unknown one leaves at the
 * read after it stopped (the transcript says it finished), unless it is
 * `current` (the viewed child), which always has its row, with no clock.
 */
export function visible(all: ReadonlyArray<Row>, now: number, options: { readonly current?: string } = {}): Row[] {
  return all.flatMap((row) => {
    if (live(row.state))
      return [
        {
          ...row,
          ...(row.since === undefined ? {} : { elapsed: Math.max(0, now - row.since) }),
          ...(row.heard === undefined ? {} : { quiet: Math.max(0, now - row.heard) }),
        },
      ]
    if (row.id === options.current) return [row]
    return []
  })
}

/**
 * The subagent rows of `rootSessionID`'s family worth showing at `now`, in
 * the order they started: `visible(subagents(family, root), now, options)`.
 * Split the two to keep the subagents in a memo while a clock moves `now`.
 */
export function rows(
  family: Family,
  rootSessionID: string,
  now: number,
  options: { readonly current?: string } = {},
): Row[] {
  return visible(subagents(family, rootSessionID), now, options)
}
