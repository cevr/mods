// The handle registry's decider (spec laws H1-H12): a `tools.*` call a cut cell left in flight, and a land,
// each a handle of one session that settles once and is told in one letter of that session.
//
// H12 (owner, 2026-12-20: "notified only once all those handles are settled"): the calls one turn's cells leave
// running are one batch, keyed by when that turn started. An idle session is woken once for it, when its last call is
// done (failed, stopped, lost and declined count), by one letter naming every call; at `CAP_MS` after the turn's end a
// batch still running is told once, naming what still runs (not stopped), and those late calls wake the session once
// more, when the last of them is done: at most two wakes a batch. A turn that runs meanwhile takes what settled so far
// (H9), and the batch's later letter names those by id only. A handle opened outside a turn keeps the window (H6).
// H13 (owner's context audit, 2026-12-21): the success of a routine call (a queue update, a message sent) that no cell
// waited on starts no turn. It is kept here, across a restart too, until the session's next request (a turn's start or a
// step), which reads it whether its batch is whole or not: a notice sent before then would start a turn if one ended
// just then, as the host goes on with whatever its inbox holds (a running cell is known routine only by its end, `Settle.routine`: until then a cap names it as any
// other); it joins a letter that wakes for another handle when one is due then. Its failure, its loss and its
// end once a cell waited on it are told as any other handle's.
// H14 (owner, 2026-12-28: an install starts no turn in an idle session): what a restart lost wakes an idle session only
// while its work is open (awaited.ts, `Claim.unawaited`). Elsewhere its letter is a notice, which waits in the session's
// inbox for its next turn. Told with an end that wakes, it joins that letter.
// A running cell (mods/kernel/CELL-OUTLIVES-TURN.md) is a `call` row opened with the line it stands at. `Line` moves it,
// stored before that line runs, so a server that died left a row that names the lines not run. Its row goes once its
// letter is known to have reached the session, or once it is stopped (model: mods/wake/CellRow.tla); a row with no line
// keeps the rules it was opened under, and stays.
// Model: mods/wake/TurnBatch.tla. Every change
// goes through `Handles`: decide is pure and reads time only from its commands, evolve copies what the
// events carry. The registry delivers only its own two kinds; every other kind an agent lists has its own
// deliverer (`DELIVERS`), and the wakes' entries are read here only as a view (`handleOfEntry`).
//
// Held trace for trace to the reference model of the run (kernel-wake `acceptance/reference.ts`).
import type { Decider } from "@dotfiles/decider/decider"
import { Array as Arr, DateTime, Effect, HashMap, HashSet, Match, Option, Order, Result, Schema, Struct, type Types } from "effect"
import type { Letter } from "./message.ts"
import { dueOf, type Entry } from "./wake.ts"

// ── Kinds ──

/** What the registry opens, settles and tells: a `tools.*` call a cut cell left in flight, and a land. Nothing else. */
export const Kind = Schema.Literals(["call", "land"])
export type Kind = typeof Kind.Type

/** Every kind an agent can list, and the ONE component that tells its end (H8). */
export const DELIVERS = {
  call: "registry",
  land: "registry",
  timer: "wakes",
  job: "wakes",
  subagent: "host",
  shell: "host",
  question: "questions",
} as const

/** Kinds whose work lives in its owner's process and dies with it. A land is owed in the store and finished by the next server. */
export const VOLATILE: ReadonlySet<Kind> = new Set<Kind>(["call"])

/** Settles of an idle session that arrive within this of the first one go in one wake (H6). */
export const WINDOW_MS = 2_000

/**
 * How long a turn's batch waits, from the turn's end, for its last call (H12): then its one letter goes with what
 * settled and names each call still running, which is not stopped; those wake the session once more, when the last of
 * them settles. Ten minutes is several times the longest call a
 * turn leaves running in practice (store writes took up to 2 min 40 s), and well inside the kernel's idle kill of a
 * session's worker (30 min), so a stuck call is told while its worker still holds it.
 */
export const CAP_MS = 10 * 60_000
/** How the cap reads in a letter. */
const CAP_WORDS = "10 min"

/**
 * How a handle ended. `lost`: its owner died under it; it may have run and is never run again.
 * `declined`: the owner refused its permission ask; told as a notice, it starts no turn.
 */
export const Disposition = Schema.Literals(["succeeded", "failed", "lost", "declined"])
export type Disposition = typeof Disposition.Type

/** What a settle may say; `started`: the call answered with work still running, which tells its own end (H2, H8). */
export const Outcome = Schema.Literals(["succeeded", "failed", "lost", "declined", "started"])
export type Outcome = typeof Outcome.Type

/** How a letter reaches its session: it joins the running turn, wakes an idle session, or is a notice that starts nothing. */
export const Mode = Schema.Literals(["join", "wake", "notice"])
export type Mode = typeof Mode.Type

// ── A handle ──

/**
 * A process a call's handle started (a shell its tool ran), as found again after a restart: the shell's id, its pid,
 * and the OS's start time of that pid when it was recorded. It is the leader of its own process group, so its pid is
 * its group. A pid whose start time differs is another process, and is never signalled.
 */
export const Process = Schema.Struct({ shell: Schema.String, pid: Schema.Number, start: Schema.String, /** The file its output goes to, which outlives it. */ file: Schema.optionalKey(Schema.String) })
export type Process = typeof Process.Type

/** What a command a restart cut is known to be; `completed` and `error`: it ended by itself, or was ended by a caller. */
export const CommandState = Schema.Literals(["completed", "error", "cancelled", "running", "unknown"])
export type CommandState = typeof CommandState.Type

/**
 * What became of the shell a lost cell waited on, as its letter says it. `Noticed`: the host's own notice of that shell
 * tells it; `state`, `endFollows`: what that notice says of the command, and whether a later one will tell its end, both
 * absent on a host that types neither. `Ended`: the host knows its end and tells it nobody, so the letter does.
 * `Unknown`: no one saw it end; `state`: `cancelled` once its processes are known gone, absent on such a host.
 * `Running`: it had not ended as the letter went, in a turn that started; `shell`: its id, while the host still keeps it.
 * `output`: the last lines it wrote.
 */
export const ShellFate = Schema.TaggedUnion({
  Noticed: { state: Schema.optionalKey(CommandState), endFollows: Schema.optionalKey(Schema.Boolean) },
  Ended: { exit: Schema.optionalKey(Schema.Number), signal: Schema.optionalKey(Schema.String), output: Schema.String },
  Unknown: { state: Schema.optionalKey(CommandState), output: Schema.String },
  Running: { shell: Schema.optionalKey(Schema.String), output: Schema.String },
})
export type ShellFate = typeof ShellFate.Type

/**
 * What became of a lost or cancelled handle's processes: `stopped` (one was still running: TERM to its group, KILL after
 * the grace), `ended` (none was alive), `unconfirmed` (a pid was alive but not provably the one recorded: left alone).
 */
export const Reap = Schema.Literals(["stopped", "ended", "unconfirmed"])
export type Reap = typeof Reap.Type

export const Phase = Schema.TaggedUnion({
  Open: {},
  Settled: { disposition: Disposition, at: Schema.Number },
  /** A letter under `delivery` carries it. `parked`: the host refused it for an archived session; not sent again until the session is back. */
  Claimed: { disposition: Disposition, at: Schema.Number, delivery: Schema.String, mode: Mode, parked: Schema.Boolean },
  Delivered: { disposition: Disposition, at: Schema.Number, delivery: Schema.String, mode: Mode },
  Cancelled: {},
  /** Its call answered with work still running: `to` names that work. Terminal; no letter. */
  Handed: { to: Schema.String },
})
export type Phase = typeof Phase.Type

const OPEN = Phase.cases.Open.make({})
const CANCELLED = Phase.cases.Cancelled.make({})

/** A cap letter: its delivery, when the cap passed, how it reaches the session, whether it was sent or parked, and the batch it named the call from. */
export const Capped = Schema.Struct({
  at: Schema.Number,
  delivery: Schema.String,
  mode: Mode,
  state: Schema.Literals(["owed", "parked", "sent"]),
  from: Schema.String,
})
export type Capped = typeof Capped.Type

/** One handle, as the wake store keeps it beside the entries. */
export const Handle = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  session: Schema.String,
  kind: Kind,
  /** The plugin instance that runs its work: `<server id>/<location>/<epoch>`. Only its owner's end can lose it (H4). */
  owner: Schema.String,
  /** The tool a call ran, as its letter names it. */
  tool: Schema.optionalKey(Schema.String),
  /** A call of a routine tool (mods/kernel/routine.ts), as its opener said, or a cell its end showed to be quiet: its success nobody awaited starts no turn (H13). */
  routine: Schema.optionalKey(Schema.Boolean),
  /** A cell waited on it before it settled: its end wakes the session whatever its tool (H13). */
  awaited: Schema.optionalKey(Schema.Boolean),
  /** What the call ran (a shell's command), and when it started: its letter names both, so a lost call can be checked. */
  note: Schema.optionalKey(Schema.String),
  startedAt: Schema.optionalKey(Schema.Number),
  /** A call: when the turn that left it running started (the session's busy time); the calls of one turn are one batch (H12). */
  turn: Schema.optionalKey(Schema.Number),
  /** When that turn ended: the batch's cap runs from it. */
  ended: Schema.optionalKey(Schema.Number),
  /** Named still running in the cap letter `delivery` at `at`: from then it is in a batch of the late ones, which has no cap. */
  capped: Schema.optionalKey(Capped),
  /** The processes it started that still run under it; cleared when it ends, is handed on, or is reaped. */
  processes: Schema.optionalKey(Schema.Array(Process)),
  /** What its reap found, once it was lost or cancelled with processes. */
  reaped: Schema.optionalKey(Reap),
  /** A running cell's row: the source line of the top-level statement it stands in, stored before that line runs. A row with none is no cell's. */
  line: Schema.optionalKey(Schema.Number),
  /** The cell's last source line. */
  lines: Schema.optionalKey(Schema.Number),
  /** What a cell's end said, from its settle until its letter is known to have reached the session: its row goes with it. A call's value is never stored. */
  value: Schema.optionalKey(Schema.Json),
  /** The call that line waits on, as its letter names it (`tools.slow`). */
  call: Schema.optionalKey(Schema.String),
  /** What the cell set that no save has, by name (mods/kernel/worker/cell-sets.ts); absent, nothing. */
  unsaved: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The host's shell a running cell waits on: a cell lost with its server is told once that shell is over. */
  shell: Schema.optionalKey(Process),
  /** What became of that shell, once the lost cell's letter is let go. */
  fate: Schema.optionalKey(ShellFate),
  phase: Phase,
})
export type Handle = typeof Handle.Type

/**
 * The handles, and which of them each question must look at. A host keeps a handle until its session is deleted, so
 * nearly all of them are at rest: told, handed on or stopped, with nothing left to change. No command and no read walks
 * those; each asks for a group (`groupsOf`) and looks at its members. `put` and `dropped` alone change the handles, and
 * keep the groups and `firstEnded` with them; the maps are persistent, so one change copies a path, not the history.
 */
export interface State {
  readonly handles: HashMap.HashMap<string, Handle>
  /** The ids in each group `groupsOf` names. */
  readonly groups: HashMap.HashMap<string, HashSet.HashSet<string>>
  /** Of each batch (`batchIn`), the first member by id whose turn has ended: the batch's cap runs from that end. */
  readonly firstEnded: HashMap.HashMap<string, string>
  /** Sessions deleted: nothing of theirs is opened, settled into a letter or delivered again. */
  readonly gone: ReadonlySet<string>
}

// ── Commands ──

/** Where a running cell stands, as its opener says it. */
const Place = { line: Schema.optionalKey(Schema.Number), lines: Schema.optionalKey(Schema.Number), call: Schema.optionalKey(Schema.String), unsaved: Schema.optionalKey(Schema.Array(Schema.String)) }

export const Open = Schema.TaggedStruct("Open", { id: Schema.String, session: Schema.String, kind: Kind, owner: Schema.String, tool: Schema.optionalKey(Schema.String), routine: Schema.optionalKey(Schema.Boolean), note: Schema.optionalKey(Schema.String), startedAt: Schema.optionalKey(Schema.Number), turn: Schema.optionalKey(Schema.Number), ...Place })
/** The open cell `id` is about to run line `line`; `call`: what that line waits on. */
export const Line = Schema.TaggedStruct("Line", { id: Schema.String, line: Schema.Number, call: Schema.optionalKey(Schema.String), unsaved: Schema.optionalKey(Schema.Array(Schema.String)) })
/** The end of the open handle `id`; `value`: what a running cell's end says, stored with its row. */
export const Settle = Schema.TaggedStruct("Settle", { id: Schema.String, disposition: Outcome, at: Schema.Number, to: Schema.optionalKey(Schema.String), awaited: Schema.optionalKey(Schema.Boolean), routine: Schema.optionalKey(Schema.Boolean), value: Schema.optionalKey(Schema.Json) })
/** The session's turn ended at `at` (its execution's end): the caps of the batches its turns left start (H12). */
export const End = Schema.TaggedStruct("End", { session: Schema.String, at: Schema.Number })
/** Take every settled, unclaimed handle of the session into one letter under `delivery`; `busy`: a turn of the session runs now (H9). */
export const Claim = Schema.TaggedStruct("Claim", { session: Schema.String, delivery: Schema.String, now: Schema.Number, busy: Schema.Boolean, quiet: Schema.optionalKey(Schema.Boolean), /** A request of the session is about to read its inbox: only then is a letter of quiet ends alone taken (H13). */ reading: Schema.optionalKey(Schema.Boolean), /** What a restart lost that nobody waits on (awaited.ts): told, it starts no turn. */ unawaited: Schema.optionalKey(Schema.Array(Schema.String)) })
/** The host admitted the letter `delivery`. */
export const Deliver = Schema.TaggedStruct("Delivered", { delivery: Schema.String })
/** The host refused the letter `delivery`: its session is archived. */
export const Park = Schema.TaggedStruct("Park", { delivery: Schema.String })
/** The session is back (unarchived, or a new instance starts): its parked letters are owed again, under their ids. */
export const Unpark = Schema.TaggedStruct("Unpark", { session: Schema.String })
export const Cancel = Schema.TaggedStruct("Cancel", { id: Schema.String })
/** H10: the owner stopped the session. Its open handles are cancelled; no letter follows. */
export const Stopped = Schema.TaggedStruct("Stopped", { session: Schema.String })
/** The instance `owner` is over: its volatile work is gone. No other owner's is touched (H4). */
export const Retired = Schema.TaggedStruct("Retired", { owner: Schema.String, at: Schema.Number })
export const Forget = Schema.TaggedStruct("Forget", { session: Schema.String })
/** A process the open call `id` started: recorded, so its end or its reap can find it. */
export const Track = Schema.TaggedStruct("Track", { id: Schema.String, process: Process })
/** The shell the running cell `id` waits on; none once its call answered, or once a lost cell's shell ended (`fate`: what became of it). */
export const Await = Schema.TaggedStruct("Await", { id: Schema.String, shell: Schema.optionalKey(Process), fate: Schema.optionalKey(ShellFate) })
/** The reap of a lost or cancelled handle's processes found `outcome`. */
export const Reaping = Schema.TaggedStruct("Reaping", { id: Schema.String, outcome: Reap })

export type Command =
  | typeof Open.Type
  | typeof Line.Type
  | typeof Settle.Type
  | typeof End.Type
  | typeof Claim.Type
  | typeof Deliver.Type
  | typeof Park.Type
  | typeof Unpark.Type
  | typeof Cancel.Type
  | typeof Stopped.Type
  | typeof Retired.Type
  | typeof Forget.Type
  | typeof Track.Type
  | typeof Await.Type
  | typeof Reaping.Type

// ── Events ──

export const Opened = Schema.TaggedStruct("Opened", { id: Schema.String, session: Schema.String, kind: Kind, owner: Schema.String, tool: Schema.optionalKey(Schema.String), routine: Schema.optionalKey(Schema.Boolean), note: Schema.optionalKey(Schema.String), startedAt: Schema.optionalKey(Schema.Number), turn: Schema.optionalKey(Schema.Number), ...Place })
export const Lined = Schema.TaggedStruct("Lined", { id: Schema.String, line: Schema.Number, call: Schema.optionalKey(Schema.String), unsaved: Schema.optionalKey(Schema.Array(Schema.String)) })
export const Settled = Schema.TaggedStruct("Settled", { id: Schema.String, disposition: Disposition, at: Schema.Number, awaited: Schema.optionalKey(Schema.Boolean), routine: Schema.optionalKey(Schema.Boolean), value: Schema.optionalKey(Schema.Json) })
export const TurnEnded = Schema.TaggedStruct("TurnEnded", { ids: Schema.Array(Schema.String), at: Schema.Number })
/** The open calls `ids` were named still running in the cap letter `delivery`. */
export const CapPassed = Schema.TaggedStruct("CapPassed", { ids: Schema.Array(Schema.String), delivery: Schema.String, mode: Mode, at: Schema.Number })
export const Claimed = Schema.TaggedStruct("Claimed", { ids: Schema.Array(Schema.String), delivery: Schema.String, mode: Mode })
export const LetterDelivered = Schema.TaggedStruct("LetterDelivered", { delivery: Schema.String })
export const LetterParked = Schema.TaggedStruct("LetterParked", { delivery: Schema.String })
export const LettersUnparked = Schema.TaggedStruct("LettersUnparked", { session: Schema.String })
export const Cancelled = Schema.TaggedStruct("Cancelled", { id: Schema.String })
export const Handed = Schema.TaggedStruct("Handed", { id: Schema.String, to: Schema.String })
export const Forgotten = Schema.TaggedStruct("Forgotten", { session: Schema.String })
export const Tracked = Schema.TaggedStruct("Tracked", { id: Schema.String, process: Process })
export const Awaited = Schema.TaggedStruct("Awaited", { id: Schema.String, shell: Schema.optionalKey(Process), fate: Schema.optionalKey(ShellFate) })
export const Reaped = Schema.TaggedStruct("Reaped", { id: Schema.String, outcome: Reap })

export type Event =
  | typeof Opened.Type
  | typeof Lined.Type
  | typeof Settled.Type
  | typeof TurnEnded.Type
  | typeof CapPassed.Type
  | typeof Claimed.Type
  | typeof LetterDelivered.Type
  | typeof LetterParked.Type
  | typeof LettersUnparked.Type
  | typeof Cancelled.Type
  | typeof Handed.Type
  | typeof Forgotten.Type
  | typeof Tracked.Type
  | typeof Awaited.Type
  | typeof Reaped.Type

// ── Deciding ──

const sorted = (ids: Iterable<string>): ReadonlyArray<string> => Arr.sort(Arr.fromIterable(ids), Order.String)
const all = (state: State): ReadonlyArray<Handle> => HashMap.toValues(state.handles)
const find = (state: State, id: string): Option.Option<Handle> => HashMap.get(state.handles, id)
const isOpen = (handle: Handle) => handle.phase._tag === "Open"
const processesOf = (handle: Handle): ReadonlyArray<Process> => Option.getOrElse(Option.fromNullishOr(handle.processes), () => [])

/** Whether the handle's processes are owed a reap: it was lost or cancelled while it still held some. Its letter waits for it. */
const owesReap = (handle: Handle) =>
  processesOf(handle).length > 0 && (handle.phase._tag === "Cancelled" || (handle.phase._tag === "Settled" && handle.phase.disposition === "lost"))

// ── The groups ──

/** The batch a call is in: the turn that left it running, then the cap that named it still running. None: no batch (H6). */
const batchOf = (handle: Handle): Option.Option<string> =>
  Option.map(Option.filter(Option.fromNullishOr(handle.turn), () => handle.kind === "call"), (turn) =>
    Option.match(Option.fromNullishOr(handle.capped), { onNone: () => `${turn}`, onSome: (capped) => `${turn}@${capped.at}` }),
  )

/** A session's batch by its key (`batchOf`), among every session's. */
const batchIn = (session: string, key: string) => `batch ${session} ${key}`

/** Every handle something is still owed of, and the handles owed a reap, over every session. */
const LIVE = "live"
const REAP = "reap"
const liveIn = (session: string) => `live ${session}`
const everyIn = (session: string) => `session ${session}`
/** The calls of a session whose turn has not ended yet. */
const unendedIn = (session: string) => `unended ${session}`
/** The open volatile handles of an owner. */
const openBy = (owner: string) => `owner ${owner}`
/** The handles a letter tells and is not known to have reached its session with, and those it named still running. */
const letterBy = (delivery: string) => `letter ${delivery}`

/** Whether anything is still owed of the handle: its end, its letter, its reap or its cap's letter. Any other is at rest. */
const isLive = (handle: Handle) =>
  isOpen(handle) || handle.phase._tag === "Settled" || handle.phase._tag === "Claimed" || owesReap(handle) || Option.exists(Option.fromNullishOr(handle.capped), (capped) => capped.state !== "sent")

/** Whether the row is a running cell's: it was opened with a line. */
export const isCell = (handle: Handle) => Option.isSome(Option.fromNullishOr(handle.line))

/** Whether the lost cell's letter waits for the end of the shell it waited on. */
const waitsForShell = (handle: Handle) =>
  isCell(handle) && Option.isSome(Option.fromNullishOr(handle.shell)) && handle.phase._tag === "Settled" && handle.phase.disposition === "lost"

/** Whether the row goes: a cell's, once nothing is owed of it (its letter reached the session, or it was stopped). No other row does. */
const isOver = (handle: Handle) => isCell(handle) && !isLive(handle)

/** The groups the handle is in: all that is asked of many handles at once is asked of one of these. */
const groupsOf = (handle: Handle): ReadonlyArray<string> => {
  const groups = [everyIn(handle.session)]
  if (isLive(handle)) groups.push(LIVE, liveIn(handle.session))
  if (owesReap(handle)) groups.push(REAP)
  if (isOpen(handle) && VOLATILE.has(handle.kind)) groups.push(openBy(handle.owner))
  if (handle.phase._tag === "Claimed") groups.push(letterBy(handle.phase.delivery))
  for (const capped of Option.toArray(Option.fromNullishOr(handle.capped))) groups.push(letterBy(capped.delivery))
  for (const key of Option.toArray(batchOf(handle))) {
    groups.push(batchIn(handle.session, key))
    if (Option.isNone(Option.fromNullishOr(handle.ended))) groups.push(unendedIn(handle.session))
  }
  return Arr.dedupe(groups)
}

const idsIn = (groups: State["groups"], group: string): HashSet.HashSet<string> => Option.getOrElse(HashMap.get(groups, group), () => HashSet.empty<string>())

/** The handles of `group`, by id. */
const inGroup = (state: State, group: string): ReadonlyArray<Handle> => sorted(idsIn(state.groups, group)).flatMap((id) => Option.toArray(find(state, id)))

const joined = (groups: State["groups"], group: string, id: string) => HashMap.set(groups, group, HashSet.add(idsIn(groups, group), id))

const left = (groups: State["groups"], group: string, id: string) => {
  const rest = HashSet.remove(idsIn(groups, group), id)
  if (HashSet.size(rest) === 0) return HashMap.remove(groups, group)
  return HashMap.set(groups, group, rest)
}

const hasEnded = (handle: Handle) => Option.isSome(Option.fromNullishOr(handle.ended))
const batchGroupOf = (handle: Handle) => Option.map(batchOf(handle), (key) => batchIn(handle.session, key))

/** `firstEnded` with `handle` counted in its batch. */
const endedWith = (firstEnded: State["firstEnded"], handle: Handle): State["firstEnded"] =>
  Option.match(Option.filter(batchGroupOf(handle), () => hasEnded(handle)), {
    onNone: () => firstEnded,
    onSome: (batch) => {
      if (Option.exists(HashMap.get(firstEnded, batch), (first) => first <= handle.id)) return firstEnded
      return HashMap.set(firstEnded, batch, handle.id)
    },
  })

/** `state`, whose `batch` the handle `id` just left, with the batch's first ended member found again when it was that one. */
const endedWithout = (state: State, batch: string, id: string): State => {
  if (!Option.contains(HashMap.get(state.firstEnded, batch), id)) return state
  return {
    ...state,
    firstEnded: Option.match(Arr.findFirst(inGroup(state, batch), hasEnded), {
      onNone: () => HashMap.remove(state.firstEnded, batch),
      onSome: (next) => HashMap.set(state.firstEnded, batch, next.id),
    }),
  }
}

/** The state with `handle` in place of the one it has by that id. */
export const put = (state: State, handle: Handle): State => {
  const before = find(state, handle.id)
  if (Option.exists(before, (each) => each === handle)) return state
  const from = Option.match(before, { onNone: (): ReadonlyArray<string> => [], onSome: groupsOf })
  const to = groupsOf(handle)
  let groups = state.groups
  for (const group of from) if (!to.includes(group)) groups = left(groups, group, handle.id)
  for (const group of to) if (!from.includes(group)) groups = joined(groups, group, handle.id)
  const next: State = { handles: HashMap.set(state.handles, handle.id, handle), groups, firstEnded: endedWith(state.firstEnded, handle), gone: state.gone }
  return Option.match(Option.filter(Option.flatMap(before, batchGroupOf), (batch) => !to.includes(batch)), { onNone: () => next, onSome: (batch) => endedWithout(next, batch, handle.id) })
}

/** The state without the handle `id`. */
export const dropped = (state: State, id: string): State =>
  Option.match(find(state, id), {
    onNone: () => state,
    onSome: (handle) => {
      const groups = groupsOf(handle).reduce((all, group) => left(all, group, id), state.groups)
      const next: State = { ...state, handles: HashMap.remove(state.handles, id), groups }
      return Option.match(batchGroupOf(handle), { onNone: () => next, onSome: (batch) => endedWithout(next, batch, id) })
    },
  })

/** A session's settled handles, each with its settle; a lost one waits until its processes are reaped, or the shell its cell waited on ended. */
const settledOf = (state: State, session: string) =>
  Arr.flatMap(inGroup(state, liveIn(session)), (handle) =>
    Option.match(Option.filter(settledPhase(handle), () => !owesReap(handle) && !waitsForShell(handle)), { onNone: () => [], onSome: (phase) => [{ id: handle.id, phase }] }),
  )

/** The session's calls lost and not told yet. */
export const lossesOf = (state: State, session: string): ReadonlyArray<Handle> =>
  named(state, settledOf(state, session).filter((each) => each.phase.disposition === "lost").map((each) => each.id))

/** Whether any handle is claimed under `delivery` and `also` holds of its phase. */
const anyClaimed = (state: State, delivery: string, also: (phase: typeof Phase.cases.Claimed.Type) => boolean) =>
  inGroup(state, letterBy(delivery)).some((handle) => handle.phase._tag === "Claimed" && handle.phase.delivery === delivery && also(handle.phase))

/** Whether any handle is named still running under `delivery` and `also` holds of that cap. */
const anyCapped = (state: State, delivery: string, also: (capped: Capped) => boolean) =>
  inGroup(state, letterBy(delivery)).some((handle) => Option.exists(Option.fromNullishOr(handle.capped), (capped) => capped.delivery === delivery && also(capped)))

/** `event` when `holds`, else nothing. */
const when = (holds: boolean, event: Event): ReadonlyArray<Event> => {
  if (holds) return [event]
  return []
}

const settle = (state: State, command: typeof Settle.Type): ReadonlyArray<Event> =>
  Option.match(Option.filter(find(state, command.id), isOpen), {
    // H3: the first settle wins; a second signal of the same end records nothing.
    onNone: () => [],
    onSome: (handle): ReadonlyArray<Event> => {
      // Only a call can answer with work still running; a land's end is its own.
      if (command.disposition === "started") return when(handle.kind === "call", Handed.make({ id: command.id, to: command.to ?? "" }))
      // Only a success is routine, and an end that is not says nothing of how the row was opened.
      const quiet = command.routine === true && command.disposition === "succeeded"
      return [Settled.make({ id: command.id, disposition: command.disposition, at: command.at, ...Struct.pick(command, ["awaited", ...Arr.filter(["routine" as const], () => quiet), ...Arr.filter(["value" as const], () => isCell(handle))]) })]
    },
  })

// ── Batches (H12) ──

/** Whether the handle is done for its batch: settled (its reap done), stopped or handed on. */
const done = (handle: Handle) => !isOpen(handle) && !owesReap(handle)

/** A batch something is owed of: its members at rest are done and told, so what is due is its live ones' alone. */
interface Batch {
  /** Its group (`batchIn`). */
  readonly id: string
  readonly members: ReadonlyArray<Handle>
}

/**
 * When a batch's cap passes: its turn's end plus the cap; none while the turn runs. The late ones a cap named still
 * running have no cap: they wake the session once more, when the last of them settles, or never (owner, 2026-12-20:
 * a batch costs at most two wakes, the cap letter and the final one).
 */
const capOf = (state: State, batch: Batch): Option.Option<number> =>
  Option.map(
    Option.filter(
      Option.flatMap(Option.flatMap(HashMap.get(state.firstEnded, batch.id), (id) => find(state, id)), (first) => Option.fromNullishOr(first.ended)),
      () => batch.members.every((member) => Option.isNone(Option.fromNullishOr(member.capped))),
    ),
    (from) => from + CAP_MS,
  )

/** A session's batches with a live member, each with its live members. */
const batchesOf = (state: State, session: string): ReadonlyArray<Batch> => {
  const batches = new Map<string, Array<Handle>>()
  for (const handle of inGroup(state, liveIn(session)))
    for (const id of Option.toArray(batchGroupOf(handle))) {
      const members = batches.get(id) ?? []
      members.push(handle)
      batches.set(id, members)
    }
  return [...batches].map(([id, members]) => ({ id, members }))
}

// ── Routine successes (H13) ──

/** Whether the call is a routine tool's that no cell waited on. */
const unawaitedRoutine = (handle: Handle) => handle.routine === true && handle.awaited !== true

/** Whether the handle settled as a routine success nobody waited on: told at once, starting no turn. */
const rides = (handle: Handle) => unawaitedRoutine(handle) && Option.exists(settledPhase(handle), (phase) => phase.disposition === "succeeded")

/** Whether the handle is a quiet end kept for the session's next request (H13): over, and nothing of it is owed a turn. */
export const kept = (handle: Handle) => rides(handle) && handle.phase._tag !== "Claimed"

/** The session's cells owed a letter that starts a turn: running, or ended and not told, but for a quiet end (H13). */
export const owingCells = (state: State, session: string): ReadonlyArray<Handle> =>
  inGroup(state, liveIn(session)).filter((handle) => isCell(handle) && !rides(handle) && !(handle.phase._tag === "Claimed" && handle.phase.parked === true))

/** The lost cells of the state (`within`: only the session's) whose letter waits for the end of the shell each waited on. */
export const shellWaits = (state: State, within: Option.Option<string>) =>
  inGroup(state, Option.match(within, { onNone: () => LIVE, onSome: liveIn })).flatMap((handle) =>
    Option.toArray(Option.filter(Option.fromNullishOr(handle.shell), () => waitsForShell(handle))).map((shell) => ({ id: handle.id, session: handle.session, owner: handle.owner, shell })),
  )

/** The session's running cells, each with the shell it is known to wait on. */
export const cellsAt = (state: State, session: string) =>
  inGroup(state, liveIn(session)).filter((handle) => isOpen(handle) && isCell(handle)).map((handle) => ({ id: handle.id, startedAt: Option.getOrElse(Option.fromNullishOr(handle.startedAt), () => 0), shell: Option.fromNullishOr(handle.shell) }))

/** The running cells of `handles`, as a dock lists them (wake.ts `CellShown`). */
export const runningCells = (handles: ReadonlyArray<Handle>) =>
  handles.flatMap((handle) =>
    Option.toArray(Option.filter(Option.fromNullishOr(handle.line), () => isOpen(handle))).map((line) => ({
      id: handle.id,
      note: Option.getOrElse(noteOfHandle(handle), () => "a kernel cell"),
      line,
      startedAt: Option.getOrElse(Option.fromNullishOr(handle.startedAt), () => 0),
      ...Struct.pick(handle, ["lines", "call"]),
    })),
  )

/** The handles `ids` names. */
const named = (state: State, ids: ReadonlyArray<string>) => ids.flatMap((id) => Option.toArray(find(state, id)))

/** The settled handles in no batch: those the burst's window holds, and the routine successes, which it does not (H13). */
const looseOf = (state: State, settled: ReturnType<typeof settledOf>) => {
  const outside = settled.filter((each) => Option.isNone(Option.flatMap(find(state, each.id), batchOf)))
  const rode = (each: (typeof outside)[number]) => Option.exists(find(state, each.id), rides)
  return { loose: outside.filter((each) => !rode(each)), riding: outside.filter(rode) }
}

/** What a claim at `now` takes: the settled handles it tells and the open calls it names still running at their cap. */
const takenAt = (state: State, session: string, now: number, busy: boolean) => {
  const settled = settledOf(state, session)
  const settledIds = new Set(settled.map((each) => each.id))
  const capped: Array<string> = []
  const told = new Set<string>()
  for (const batch of batchesOf(state, session)) {
    const { members } = batch
    const capPassed = Option.exists(capOf(state, batch), (cap) => now >= cap)
    const whole = members.every(done)
    if (capPassed && !whole) for (const member of members) if (isOpen(member)) capped.push(member.id)
    // A running turn takes what settled so far (H9); an idle session is told only a whole batch, or at its cap.
    // A routine success is told before its batch is whole: the request about to read, or a letter that goes now, has it (H13).
    for (const member of members) if (settledIds.has(member.id) && (busy || whole || capPassed || rides(member))) told.add(member.id)
  }
  const { loose, riding } = looseOf(state, settled)
  for (const each of riding) told.add(each.id)
  return { settled, loose, told, capped }
}

const claim = (state: State, command: typeof Claim.Type): ReadonlyArray<Event> => {
  if (state.gone.has(command.session)) return []
  const { settled, loose, told, capped } = takenAt(state, command.session, command.now, command.busy)
  const unawaited = new Set(command.unawaited)
  // Told as a notice: what the owner declined (H10), and what a restart lost that nobody waits on (H14).
  const still = (id: string, disposition: Disposition) => disposition === "declined" || unawaited.has(id)
  // The handles outside a batch, by the burst's rule: a running turn takes them (H9), those told as a notice go at
  // once, an idle session's within the window of the first go in one wake (H6).
  const looseDue =
    loose.length > 0 &&
    (command.busy || loose.every((each) => still(each.id, each.phase.disposition)) || command.now - Math.min(...loose.map((each) => each.phase.at)) >= WINDOW_MS)
  const ids = sorted([...told, ...Arr.filter(loose.map((each) => each.id), () => looseDue)])
  if (ids.length === 0 && capped.length === 0) return []
  const quiet = new Set(settled.filter((each) => still(each.id, each.phase.disposition)).map((each) => each.id))
  // Nothing of it wakes an idle session: what the owner declined (H10), what nobody waits on (H14) and what is routine (H13).
  const wakesNobody = named(state, ids).every((handle) => quiet.has(handle.id) || rides(handle)) && named(state, capped).every(unawaitedRoutine)
  // Routine successes and routine calls still running at a cap start no turn. The host starts one for whatever a turn
  // leaves in its inbox, a notice too: they stay here until a request is about to read them (H13).
  const routineOnly = named(state, ids).every(rides) && named(state, capped).every(unawaitedRoutine)
  if (routineOnly && command.reading !== true) return []
  // The owner's stop is `quiet`: what it releases is a notice, which starts no turn (H10).
  const mode: Mode = Match.value({ busy: command.busy, quiet: wakesNobody || command.quiet === true, routineOnly }).pipe(
    Match.when({ routineOnly: true }, (): Mode => "notice"),
    Match.when({ busy: true }, (): Mode => "join"),
    Match.when({ quiet: true }, (): Mode => "notice"),
    Match.orElse((): Mode => "wake"),
  )
  return [
    ...when(ids.length > 0, Claimed.make({ ids, delivery: command.delivery, mode })),
    ...when(capped.length > 0, CapPassed.make({ ids: sorted(capped), delivery: command.delivery, mode, at: command.now })),
  ]
}

/** The ids of the handles of `group` that `pick` takes, sorted. */
const idsWhere = (state: State, group: string, pick: (handle: Handle) => boolean): ReadonlyArray<string> =>
  inGroup(state, group).flatMap((handle) => Arr.filter([handle.id], () => pick(handle)))

const sameNames = (one: ReadonlyArray<string> = [], other: ReadonlyArray<string> = []) => one.length === other.length && one.every((name, at) => name === other[at])

/** Pure. The events a command records, `[]` when the state already is what it asks for. No command is refused. */
const decide = (state: State, command: Command): ReadonlyArray<Event> =>
  Match.valueTags(command, {
    Open: (open) => when(!state.gone.has(open.session) && !HashMap.has(state.handles, open.id), Opened.make(Struct.omit(open, ["_tag"]))),
    Line: (at) =>
      when(
        Option.exists(find(state, at.id), (handle) => isOpen(handle) && isCell(handle) && !(handle.line === at.line && handle.call === at.call && sameNames(handle.unsaved, at.unsaved))),
        Lined.make(Struct.omit(at, ["_tag"])),
      ),
    Settle: (command) => settle(state, command),
    Claim: (command) => claim(state, command),
    End: ({ session, at }) => {
      const ids = idsWhere(state, unendedIn(session), (handle) => Option.exists(Option.fromNullishOr(handle.turn), (turn) => turn <= at))
      return when(ids.length > 0, TurnEnded.make({ ids, at }))
    },
    Delivered: ({ delivery }) => when(anyClaimed(state, delivery, () => true) || anyCapped(state, delivery, (capped) => capped.state !== "sent"), LetterDelivered.make({ delivery })),
    Park: ({ delivery }) => when(anyClaimed(state, delivery, (phase) => !phase.parked) || anyCapped(state, delivery, (capped) => capped.state === "owed"), LetterParked.make({ delivery })),
    Unpark: ({ session }) =>
      when(
        inGroup(state, liveIn(session)).some((handle) => (handle.phase._tag === "Claimed" && handle.phase.parked) || handle.capped?.state === "parked"),
        LettersUnparked.make({ session }),
      ),
    Cancel: ({ id }) => when(Option.exists(find(state, id), isOpen), Cancelled.make({ id })),
    Stopped: ({ session }) => idsWhere(state, liveIn(session), isOpen).map((id) => Cancelled.make({ id })),
    // H4: the volatile work of THIS owner that was open is settled `lost`, once, and told. Every other handle is as it was.
    Retired: ({ owner, at }) =>
      idsWhere(state, openBy(owner), () => true).map((id) => Settled.make({ id, disposition: "lost", at })),
    Forget: ({ session }) => when(!state.gone.has(session), Forgotten.make({ session })),
    // Only an open call records a process, and a shell once.
    Track: ({ id, process }) =>
      when(
        Option.exists(find(state, id), (handle) => isOpen(handle) && handle.kind === "call" && !processesOf(handle).some((each) => each.shell === process.shell)),
        Tracked.make({ id, process }),
      ),
    Await: (command) =>
      when(
        Option.exists(find(state, command.id), (handle) => isCell(handle) && ((isOpen(handle) && command.shell?.shell !== handle.shell?.shell) || (waitsForShell(handle) && Option.isNone(Option.fromUndefinedOr(command.shell))))),
        Awaited.make(Struct.omit(command, ["_tag"])),
      ),
    Reaping: ({ id, outcome }) => when(Option.exists(find(state, id), owesReap), Reaped.make({ id, outcome })),
  })

// ── Evolving ──

/** The state with handle `id` given `phase`, when it has one and `from` takes it. */
const moved = (state: State, id: string, phase: (handle: Handle) => Option.Option<Phase>): State =>
  Option.match(Option.flatMap(find(state, id), (handle) => Option.map(phase(handle), (next): Handle => ({ ...handle, phase: next }))), {
    onNone: () => state,
    onSome: (handle) => put(state, handle),
  })

const settledPhase = (handle: Handle): Option.Option<typeof Phase.cases.Settled.Type> =>
  Match.valueTags(handle.phase, {
    Settled: (phase) => Option.some(phase),
    Open: () => Option.none(),
    Claimed: () => Option.none(),
    Delivered: () => Option.none(),
    Cancelled: () => Option.none(),
    Handed: () => Option.none(),
  })

/** A claimed handle's phase changed by `change`; any other handle as it is. */
const whenClaimed = (handle: Handle, pick: (phase: typeof Phase.cases.Claimed.Type) => boolean, change: (phase: typeof Phase.cases.Claimed.Type) => Phase): Handle =>
  Match.valueTags(handle.phase, {
    Claimed: (phase): Handle => Option.getOrElse(Option.map(Option.liftPredicate(phase, pick), (taken): Handle => ({ ...handle, phase: change(taken) })), () => handle),
    Open: () => handle,
    Settled: () => handle,
    Delivered: () => handle,
    Cancelled: () => handle,
    Handed: () => handle,
  })

const claimAll = (state: State, event: typeof Claimed.Type): State =>
  event.ids.reduce(
    (next, id) =>
      moved(next, id, (handle) =>
        Option.map(settledPhase(handle), (phase) => Phase.cases.Claimed.make({ disposition: phase.disposition, at: phase.at, delivery: event.delivery, mode: event.mode, parked: false })),
      ),
    state,
  )

/** What an `Opened` carries, without its tag. */
const fieldsOf = (opened: typeof Opened.Type) => Struct.omit(opened, ["_tag"])

/** The handle `id` as `change` makes it, when there is one. */
const edited = (state: State, id: string, change: (handle: Handle) => Handle): State =>
  Option.match(find(state, id), { onNone: () => state, onSome: (handle) => put(state, change(handle)) })

/** The handles an event can change, and no other: those it names, those its letter carries, those of its session. */
export const touched = (state: State, event: Event): ReadonlyArray<string> =>
  Match.valueTags(event, {
    Opened: ({ id }) => [id],
    Lined: ({ id }) => [id],
    Settled: ({ id }) => [id],
    TurnEnded: ({ ids }) => ids,
    CapPassed: ({ ids }) => ids,
    Claimed: ({ ids }) => ids,
    LetterDelivered: ({ delivery }) => sorted(idsIn(state.groups, letterBy(delivery))),
    LetterParked: ({ delivery }) => sorted(idsIn(state.groups, letterBy(delivery))),
    LettersUnparked: ({ session }) => sorted(idsIn(state.groups, liveIn(session))),
    Cancelled: ({ id }) => [id],
    Handed: ({ id }) => [id],
    Forgotten: ({ session }) => sorted(idsIn(state.groups, everyIn(session))),
    Tracked: ({ id }) => [id],
    Awaited: ({ id }) => [id],
    Reaped: ({ id }) => [id],
  })

/** The state with every handle `event` touches given what `change` makes of it. */
const changed = (state: State, event: Event, change: (handle: Handle) => Handle): State => touched(state, event).reduce((next, id) => edited(next, id, change), state)

/** The handle without its process record: it ended, was handed on, or was reaped. */
const untracked = (handle: Handle): Handle => Struct.omit(handle, ["processes"])

/** The handle with its cap letter's state set to `next`, when `pick` takes that cap. */
const capState = (handle: Handle, pick: (capped: Capped) => boolean, next: Capped["state"]): Handle =>
  Option.match(Option.filter(Option.fromNullishOr(handle.capped), pick), { onNone: () => handle, onSome: (capped) => ({ ...handle, capped: { ...capped, state: next } }) })

/** Total. A cell's row that nothing is owed of any more goes with the event that ended it. */
const evolve = (state: State, event: Event): State => {
  const next = changedBy(state, event)
  return touched(state, event)
    .filter((id) => Option.exists(find(next, id), isOver))
    .reduce(dropped, next)
}

/** The state with what the event says of its handles. */
const changedBy = (state: State, event: Event): State =>
  Match.valueTags(event, {
    Opened: (opened) => put(state, { version: 1, ...fieldsOf(opened), phase: OPEN }),
    // The earlier line's call goes with it.
    Lined: (lined) => edited(state, lined.id, (handle) => ({ ...Struct.omit(handle, ["call", "unsaved"]), ...Struct.pick(lined, ["line", "call", "unsaved"]) })),
    // A call that ended by itself leaves its processes to whoever reports them (its tool, or the fork's job): no record stays.
    Settled: (settled) =>
      edited(moved(state, settled.id, () => Option.some(Phase.cases.Settled.make({ disposition: settled.disposition, at: settled.at }))), settled.id, (handle) => ({
        ...Option.getOrElse(Option.map(Option.liftPredicate(handle, () => settled.disposition !== "lost"), untracked), () => handle),
        ...Struct.pick(settled, ["awaited", "routine", "value"]),
      })),
    TurnEnded: ({ ids, at }) => ids.reduce((next, id) => edited(next, id, (handle) => ({ ...handle, ended: at })), state),
    CapPassed: ({ ids, delivery, mode, at }) =>
      ids.reduce(
        (next, id) =>
          edited(next, id, (handle) => ({ ...handle, capped: { at, delivery, mode, state: "owed", from: Option.getOrElse(batchOf(handle), () => "") } })),
        state,
      ),
    Claimed: (claimed) => claimAll(state, claimed),
    LetterDelivered: (event) =>
      changed(state, event, (handle) =>
        capState(
          whenClaimed(handle, (phase) => phase.delivery === event.delivery, (phase) => Phase.cases.Delivered.make({ disposition: phase.disposition, at: phase.at, delivery: event.delivery, mode: phase.mode })),
          (capped) => capped.delivery === event.delivery,
          "sent",
        ),
      ),
    LetterParked: (event) =>
      changed(state, event, (handle) =>
        capState(whenClaimed(handle, (phase) => phase.delivery === event.delivery, (phase) => ({ ...phase, parked: true })), (capped) => capped.delivery === event.delivery && capped.state === "owed", "parked"),
      ),
    LettersUnparked: (event) =>
      changed(state, event, (handle) =>
        capState(whenClaimed(handle, () => handle.session === event.session, (phase) => ({ ...phase, parked: false })), (capped) => handle.session === event.session && capped.state === "parked", "owed"),
      ),
    Cancelled: ({ id }) => moved(state, id, () => Option.some(CANCELLED)),
    Handed: ({ id, to }) => edited(moved(state, id, () => Option.some(Phase.cases.Handed.make({ to }))), id, untracked),
    Tracked: ({ id, process }) => edited(state, id, (handle) => ({ ...handle, processes: [...processesOf(handle), process] })),
    Awaited: (event) => edited(state, event.id, (handle) => ({ ...Struct.omit(handle, ["shell"]), ...Struct.pick(event, ["shell", "fate"]) })),
    Reaped: ({ id, outcome }) => edited(state, id, (handle) => ({ ...untracked(handle), reaped: outcome })),
    // The last by id first: the member a batch's cap runs from leaves after the others, so it is looked for once.
    Forgotten: (event) => ({ ...touched(state, event).toReversed().reduce(dropped, state), gone: new Set(state.gone).add(event.session) }),
  })

export const initial: State = { handles: HashMap.empty(), groups: HashMap.empty(), firstEnded: HashMap.empty(), gone: new Set() }

export const Handles: Decider<State, Command, Event> = {
  initial,
  decide: (state, command) => Effect.succeed(decide(state, command)),
  evolve,
}

/** The state the stored handles make, in one walk of them: what a store's first read gives. Deleted sessions are not kept: a deleted session has no handle left. */
export const stateOf = (handles: ReadonlyArray<Handle>): State => {
  const byId = new Map(handles.map((handle) => [handle.id, handle]))
  const groups = new Map<string, Array<string>>()
  const firstEnded = new Map<string, string>()
  for (const handle of byId.values()) {
    for (const group of groupsOf(handle)) {
      const ids = groups.get(group) ?? []
      ids.push(handle.id)
      groups.set(group, ids)
    }
    for (const batch of Option.toArray(Option.filter(batchGroupOf(handle), () => hasEnded(handle))))
      if ((firstEnded.get(batch) ?? handle.id) >= handle.id) firstEnded.set(batch, handle.id)
  }
  return {
    handles: HashMap.fromIterable(byId),
    groups: HashMap.fromIterable([...groups].map(([group, ids]) => [group, HashSet.fromIterable(ids)] as const)),
    firstEnded: HashMap.fromIterable(firstEnded),
    gone: new Set(),
  }
}

/** The handle `id`, when it is held. */
export const handleIn: (state: State, id: string) => Option.Option<Handle> = find

/** Every handle of the session, by id. */
export const handlesOf = (state: State, session: string): ReadonlyArray<Handle> => inGroup(state, everyIn(session))

// ── Reading ──

const tailOf = (phase: Phase): string =>
  Match.valueTags(phase, {
    Open: () => "",
    Cancelled: () => "",
    Handed: ({ to }) => ` ${to}`,
    Settled: ({ disposition, at }) => ` ${disposition} @${at}`,
    Claimed: ({ disposition, delivery, mode, parked }) => ` ${disposition} ${delivery} ${mode}${Arr.filter([" parked"], () => parked).join("")}`,
    Delivered: ({ disposition, delivery, mode }) => ` ${disposition} ${delivery} ${mode}`,
  })

/** Each handle's phase as one comparable line, sorted: what the model is held to the reference on. */
export const view = (state: State): ReadonlyArray<string> =>
  sorted(all(state).map((handle) => `${handle.id} ${handle.session} ${handle.kind} ${handle.owner} ${handle.phase._tag}${tailOf(handle.phase)}`))

/** One letter owed a send: claimed, not parked, not yet admitted. A restart sends it again under the same delivery id. */
export interface Owed {
  readonly session: string
  readonly delivery: string
  readonly mode: Mode
  readonly ids: ReadonlyArray<string>
}

/** Every letter owed a send, or those of `session` alone. */
export const owed = (state: State, session: Option.Option<string> = Option.none()): ReadonlyArray<Owed> => {
  const live = inGroup(state, Option.match(session, { onNone: () => LIVE, onSome: liveIn }))
  const letters = new Map<string, { readonly session: string; readonly mode: Mode; readonly ids: Array<string> }>()
  for (const handle of live)
    if (handle.phase._tag === "Claimed" && !handle.phase.parked) {
      const letter = letters.get(handle.phase.delivery) ?? { session: handle.session, mode: handle.phase.mode, ids: [] }
      letter.ids.push(handle.id)
      letters.set(handle.phase.delivery, letter)
    }
  // A cap letter is owed until it is sent, also when every call it names settled since and none is claimed under it.
  for (const handle of live)
    for (const capped of Option.toArray(Option.filter(Option.fromNullishOr(handle.capped), (each) => each.state === "owed")))
      if (!letters.has(capped.delivery)) letters.set(capped.delivery, { session: handle.session, mode: capped.mode, ids: [] })
  return sorted(letters.keys()).flatMap((delivery) =>
    Option.match(Option.fromNullishOr(letters.get(delivery)), {
      onNone: () => [],
      onSome: (letter) => [{ session: letter.session, delivery, mode: letter.mode, ids: sorted(letter.ids) }],
    }),
  )
}

/** The handles whose processes are owed a reap (lost or cancelled while they held some), each with them. */
export const owedReaps = (state: State): ReadonlyArray<{ readonly id: string; readonly processes: ReadonlyArray<Process> }> =>
  inGroup(state, REAP).map((handle) => ({ id: handle.id, processes: processesOf(handle) }))

/** The open calls of `session` that ran `command` (their note), with when each started: those a new shell may belong to. */
export const openRunning = (state: State, session: string, command: string): ReadonlyArray<{ readonly id: string; readonly startedAt: number; readonly shells: ReadonlyArray<string> }> =>
  inGroup(state, liveIn(session))
    .values()
    .filter((handle) => isOpen(handle) && handle.kind === "call" && handle.note === command)
    .map((handle) => ({ id: handle.id, startedAt: Option.getOrElse(Option.fromNullishOr(handle.startedAt), () => 0), shells: processesOf(handle).map((each) => each.shell) }))
    .toArray()

/** The owners that hold open volatile work, over EVERY session, or `session`'s alone: what an instance checks at its start, each against the host's liveness (H4). */
export const openOwners = (state: State, session: Option.Option<string> = Option.none()): ReadonlyArray<string> =>
  sorted(new Set(inGroup(state, Option.match(session, { onNone: () => LIVE, onSome: liveIn })).filter((handle) => isOpen(handle) && VOLATILE.has(handle.kind)).map((handle) => handle.owner)))

/** The open handles `owner` runs. */
export const openOf = (state: State, owner: string): ReadonlyArray<string> => idsWhere(state, openBy(owner), () => true)

/**
 * When an idle session's next letter is due: outside a batch, the first settle plus the window (H6); a whole batch at
 * once; a batch still running at its cap (H12). A letter of routine calls alone is never due: the session's next
 * request takes it (H13). None: nothing to tell. One timer per session; never a poll.
 */
export const dueAt = (state: State, session: string): Option.Option<number> => {
  const settled = settledOf(state, session)
  const settledAt = new Map(settled.map((each) => [each.id, each.phase.at]))
  const { loose } = looseOf(state, settled)
  const looseDue = Arr.match(loose, {
    onEmpty: () => [],
    onNonEmpty: (items) => [Math.min(...items.map((each) => each.phase.at)) + Arr.filter([WINDOW_MS], () => !items.every((each) => each.phase.disposition === "declined")).reduce((a, b) => a + b, 0)],
  })
  const batchDue = batchesOf(state, session).flatMap((batch) => {
    const { members } = batch
    const routine = members.every((member) => rides(member) || (isOpen(member) && unawaitedRoutine(member)))
    if (routine) return []
    if (!members.every(done)) return Option.toArray(capOf(state, batch))
    return members.flatMap((member) => Option.toArray(Option.fromUndefinedOr(settledAt.get(member.id))))
  })
  return Arr.match([...looseDue, ...batchDue], { onEmpty: () => Option.none(), onNonEmpty: (times) => Option.some(Math.min(...times)) })
}

/** The sessions a letter will be due for: an instance's start, and a turn's end, set each one's timer. */
export const pendingSessions = (state: State): ReadonlyArray<string> =>
  sorted(new Set(inGroup(state, LIVE).map((handle) => handle.session))).filter((session) => !state.gone.has(session) && Option.isSome(dueAt(state, session)))

/** The sessions whose letters are parked: an instance's start owes each an `Unpark`. */
export const parkedSessions = (state: State): ReadonlyArray<string> =>
  sorted(new Set(inGroup(state, LIVE).filter((handle) => handle.phase._tag === "Claimed" && handle.phase.parked).map((handle) => handle.session)))

/** The sessions that hold settled handles no letter took yet: a start claims each. */
export const unclaimedSessions = (state: State): ReadonlyArray<string> =>
  sorted(new Set(inGroup(state, LIVE).filter((handle) => handle.phase._tag === "Settled").map((handle) => handle.session)))

// ── The letter ──

/** A letter's `metadata.source`: how a reader knows one, never by its text. */
export const LETTER_SOURCE = "handles"

/** A letter's text is at most this long (about 500 tokens), its cells' values beside it; its metadata at most `METADATA_CHARS`. */
export const LETTER_CHARS = 2_000
export const METADATA_CHARS = 4_000
/** A letter names this many handles, a line each, then how many more. */
export const LETTER_LINES = 8
const TOOL_CHARS = 40
/**
 * A call's value is in its letter when its JSON is at most this long; a longer one is read with `tools.handles.get`. A
 * cell's is always whole: its letter is the rest of its answer, and its row goes with it.
 */
export const VALUE_CHARS = 200

/** One settled handle, as a letter names it, with its call's value (its JSON) when the registry still holds it. */
export interface Told {
  readonly id: string
  readonly kind: Kind
  readonly disposition: Disposition
  readonly at: number
  /** The tool the call ran, when it is a call. */
  readonly tool?: string
  /** What it ran, and when it started, when the opener said. */
  readonly note?: string
  readonly startedAt?: number
  /** What the reap of its processes found, when it was lost with some. */
  readonly reaped?: Reap
  /** Its call's value as JSON, when it is kept. */
  readonly value?: string
  /** A cell's: where it stood (`Handle.line`), its last line, and what that line waited on. */
  readonly line?: number
  readonly lines?: number
  readonly call?: string
  readonly unsaved?: ReadonlyArray<string>
  /** A lost cell's that waited on a shell: what became of that shell. */
  readonly fate?: ShellFate
  /**
   * Its call's end as the cut kernel call's record would have had it (mods/kernel/operations.ts `Operation`), when
   * kept: the letter's metadata carries it, and the transcript reads it as that call's completion.
   */
  readonly record?: Schema.Json
}

const NOTE_CHARS = 80

/** `: <value>` when it is short, else how to read it; nothing when no value is kept. */
const valueOf = (told: Told) =>
  Option.getOrElse(
    Option.map(Option.fromNullishOr(told.value), (json) =>
      Option.getOrElse(Option.map(Option.liftPredicate(json, (short) => short.length <= VALUE_CHARS), (short) => `: ${short}`), () =>
        `: its value is ${json.length} characters; read it with \`await tools.handles.get("${told.id}")\``,
      ),
    ),
    () => "",
  )

/** How a handle ended, then what follows its time. */
const WORDS = {
  succeeded: ["succeeded", ""],
  failed: ["failed", ""],
  lost: ["lost", ": its server went (a stop, a kill or a restart)"],
  declined: ["declined", ": the owner said no; it did not run"],
} satisfies Record<Disposition, readonly [string, string]>

/** What a lost call's letter says of what it started. `none`: no process was recorded for it. */
const REAPS = {
  stopped: "it was still running and was stopped",
  ended: "it had already ended",
  unconfirmed: "a process with its pid runs but could not be confirmed as its own, so it was left alone",
  none: "it may have run",
} satisfies Record<Reap | "none", string>

/** Where a cell stood when it was lost, and what the call it waited on answered, as text, when it is known. */
export interface Stood {
  readonly line: number
  readonly lines?: number
  readonly call?: string
  /** What it set that no save has. */
  readonly unsaved?: ReadonlyArray<string>
  readonly answered?: string
}

/** `line 3 (tools.slow)`. */
const placeOf = (stood: Stood) => `line ${stood.line}${Option.getOrElse(Option.map(Option.fromNullishOr(stood.call), (call) => ` (${call.slice(0, TOOL_CHARS)})`), () => "")}`

/** `; lines 4 to 9 did not run`; nothing when the cell stood in its last line. */
const unrunOf = (stood: Stood) =>
  Option.match(Option.fromNullishOr(stood.lines), {
    onNone: () => "; the lines after it did not run",
    onSome: (last) => {
      if (last <= stood.line) return ""
      if (last === stood.line + 1) return `; line ${last} did not run`
      return `; lines ${stood.line + 1} to ${last} did not run`
    },
  })

/** What is said of a call with no answer; what became of a shell it ran is said beside it (`fateWords`). */
const UNANSWERED = "; what the call answered is not known"

/** `; not saved when it stopped, so each holds what the last save has: late, rows`; nothing when all it set was saved. */
const unsavedOf = (stood: Stood) =>
  Option.match(Option.filter(Option.fromNullishOr(stood.unsaved), (names) => names.length > 0), { onNone: () => "", onSome: (names) => `; not saved when it stopped, so each holds what the last save has: ${names.join(", ")}` })

/** Whether a shell no one saw end is over; a host that types no state is taken at its word that it is. */
const isGone = ({ state }: { readonly state?: CommandState }) => Option.getOrElse(Option.fromUndefinedOr(state), () => "cancelled") === "cancelled"

const NOTICE_TELLS = "; the shell's own notice tells its end"
/** What the letter says beside a notice after which no other comes, by what that notice says of the command. */
const LAST_NOTICE: Readonly<Record<CommandState, string>> = {
  completed: NOTICE_TELLS,
  error: NOTICE_TELLS,
  cancelled: "; the shell was cancelled by the restart, as its own notice says",
  running: "; the shell still ran when its own notice was written, and no record of its end will come",
  unknown: "; whether the shell still runs is not known, and no record of its end will come",
}

/** What a lost cell's line says of the shell it waited on; nothing when it waited on none. */
const fateWords = (told: Told): string =>
  Option.match(Option.fromUndefinedOr(told.fate), {
    onNone: () => "",
    onSome: ShellFate.match({
      Noticed: ({ state, endFollows }) => {
        if (endFollows !== false) return NOTICE_TELLS
        return LAST_NOTICE[Option.getOrElse(Option.fromUndefinedOr(state), () => "unknown" as const)]
      },
      Ended: ({ exit, signal }) =>
        Option.match(Option.fromUndefinedOr(exit), {
          onSome: (code) => `; the shell exited ${code}`,
          onNone: () => Option.match(Option.fromUndefinedOr(signal), { onSome: (name) => `; the shell was ended by ${name}`, onNone: () => "; the shell was stopped" }),
        }),
      Unknown: (fate) => {
        if (isGone(fate)) return "; no record of how the shell ended was found"
        return "; no record of the shell's end was found, and whether it still runs is not known"
      },
      Running: ({ shell }) =>
        Option.match(Option.fromUndefinedOr(shell), {
          onNone: () => "; the shell still ran when this was written, and no record of its end exists yet",
          onSome: (id) => `; the shell still runs as ${id}: its \`check\` or \`wait\` tells its end`,
        }),
    }),
  })

/** The last lines that shell wrote, below its cell's entry; nothing when there are none, or the host's notice has them. */
const fateOutput = (told: Told): string =>
  Option.match(
    Option.filter(Option.flatMap(Option.fromUndefinedOr(told.fate), ShellFate.match({ Noticed: () => Option.none<string>(), Ended: ({ output }) => Option.some(output), Unknown: ({ output }) => Option.some(output), Running: ({ output }) => Option.some(output) })), (output) => output.trim() !== ""),
    { onNone: () => "", onSome: (output) => `\n  The shell's last output:\n${output.trimEnd().replace(/^(?=.)/gm, "    ")}` },
  )

/**
 * What a lost cell's end says: `stopped in line 3 (tools.slow), which may have run in part; lines 4 to 9 did not run;
 * the call answered: …`. The value a lost cell is settled with; the registry says the same from the row when no one
 * settled it (its server was killed).
 */
export const lostCell = (stood: Stood): string => {
  const answered = Option.match(Option.fromNullishOr(stood.answered), {
    onNone: () => Option.match(Option.fromNullishOr(stood.call), { onNone: () => "", onSome: () => UNANSWERED }),
    onSome: (answer) => `; the call answered: ${answer}`,
  })
  return `stopped in ${placeOf(stood)}, which may have run in part${unrunOf(stood)}${unsavedOf(stood)}${answered}`
}

const decodeText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

/** Where a told cell stood; none for a handle that is no cell's. */
const stoodOf = (told: Told): Option.Option<Stood> => Option.map(Option.fromNullishOr(told.line), (line) => ({ line, ...Struct.pick(told, ["lines", "call", "unsaved"]) }))

/** What a cell's value says, whole: a text as it is, anything else as its JSON; none when it says nothing. */
const saidOf = (told: Told): Option.Option<string> =>
  Option.filter(Option.map(Option.fromNullishOr(told.value), (json) => Option.getOrElse(decodeText(json), () => json)), (text) => text.trim() !== "")

/** One cell in its letter: its line, which counts to the letter's bound, and the line with what the cell said, which does not. */
interface CellEntry {
  readonly bare: string
  readonly whole: string
}

/** `line`, then `after`, with what the cell said: beside it when it is one short line, else below it, indented. */
const withSaid = (line: string, after: string, said: string): CellEntry => {
  const bare = `${line}${after}`
  if (said.length <= VALUE_CHARS && !said.includes("\n")) return { bare, whole: `${line}: ${said}${after}` }
  return { bare, whole: `${bare}:\n${said.trimEnd().replace(/^(?=.)/gm, "  ")}` }
}

/** `entry` with the last output of the shell its cell waited on, which does not count to the letter's bound. */
const withFate = (told: Told, entry: CellEntry): CellEntry => ({ ...entry, whole: `${entry.whole}${fateOutput(told)}` })

/** A cell as its letter names it. One lost with no words of its own has its row's: its server went. */
const cellOf = (told: Told, stood: Stood): CellEntry => {
  const lost = told.disposition === "lost"
  const after = Arr.filter([`${fateWords(told)}; nothing was rerun`], () => lost).join("")
  return withFate(told, Option.match(saidOf(told), {
    onNone: () => {
      const line = `${endedOf(told)}${Arr.filter([`${WORDS.lost[1]}: ${lostCell(stood)}`], () => lost).join("")}${after}`
      return { bare: line, whole: line }
    },
    onSome: (said) => withSaid(endedOf(told), after, said),
  }))
}

/** A cell in few words, for a letter with no room for its line: a lost one's lines are always said. */
const briefOf = (told: Told) =>
  Option.match(Option.filter(stoodOf(told), () => told.disposition === "lost" && Option.isNone(saidOf(told))), {
    onNone: () => `${told.id.slice(0, TOOL_CHARS)} ${WORDS[told.disposition][0]}`,
    onSome: (stood) => `${told.id.slice(0, TOOL_CHARS)} lost in ${placeOf(stood)}${unrunOf(stood)}${unsavedOf(stood)}`,
  })
const briefCell = (told: Told): CellEntry =>
  withFate(told, Option.match(saidOf(told), {
    onNone: () => ({ bare: `- ${briefOf(told)}${fateWords(told)}`, whole: `- ${briefOf(told)}${fateWords(told)}` }),
    onSome: (said) => withSaid(`- ${briefOf(told)}`, fateWords(told), said),
  }))

/** A time as the letter writes it: UTC, to the second. */
const timeOf = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(Math.floor(at / 1000) * 1000)).replace(".000Z", "Z")

/** `- <id> call <tool> \`<what it ran>\` started <time>: lost at <time>`; what the opener did not say, it leaves out. */
const endedOf = (told: Told) => {
  const part = <A>(value: Option.Option<A>, shown: (present: A) => string) => Option.getOrElse(Option.map(value, shown), () => "")
  const tool = part(Option.fromNullishOr(told.tool), (name) => ` ${name.slice(0, TOOL_CHARS)}`)
  const note = part(Option.fromNullishOr(told.note), (text) => ` \`${text.replace(/\s+/g, " ").slice(0, NOTE_CHARS)}\``)
  const started = part(Option.fromNullishOr(told.startedAt), (at) => ` started ${timeOf(at)}`)
  return `- ${told.id.slice(0, TOOL_CHARS)} ${told.kind}${tool}${note}${started}: ${WORDS[told.disposition][0]} at ${timeOf(told.at)}`
}

/** The tool of the calls a cell left running past its top level, as the kernel opens their one handle (mods/kernel/model.ts `continuationOf`). */
const LEFT_BY_CELL = "continuation"

/** What a lost call's letter says after its loss. What a cell left running is calls of its own, an unanswered `kill()` among them, never the command one of them was about. */
const lossOf = (told: Told): string => {
  if (told.tool === LEFT_BY_CELL) return "; a call the cell made had no answer yet and may have acted (a kill() may have ended its command); nothing was rerun: check what it did"
  return `; ${REAPS[Option.getOrElse(Option.fromNullishOr(told.reaped), (): Reap | "none" => "none")]}; nothing was rerun: check what it did`
}

/** The last line of a letter that says a restart cut a command, in a session with the job tool; the host's notice of a cut shell has the same words. */
const RUN_AGAIN = "To run it again so that it survives a restart, start it with the job tool."

/**
 * Whether the letter itself says a restart cut the command: a call's was stopped, or no end was found of the shell a cell
 * waited on, which is gone. The host's notice says it of a shell it tells of.
 */
export const isCut = (told: Told): boolean => {
  if (told.disposition !== "lost") return false
  if (Option.isSome(stoodOf(told))) return Option.exists(Option.filter(Option.fromUndefinedOr(told.fate), ShellFate.guards.Unknown), isGone)
  return told.tool !== LEFT_BY_CELL && told.reaped === "stopped"
}

/** A handle that is no cell's as its letter names it: how it ended, then its value when it is short. */
const lineOf = (told: Told) => {
  const after = Arr.filter([lossOf(told)], () => told.disposition === "lost").join("")
  return `${endedOf(told)}${WORDS[told.disposition][1]}${after}${valueOf(told)}`
}

const counted = (count: number) => {
  if (count === 1) return "1 handle"
  return `${count} handles`
}

/** A call still running when its batch's cap passed, as the cap letter names it (H12). */
export interface Running {
  readonly id: string
  readonly kind: Kind
  readonly tool?: string
  readonly note?: string
  readonly startedAt?: number
  /** It is a running cell: the letter says what it holds. */
  readonly cell?: boolean
}

/** What a batch's letter names beside the handles it tells: the calls still running at the cap, those of the batch an earlier letter told, those stopped. */
export interface Beside {
  readonly running: ReadonlyArray<Running>
  readonly before: ReadonlyArray<{ readonly id: string; readonly disposition: Disposition }>
  readonly stopped: ReadonlyArray<string>
}

const NOTHING_BESIDE: Beside = { running: [], before: [], stopped: [] }

/** The letter's first line (H12, owner 2026-12-20): how many settled, how many succeeded and failed, what still runs. */
const headOf = (dispositions: ReadonlyArray<Disposition>, stopped: number, running: number, whole: boolean) => {
  const total = dispositions.length + stopped
  const count = (word: Disposition) => dispositions.filter((each) => each === word).length
  const extra = [
    ...Arr.filter([`${count("lost")} lost`], () => count("lost") > 0),
    ...Arr.filter([`${count("declined")} declined`], () => count("declined") > 0),
    ...Arr.filter([`${stopped} stopped`], () => stopped > 0),
  ]
  const counts = Arr.filter([[`: ${count("succeeded")} succeeded`, `${count("failed")} failed`, ...extra].join(", ")], () => total > 0).join("")
  const still = Arr.filter([`; ${running} still running after ${CAP_WORDS}`], () => running > 0).join("")
  // A letter of cells says all there is: nothing is left to read by an id.
  const read = Arr.filter([" Read each with `await tools.handles.get(id)`."], () => !whole).join("")
  return `${counted(total)} settled${counts}${still}.${read}`
}

/** What a cell still running keeps to itself, as the cap's letter says it. */
const CELL_HOLDS = "(a cell; it holds this session's kernel worker until it ends or is cancelled)"

/** `- <id> call <tool> \`<what it ran>\` started <time>: still running after 10 min; read it …, stop it …`. */
const runningLineOf = (running: Running) => {
  const part = <A>(value: Option.Option<A>, shown: (present: A) => string) => Option.getOrElse(Option.map(value, shown), () => "")
  const tool = part(Option.fromNullishOr(running.tool), (name) => ` ${name.slice(0, TOOL_CHARS)}`)
  const note = part(Option.fromNullishOr(running.note), (text) => ` \`${text.replace(/\s+/g, " ").slice(0, NOTE_CHARS)}\``)
  const started = part(Option.fromNullishOr(running.startedAt), (at) => ` started ${timeOf(at)}`)
  const id = running.id.slice(0, TOOL_CHARS)
  const holds = Arr.filter([` ${CELL_HOLDS}`], () => running.cell === true).join("")
  return `- ${id} ${running.kind}${tool}${note}${holds}${started}: still running after ${CAP_WORDS}; read it with \`await tools.handles.get("${id}")\`, stop it with \`await tools.handles.cancel("${id}")\``
}

/**
 * The one letter of a claim. Its cells first, each with its value whole: the letter is the rest of the cell's answer,
 * and its row goes with it. Then the others, to eight handles a line each (what settled, with each call's value when it
 * is short, then what still runs at the cap), then every other by id (`… and N more: …`), then those of its batch an
 * earlier letter told and those stopped, by id only. `LETTER_CHARS` bounds all but the cells' values, which their
 * settler bounds (`SettleAsk.viewChars`). `job`: the session has the job tool, so a letter of a cut command ends with it.
 */
export const letterOf = (handles: ReadonlyArray<Told>, beside: Beside = NOTHING_BESIDE, job = false): Letter => {
  const shown = handles.slice(0, LETTER_LINES)
  const more = handles.length - shown.length
  const [cells, calls] = Arr.partition(handles, (told) => Option.match(stoodOf(told), { onNone: () => Result.fail(told), onSome: (stood) => Result.succeed({ told, stood }) }))
  // A cell with a value, or with a shell to tell of, has its line whatever their number; one with neither may be named by id.
  const [linedCells, foldedCells] = Arr.partition(cells, (cell, at) => {
    if (at < LETTER_LINES || Option.isSome(saidOf(cell.told)) || Option.isSome(Option.fromUndefinedOr(cell.told.fate))) return Result.succeed(cell)
    return Result.fail(cell)
  })
  const others = [...calls.map((told) => ({ line: lineOf(told), brief: briefOf(told) })), ...beside.running.map((running) => ({ line: runningLineOf(running), brief: `${running.id.slice(0, TOOL_CHARS)} still running` }))]
  const room = Math.max(0, LETTER_LINES - linedCells.length)
  const rest = [...foldedCells.map((cell) => briefOf(cell.told)), ...others.slice(room).map((other) => other.brief)]
  const dispositions = [...handles.map((told) => told.disposition), ...beside.before.map((told) => told.disposition)]
  const head = headOf(dispositions, beside.stopped.length, beside.running.length, cells.length > 0 && others.length + beside.before.length === 0)
  const tail = [
    ...others.slice(0, room).map((other) => other.line),
    ...Arr.filter([`… and ${rest.length} more: ${rest.join(", ")} · tools.handles.list()`], () => rest.length > 0),
    ...Arr.filter([`- Told before: ${beside.before.map((told) => told.id).join(", ")}.`], () => beside.before.length > 0),
    ...Arr.filter([`- Stopped: ${beside.stopped.join(", ")}.`], () => beside.stopped.length > 0),
  ]
  const again = Arr.filter([`\n${RUN_AGAIN}`], () => job && handles.some(isCut)).join("")
  const bound = LETTER_CHARS - again.length
  const boundedOf = (entries: ReadonlyArray<CellEntry>) => [head, ...entries.map((entry) => entry.bare), ...tail].join("\n").length
  // A letter past its bound names its cells in few words rather than cut one off.
  const entries = Option.getOrElse(
    Option.liftPredicate(linedCells.map((cell) => cellOf(cell.told, cell.stood)), (full) => boundedOf(full) <= bound),
    () => linedCells.map((cell) => briefCell(cell.told)),
  )
  const kept = [head, ...entries.map((entry) => entry.bare)].join("\n").length
  const text = [head, ...entries.map((entry) => entry.whole)].join("\n") + tail.map((line) => `\n${line}`).join("").slice(0, Math.max(0, bound - kept)) + again
  return {
    text,
    description: `${counted(dispositions.length + beside.stopped.length)} settled`,
    metadata: {
      source: LETTER_SOURCE,
      handles: shown.map((told) => ({
        id: told.id.slice(0, TOOL_CHARS),
        kind: told.kind,
        disposition: told.disposition,
        at: told.at,
        // What a lost cell set and no save has: its words say the same.
        ...Option.match(Option.filter(Option.fromUndefinedOr(told.unsaved), (names) => told.disposition === "lost" && names.length > 0), { onNone: () => ({}), onSome: (unsaved) => ({ unsaved }) }),
        // What it ran, for the owner's row (mods/prime/notices.ts): the work, never the handle.
        ...Option.match(Option.fromUndefinedOr(told.tool), { onNone: () => ({}), onSome: (tool) => ({ tool: tool.slice(0, TOOL_CHARS) }) }),
        ...Option.match(Option.fromUndefinedOr(told.note), { onNone: () => ({}), onSome: (note) => ({ note: note.replace(/\s+/g, " ").slice(0, NOTE_CHARS) }) }),
        ...Option.match(Option.fromUndefinedOr(told.record), { onNone: () => ({}), onSome: (record) => ({ record }) }),
      })),
      more,
      ...Option.match(Option.liftPredicate(beside.running, (running) => running.length > 0), { onNone: () => ({}), onSome: (running) => ({ running: running.map((each) => each.id.slice(0, TOOL_CHARS)) }) }),
    },
  }
}

/** What the letter `letter` names beside the handles it tells (H12): read from the state at its send. */
export const besideOf = (state: State, letter: Owed): Beside => {
  const cappedHere = inGroup(state, letterBy(letter.delivery)).filter((handle) => handle.session === letter.session && handle.capped?.delivery === letter.delivery)
  const keys = new Set([
    ...letter.ids.flatMap((id) => Option.toArray(Option.flatMap(find(state, id), batchOf))),
    ...cappedHere.flatMap((handle) => Option.toArray(Option.map(Option.fromNullishOr(handle.capped), (capped) => capped.from))),
  ])
  const members = [...keys].flatMap((key) => inGroup(state, batchIn(letter.session, key)))
  const toldElsewhere = (handle: Handle) =>
    Match.valueTags(handle.phase, {
      Claimed: (phase) => Option.liftPredicate({ id: handle.id, disposition: phase.disposition }, () => phase.delivery !== letter.delivery),
      Delivered: (phase) => Option.liftPredicate({ id: handle.id, disposition: phase.disposition }, () => phase.delivery !== letter.delivery),
      Open: () => Option.none(),
      Settled: () => Option.none(),
      Cancelled: () => Option.none(),
      Handed: () => Option.none(),
    })
  return {
    running: cappedHere.values().filter(isOpen).map((handle) => ({ id: handle.id, kind: handle.kind, ...Struct.pick(handle, ["tool", "startedAt"]), ...Option.match(noteOfHandle(handle), { onNone: () => ({}), onSome: (note) => ({ note }) }), cell: isCell(handle) })).toArray(),
    before: Arr.sort(members.flatMap((handle) => Option.toArray(toldElsewhere(handle))), Order.mapInput(Order.String, (told: { readonly id: string }) => told.id)),
    stopped: sorted(members.values().filter((handle) => handle.phase._tag === "Cancelled").map((handle) => handle.id)),
  }
}

/** A handle's note; a cell's row an older kernel opened has what a cell holds after it, which its name leaves out. */
export const noteOfHandle = (handle: Handle): Option.Option<string> => Option.map(Option.fromNullishOr(handle.note), (note) => note.replace(` ${CELL_HOLDS}`, ""))

/** A claimed or delivered handle as its letter names it; none for a handle no letter carries. */
export const toldOf = (handle: Handle): Option.Option<Told> => {
  const told = (phase: { readonly disposition: Disposition; readonly at: number }): Option.Option<Told> => {
    const named: Types.Mutable<Told> = { id: handle.id, kind: handle.kind, disposition: phase.disposition, at: phase.at }
    for (const tool of Option.toArray(Option.fromNullishOr(handle.tool))) named.tool = tool
    for (const note of Option.toArray(noteOfHandle(handle))) named.note = note
    for (const startedAt of Option.toArray(Option.fromNullishOr(handle.startedAt))) named.startedAt = startedAt
    for (const reaped of Option.toArray(Option.fromNullishOr(handle.reaped))) named.reaped = reaped
    return Option.some({ ...named, ...Struct.pick(handle, ["line", "lines", "call", "unsaved", "fate"]) })
  }
  return Match.valueTags(handle.phase, {
    Claimed: told,
    Delivered: told,
    Open: () => Option.none(),
    Settled: () => Option.none(),
    Cancelled: () => Option.none(),
    Handed: () => Option.none(),
  })
}

// ── The registry's RPC ──

/** What a cell reads of a handle at once: open, settled with its value (or `Unavailable`), or how else it stands. */
export const Unavailable = Schema.TaggedStruct("Unavailable", { reason: Schema.String })
export const Reading = Schema.Union([
  Schema.Struct({ state: Schema.Literal("open"), kind: Kind }),
  Schema.Struct({ state: Schema.Literal("settled"), disposition: Disposition, value: Schema.Union([Unavailable, Schema.Json]) }),
  Schema.Struct({ state: Schema.Literal("cancelled") }),
  /** Its call answered with work still running: `to` is that work, which tells its own end. */
  Schema.Struct({ state: Schema.Literal("handed"), to: Schema.String }),
  Schema.Struct({ state: Schema.Literal("unknown") }),
])
export type Reading = typeof Reading.Type

export const OpenAsk = Schema.Struct({ id: Schema.String, sessionID: Schema.String, kind: Kind, tool: Schema.optionalKey(Schema.String), routine: Schema.optionalKey(Schema.Boolean), note: Schema.optionalKey(Schema.String), startedAt: Schema.optionalKey(Schema.Number), ...Place })
/** Awaited before the cell's line runs. */
export const LineAsk = Schema.Struct({ id: Schema.String, line: Schema.Number, call: Schema.optionalKey(Schema.String), unsaved: Schema.optionalKey(Schema.Array(Schema.String)) })
/** `record`: the call's end as its kernel call's record has it (mods/kernel/operations.ts `Operation`), for its letter to carry. */
export const SettleAsk = Schema.Struct({
  id: Schema.String,
  outcome: Outcome,
  value: Schema.optionalKey(Schema.Json),
  to: Schema.optionalKey(Schema.String),
  record: Schema.optionalKey(Schema.Json),
  /** A cell waited on the handle (H13). */
  awaited: Schema.optionalKey(Schema.Boolean),
  /** The most characters a cell's value may have, as its kernel bounds an answer: a longer one is cut in its middle, with the same words. */
  viewChars: Schema.optionalKey(Schema.Number),
  /** True: this success is routine (a cell that printed nothing since its turn, has no value and called only routine tools): it starts no turn (H13). */
  routine: Schema.optionalKey(Schema.Boolean),
})
export const HandleAsk = Schema.Struct({ sessionID: Schema.String, id: Schema.String })
export const SessionAsk = Schema.Struct({ sessionID: Schema.String })
/** What an owner says once it left handles: the `ids` it was asked to leave, and the settles of those whose end it knew and no registry took. */
export const Left = Schema.Struct({ ids: Schema.Array(Schema.String), settles: Schema.Array(SettleAsk) })

/**
 * The registry's RPC, which the wakes serve and other mods call: `open(OpenAsk)` records a handle of this
 * server's (answers `{ opened }`, false for a deleted session or an id opened before; with `line` it is a running cell's row,
 * which goes once its end is told, so a cell's id is never opened again after it); `line(LineAsk)` moves a running
 * cell's row to the line about to run and answers `{ written }` once it is stored: false when the row is not open (the
 * cell was stopped, settled or never opened), and then the line must not run; `settle(SettleAsk)` its
 * end, once (H3); a lost cell's `value` is its words (`lostCell`); `get(HandleAsk)` answers a `Reading` at once; `list(SessionAsk)` the session's handles;
 * `cancel(HandleAsk)` an open one (`{ cancelled }`); `stopped(SessionAsk)` the owner's stop of the session
 * (`{ ids }`, each cancelled, no letter). Event `cancelled({ ids })`: the work of each is to be interrupted. Event
 * `lost({ ids })`: this registry is to tell each as lost with its owner. An owner that runs yet (plugins reloaded under a
 * turn keep their old instance until it ends) runs none of them on, leaves each shell it waited on to the host's notice,
 * and says so by `LEAVES`; the registry then tells the rest.
 */
export const HANDLES = {
  id: "dotfiles-opencode.wake.handles",
  methods: {
    open: { input: { type: "object" }, output: { type: "object" } },
    line: { input: { type: "object" }, output: { type: "object" } },
    settle: { input: { type: "object" }, output: { type: "object" } },
    get: { input: { type: "object" }, output: { type: "object" } },
    list: { input: { type: "object" }, output: { type: "object" } },
    cancel: { input: { type: "object" }, output: { type: "object" } },
    stopped: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {
    cancelled: { schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] } },
    lost: { schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] } },
    recorded: { schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] } },
  },
} as const

/**
 * The kernel's word to the registry as its plugin stops: event `stopped({ cells })`, a `LineAsk` for each cell that ran
 * on, after their last save, so a row names only what that save left out. An event and no call: a location that closes
 * refuses each call before it stops its plugins. The registry answers with its own event, `recorded({ ids })`.
 */
export const KERNEL = {
  id: "dotfiles-opencode.kernel.cells",
  methods: {},
  events: { stopped: { schema: { type: "object", properties: { cells: { type: "array", items: { type: "object" } } }, required: ["cells"] } } },
} as const
export const CellsStopped = Schema.Struct({ cells: Schema.Array(LineAsk) })

/**
 * An owner's answer to `lost`, which the kernel serves: event `left(Left)`. An event, as an instance whose plugins were
 * reloaded reaches the next one's registry by no call: a call goes only to its own instance's plugins.
 */
export const LEAVES = {
  id: "dotfiles-opencode.kernel.leaves",
  methods: {},
  events: {
    left: { schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } }, settles: { type: "array", items: { type: "object" } } }, required: ["ids", "settles"] } },
  },
} as const

// ── The wakes' entries, read as handles ──

/** An entry of the wakes model, as the handle list shows it. The wakes deliver it; the registry never does (H8). */
export interface EntryHandle {
  readonly id: string
  readonly session: string
  readonly kind: "timer" | "job" | "subagent"
  readonly state: "open" | "held" | "claimed"
  readonly deliverer: "wakes"
  readonly note: string
  readonly settlesAt?: number
  readonly repeats?: boolean
  readonly startsSession?: boolean
  readonly delivery?: string
}

const KINDS = { alarm: "timer", monitor: "job", job: "job", latch: "subagent" } as const

/** What an entry is for, in its setter's words: a latch's is its subagent's description. */
const noteOf = (entry: Entry): string => {
  if (entry.kind === "latch") return entry.subagent.description
  return entry.note
}

/** A read-only view of a wakes entry: its id, note and time; a fire recorded and not yet sent is `claimed` under its delivery id (C27). */
export const handleOfEntry = (entry: Entry): EntryHandle => {
  const shown: Types.Mutable<EntryHandle> = {
    id: entry.id,
    session: entry.sessionID,
    kind: KINDS[entry.kind],
    state: "open",
    deliverer: "wakes",
    note: noteOf(entry),
    settlesAt: dueOf(entry),
  }
  if (entry.kind === "latch") shown.state = "held"
  if (entry.kind === "alarm" && Option.isSome(Option.fromNullishOr(entry.everySeconds))) shown.repeats = true
  if (entry.kind === "monitor" && Option.isSome(Option.fromNullishOr(entry.repeat))) shown.repeats = true
  if (entry.kind === "alarm" && Option.isSome(Option.fromNullishOr(entry.newSession))) shown.startsSession = true
  if (entry.kind !== "latch")
    for (const firing of Option.toArray(Option.fromNullishOr(entry.firing))) {
      shown.state = "claimed"
      shown.delivery = firing.delivery
    }
  return shown
}
