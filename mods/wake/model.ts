// The wakes' handlers. Setting an alarm or a monitor stores it, registers its
// OS job and writes its row in OpenCode's automation store (mods/wake/SPEC.md):
// the row runs the alarm's fire at its time, or the monitor's check at its
// interval, while a server runs; the OS job (`due`) fires an alarm when none
// does. The row is the one schedule: what is pending is what has a running row.
// A due alarm's fire, or a monitor's check that met its condition, claims every
// alarm of its session due by then and every condition met, and sends them as
// one letter (a batch, mods/wake/Batch.tla): the batch is kept before it is
// sent, sent under its own id, then each of its wakes is settled; a batch a stop
// cut short goes again under its id at the next claim or start. A monitor's
// check runs in this server, outside its row's run and the session; a quiet
// check only keeps its output on the monitor. A latch and a job keep a timer
// of this server's.
//
// A notice (an alarm in notify mode) is claimed by the OS job's call the same
// way, so by either way one fired while its session's turn runs is kept, and
// sent as that turn's next request or the next turn's first is made (`rides`).
//
// An alarm that starts a session, and a fire recorded on its entry (by the OS
// job's call, or before the fold), go alone, as before: A fire is recorded on the entry, with its message's id,
// before it is sent, and settled (the entry removed, or a repeat moved to its
// next tick) once the session took it; a fire that stopped short goes again
// under the same id, and the session's inbox keeps one. Changes to the store
// are serialized; a delivery and a monitor's check run outside the lock. A
// server arms only the entries of its own directory: plugins run once per
// directory, the store is shared.
//
// While the Sabbath's rest is on (quiet.ts, mods/wake/QuietRest.tla) nothing of
// these starts a turn in an idle session, by whichever way it comes (a row, the
// OS job's call, a runner's announcement, the sweep, a start): what is due is
// kept and goes a minute after the rest ends, in the order it came due. The
// session's alarms and monitors go as one batch, placed by its first; each
// job's end goes as its own letter, and its record stays unclaimed till then,
// so the owner's call can still take it. An alarm that starts a session waits
// the same way, and one that repeats goes once for all the times it missed. The
// store has what is kept, so it stays kept though a turn or a server starts
// later. A session whose turn runs has nothing of its own held.
//
// A latch (latch.ts) is armed the same way, but at its time it asks the
// opener to decide it again, and is settled by the answer: opened goes, held
// waits for its new time, failed goes and tells the parent. Its child's mark
// follows each change.
//
// A job (job.ts) runs under the Runner, outside the server. Its entry has no
// OS job and no timer: the runner records the exit, then calls `due`, and the
// end is reconciled from that record (job-event.ts) at once. The runner also
// watches each live job's own directory (one watch per job, closed once its
// end is delivered) and announces its exit the same way, so a server whose
// runners call no service (the backstop off) hears the end too. The start
// reconciles every job of the directory, and one recovery sweep per server
// (RECOVER_MS while any job is kept) finds what nothing announced: a runner
// gone without an exit, a launch that never came up, an end whose call was
// lost, a fire that failed; it also drips progress. A job's end reaches its
// session once: by its letter, or, for a managed job (one this build
// started), by the owner's own `park`, `wait` or `kill` that returned it.
// A managed job's record (the runner's, shared by every location) decides
// both: a launch overdue and unclaimed is retired by taking its launch slot,
// never by the clock alone; the end is claimed by taking the first delivery
// slot (`delivering`, held by the owner's call or the letter, under one
// delivery id), and only the winner acts. An owner's call stays `delivering`
// until the host committed its answer (`answered`: its `execute.after` hook,
// its tool events, or the session's context read on reconcile); one that
// failed or was stopped hands the end to the letter under the same delivery
// id, which the host's inbox admits once. A check, the owner's stop from the
// TUI or an ancestor's kill take nothing. A legacy job keeps the old rule: a
// `wait` or `kill` that saw the end takes the entry.
import { FLEET_UNAVAILABLE } from "@dotfiles/decider/hold-reason"
import { Array as Arr, Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, FiberMap, FiberSet, Layer, Match, Option, Order, Predicate, Random, Semaphore, Struct } from "effect"
import { idOfTitle, minuteOf, type Schedule, scheduleOf, titleOf } from "./backstop.ts"
import {
  BOARD_TAIL,
  DRIP_MS,
  ENDED_SHOWN,
  ENDED_SHOWN_MS,
  endWords,
  jobShownOf,
  type JobShown,
  KILL_WAIT_MS,
  lastLines,
  type Launched,
  LOG_TAIL,
  over,
  RECOVER_MS,
  NEVER_STARTED,
  overdue,
  type JobRecord,
  type JobSpec,
  runOrStarting,
  STARTING,
  type Run,
} from "./job.ts"
import { type Holder, isJobID, type Slot, terminalOf } from "./job-event.ts"
import { endedFor, heldAgain, heldOn, heldOnFleet, noticeDue, type Over, stuckOf, toldAs, toldAtOf } from "./fleet-hold.ts"
import { type Latch, type LatchAsk, type Mark, markOf } from "./latch.ts"
import { quietReleaseAt } from "./quiet.ts"
import {
  alarmLetter,
  type BatchPart,
  batchLetter,
  dripLetter,
  excerpt,
  fleetHeldLetter,
  fleetOpenLetter,
  freshPrompt,
  jobLetter,
  jobTick,
  type JobView,
  latchFailedLetter,
  latchRemodelledLetter,
  latchWithdrawnLetter,
  LATE_MS,
  type Letter,
  lastLine,
  LINE_NOTE,
  monitorLetter,
  type Outcome,
  raisedWords,
  unguarded,
} from "./message.ts"
import { Automations, Backstop, type CallAnswer, Changes, Checks, Courier, type DeliveryRefused, Opener, type Row, type RowRun, type RowSpec, Runner, WakeStore } from "./service.ts"
import {
  type Alarm,
  type AlarmAsk,
  alarmOf,
  type Batch,
  type BatchMember,
  type Board,
  type Check,
  type Due,
  dueOf,
  type Entry,
  type Fired as FiredEntry,
  type Firing,
  fires,
  guarded,
  type Job,
  type JobAsk,
  jobOf,
  jobOfSpec,
  lastCheckOf,
  type Met,
  MIN_CHECK_EVERY_SECONDS,
  type Mode,
  type Monitor,
  type MonitorAsk,
  type MonitorState,
  monitorOf,
  moved,
  nextDueAt,
  type Notice,
  ofSessions,
  type Pending,
  type Place,
  shown,
  shownOf,
  specOf,
  stepOf,
  WakeRejected,
} from "./wake.ts"

/** Where this server is, and its timings. */
export interface Config {
  /** The directory whose entries this server arms. */
  readonly directory: string
  /** How long after an OS job called `due` its job is removed, so the removal does not stop the job's own run. */
  readonly settleMs?: number
  /** How often the recovery sweep looks at this directory's kept jobs; RECOVER_MS by default. */
  readonly recoverMs?: number
  /**
   * How the host's call `call` in `sessionID` went, by the session's own record: the owner's call that took a job's end
   * delivered it only once the host committed its answer. None: every call reads `unknown`.
   */
  readonly answered?: (sessionID: string, call: string, message?: string) => Effect.Effect<CallAnswer>
  /** Whether this location currently hosts the owner of a foreign job. Consulted only for recorded deliveries on startup. */
  readonly ownerHere?: (sessionID: string) => Effect.Effect<boolean>
  /** The server this model runs in, and whether a server (by its id) still runs: a call left running by one that does not can never be committed. None: none is known gone. */
  readonly server?: Server
}

/** A server that runs owners' calls: its id, and whether a server by id still runs (a fact of its process, not a timer). */
export interface Server {
  readonly id: string
  readonly live: (id: string) => Effect.Effect<boolean>
}

/** The host's call an owner's `park`, `wait` or `kill` answers: its call id, and the message it is part of. */
export interface HostCall {
  readonly id: string
  readonly message: string
}

const callKey = (sessionID: string, call: HostCall) => `${sessionID}/${call.message}/${call.id}`

const isDelivering = (record: JobRecord) =>
  Option.exists(Option.fromUndefinedOr(record.delivery), (slot) => slot.delivery.state === "delivering")

/** What a held call's settled fact makes of the end it holds: delivered by the answer, the letter's again, nobody's, or still held. */
type Fate = "answer" | "letter" | "nobody" | "held"

/** A field of the owner's call that holds an end; none while the letter holds it, or when the record names none. */
const heldBy = <A>(holder: Holder, field: (call: Exclude<Holder, { readonly kind: "letter" }>) => A): Option.Option<NonNullable<A>> =>
  Match.value(holder).pipe(
    Match.when({ kind: "letter" }, () => Option.none<NonNullable<A>>()),
    Match.orElse((call) => Option.fromNullishOr(field(call))),
  )


/** A session takes at most this many pending entries. */
export const MAX_PENDING = 20
/** A session runs at most this many jobs at once. */
export const MAX_JOBS = 20
/** A refused fire goes again after this long. */
export const RETRY_MS = 30_000
/** An opener that could not be asked (its plugin still loading, say) is asked again after this long. */
export const OPEN_RETRY_MS = 5_000
/** An opener that could not be asked again and again is asked no less often than this. */
export const OPEN_RETRY_MAX_MS = 60_000
/** A latch is asked again no sooner than this after an answer. */
export const MIN_RECHECK_MS = 1_000
/** A monitor's one check is stopped past this long. */
export const CHECK_TIMEOUT_MS = 60_000
/** How far ahead of now a row's instant is at least: OpenCode refuses an `at` time in the past. */
export const ROW_LEAD_MS = 250
/** How long a claim waits for its session's checks in flight, so a condition they meet shares its letter. */
export const JOIN_CHECKS_MS = 10_000

/** A wake a row of the automation store runs: an alarm or a monitor. */
type Rowed = Alarm | Monitor
const isRowed = (entry: Entry): entry is Rowed => entry.kind === "alarm" || entry.kind === "monitor"
/** What a row's name calls each. */
const ROW_WORDS = { alarm: "wake", monitor: "monitor" } as const
/** What each one's row runs. */
const ROW_RUN_OF = { alarm: "fire", monitor: "check" } as const
/** What each run is for. */
const ROW_KIND_OF = { fire: "alarm", check: "monitor" } as const

/** A wake as its row runs it: a monitor checks no more often than the floor. */
const floored = (entry: Rowed): Rowed => {
  if (entry.kind === "alarm") return entry
  return { ...entry, intervalSeconds: Math.max(MIN_CHECK_EVERY_SECONDS, entry.intervalSeconds) }
}

/** The time a monitor's met condition fired for: its match, or its deadline. */
const metTick = (monitor: Monitor, met: Met) => {
  if (met.outcome === "matched") return met.at
  return monitor.deadline
}

/** A monitor's condition after a check: a match (a repeat's only before its deadline), its deadline passed, or none. */
const metOf = (monitor: Monitor, step: { readonly fire: boolean; readonly state: MonitorState }, seen: { readonly at: number; readonly checks: number; readonly check: Check }): Option.Option<Met> => {
  if (step.fire && (Predicate.isUndefined(monitor.repeat) || seen.at < monitor.deadline)) return Option.some({ outcome: "matched", ...seen, ...step.state })
  if (seen.at >= monitor.deadline) return Option.some({ outcome: "timed-out", ...seen })
  return Option.none()
}

/** A batch's mode: it starts a turn when any of its wakes would, else it is a notice. */
const batchMode = (claimed: ReadonlyArray<{ readonly member: BatchMember }>): Mode => {
  if (claimed.some((each) => each.member.mode === "wake")) return "wake"
  return "notify"
}

/** What a claim, or one batch's delivery, did: as `due` answers it, and in a line. A notice kept for a request to read is `pending`. */
interface Went {
  readonly outcome: Due["outcome"]
  readonly line: string
}

/** What a claim that found nothing new did. */
const owedOnly = (owed: number): Went => {
  if (owed === 0) return { outcome: "gone", line: "nothing due" }
  return { outcome: "fired", line: `sent ${owed} owed` }
}

/** A refused delivery: nobody is left to take it, or the session did not take it now. */
const refusedAs = (gone: boolean) => {
  if (gone) return "gone" as const
  return "refused" as const
}

/** Recover a failure with `recover`; an interrupt stays one. */
const unlessInterrupted =
  <A, E, R>(recover: (cause: Cause.Cause<unknown>) => Effect.Effect<A, E, R>) =>
  (cause: Cause.Cause<unknown>): Effect.Effect<A, E, R> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
    return recover(cause)
  }
/** The longest one sleep: a timer far ahead wakes daily to look again, since the runtime's timers stop at about 24.8 days. */
const LONGEST_SLEEP_MS = 24 * 60 * 60 * 1000

/** What setting an entry gives the tool: the entry, the time it was set, and why it has no OS job, when it has none. */
export interface Placed<E extends Entry> {
  readonly entry: E
  readonly now: number
  readonly warning?: string
}

/** What setting a monitor gives the tool: also the words that say its interval was raised to the floor, when it was. */
export interface PlacedMonitor extends Placed<Monitor> {
  readonly raised: Option.Option<string>
}

/** What a session's wakes are, as the `wake_list` tool reads them. */
export interface Listed {
  readonly now: number
  readonly entries: ReadonlyArray<Entry>
  readonly notices: ReadonlyArray<Notice>
  /** Pending alarms of other sessions that start a session: named by `wake_list`, not cancellable from this one. */
  readonly foreign: ReadonlyArray<Alarm>
}

/** One job as `check`, `wait` and `kill` read it, and the time they read it. */
export interface Viewed {
  readonly now: number
  readonly view: JobView
}

/**
 * What `park`, `wait` and `kill` answer: the job as read, whether it is over, and whether this answer delivered its end
 * (the owner's call on a managed job, or a call that saw a legacy job's end): then no letter follows. An end not
 * delivered here reaches the session once, by its letter.
 */
/** A job of the `job` tool's list: its run, and the owner's call that holds its end while no fact settled it. */
export interface ListedJob {
  readonly job: Job
  readonly run: Run
  readonly held: Option.Option<string>
}

export interface Watched extends Viewed {
  readonly ended: boolean
  readonly delivered: boolean
}

export class WakesModel extends Context.Service<
  WakesModel,
  {
    readonly wake: (sessionID: string, ask: AlarmAsk) => Effect.Effect<Placed<Alarm>, WakeRejected>
    readonly monitor: (sessionID: string, ask: MonitorAsk) => Effect.Effect<PlacedMonitor, WakeRejected>
    /** Keep a held subagent start as a latch of `ask.sessionID`, its child made unprompted: the latch's id and child. */
    readonly latch: (ask: LatchAsk) => Effect.Effect<{ readonly id: string; readonly child: string }, WakeRejected>
    /** Start a job for the session (a subagent too) under the runner: the entry, and how it was launched. */
    readonly job: (sessionID: string, ask: JobAsk) => Effect.Effect<{ readonly job: Job; readonly launched: Launched }, WakeRejected>
    /** The session's jobs still kept (running, or not yet reported), and how each stands. */
    readonly jobs: (sessionID: string) => Effect.Effect<{ readonly now: number; readonly jobs: ReadonlyArray<ListedJob> }>
    /** What the TUI's dock and Jobs tab show of the session's jobs: each kept, and each this server saw end within ENDED_SHOWN_MS (at most ENDED_SHOWN), running first. */
    readonly board: (sessionID: string) => Effect.Effect<Board>
    /** The owner stops one of the session's running jobs (the TUI's kill); unlike `kill` it leaves the entry, so the end letter still wakes the session. */
    readonly stop: (sessionID: string, id: string) => Effect.Effect<void, WakeRejected>
    /** How a job of the session (or of a subagent below it) stands now, with its last progress lines and its log's tail. A read: it takes nothing. */
    readonly check: (sessionID: string, id: string) => Effect.Effect<Viewed, WakeRejected>
    /**
     * At once: the job's end if it is over (`delivered` when this answer is its delivery, so no letter follows), else
     * that it runs. `call` is the host's call this answers: the delivery stands once the host committed it
     * (`answered`); with none, once this returns.
     */
    readonly park: (sessionID: string, id: string, call?: HostCall) => Effect.Effect<Watched, WakeRejected>
    /** Wait up to `ms` for the job to end, woken by its end, not by a poll; `delivered` and `call` as for `park`. */
    readonly wait: (sessionID: string, id: string, ms: number, call?: HostCall) => Effect.Effect<Watched, WakeRejected>
    /** Stop the job, and wait a little for its end; `delivered` and `call` as for `park`. Whether a running job was asked to stop. */
    readonly kill: (sessionID: string, id: string, call?: HostCall) => Effect.Effect<Watched & { readonly asked: boolean }, WakeRejected>
    /**
     * A durable host tool event: `committed` (its answer is in the session) or `failed` (the letter takes over).
     */
    readonly answered: (sessionID: string, call: HostCall, outcome: "committed" | "failed") => Effect.Effect<void>
    /**
     * The session is about to be compacted, and `answer` reads each call in the view the compaction replaces: every
     * end a call of it holds is settled by that fact now, while the call is still in view (a compaction keeps the
     * stored part but takes it out of every later read).
     */
    readonly compacting: (sessionID: string, answer: (call: string, message?: string) => Effect.Effect<CallAnswer>) => Effect.Effect<void>
    /** Re-read held calls after a move or committed revert. The event itself proves nothing about a specific call. */
    readonly recheckOwner: (sessionID: string) => Effect.Effect<void>
    /** Cancel `id`, or every entry of the session when none is named; an unread notice named goes too, and a latch's child reads cancelled. A job is not cancelled: it is killed. The ids that went. */
    readonly cancel: (sessionID: string, id?: string) => Effect.Effect<ReadonlyArray<string>, WakeRejected>
    /**
     * Withdraw the latched start of `child` before it opens: its latch and OS job go, its child reads cancelled, and
     * the parent is told once who withdrew it, unless it was the parent. `by` is the session that asks; none is the
     * owner. Only an ancestor of the child or a root session (the owner's) may. The latch withdrawn, and its parent.
     */
    readonly withdraw: (child: string, by?: string) => Effect.Effect<{ readonly id: string; readonly parent: string }, WakeRejected>
    /**
     * Move the latched start of `child` to `model` and decide it on that model at once; this server arms it from now
     * on. The parent is told once, unless it moved it itself. The same callers as `withdraw`.
     */
    readonly remodel: (child: string, model: string, by?: string) => Effect.Effect<{ readonly id: string; readonly parent: string }, WakeRejected>
    readonly list: (sessionID: string) => Effect.Effect<Listed>
    /**
     * A step of the session is about to read its inbox (`first`: its turn's first): the notices kept since a turn of it
     * ran go now.
     */
    readonly rides: (sessionID: string, first: boolean) => Effect.Effect<void>
    /** What the trays of `sessionIDs` show. */
    readonly pending: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<Pending>
    /** An OS job's call, or a job runner's when its command exited: fire the entry when it is due here and not yet fired. */
    readonly due: (id: string) => Effect.Effect<Due>
    /** Arm this directory's entries (each one past due fires now, and says how late) and drop the OS jobs whose entry is gone. */
    readonly start: Effect.Effect<void>
    /** A deleted session's entries and notices go, and their OS jobs, and its jobs are killed; so does a latch whose child it was. */
    readonly forget: (sessionID: string) => Effect.Effect<void>
    /** The session read the notice delivered under `delivery`. */
    readonly read: (delivery: string) => Effect.Effect<void>
    /**
     * A row of the automation store runs: `fire` the alarm `wake`, or `check` the monitor `wake`. What the run did, in
     * one line, which the row keeps as its last output. `row` is the row that runs.
     */
    readonly row: (row: string, run: RowRun, wake: string) => Effect.Effect<string>
  }
>()("dotfiles-opencode/wake/WakesModel") {}

/** How one fire ended: settled (`done`, or `again` for a repeat's next tick), `gone` (nobody to take it), or `refused` (it goes again). */
type Fired = "done" | "again" | "gone" | "refused"

/** What a fire carries before its ids are minted. */
interface Made {
  readonly letter: Letter
  readonly tick: number
  readonly fresh?: Alarm["newSession"]
  /** A repeating monitor's match: the state its check left, kept with the fire, and the monitor goes on once it settles. */
  readonly again?: MonitorState
}

const SUBAGENT =
  "wake and monitor are for a root session: a subagent hands back when its turn ends, and nothing waits for its wake. Wait in a background shell command instead, which your parent waits on."

/** How far up its ancestors a session's job is reached from: a parent reads its subagent's job, so does the parent's parent. */
const MAX_ANCESTORS = 8

/**
 * Writes of latches, one at a time in the process: a root's latches may be armed by several directories' servers, each
 * with a lock of its own, and one server marks them all when it tells the root of a hold (`tellHeld`).
 */
const latching = Semaphore.makeUnsafe(1).withPermits(1)

/** Whether two models are one provider's. */
const sameProvider = (one = "", other = "") => one.split("/")[0] === other.split("/")[0]

/** How far above a latch's parent a session that steers it is looked for. */
const MAX_STEER_HOPS = 32

/** A call waiting on a job's end; `takes` when it is the owner's call on a managed job, which takes the end itself. */
/** Whether a job is managed (this build started it): its record, not its entry, decides its end. */
const managed = (spec: Pick<JobSpec, "generation">) => Option.isSome(Option.fromNullishOr(spec.generation))

const DAY_MS = 86_400_000

/**
 * The release (a minute after its end) of the last rest on at any time from `tick` to `now`, past or ahead: where what
 * came due at `tick` for an idle session goes, in its place. A rest is longer than a day and one comes each week, so a
 * look at each day of the last week finds it.
 */
const releaseSince = (tick: number, now: number): Option.Option<number> =>
  Arr.findFirst([now, ...Arr.range(1, 7).map((days) => now - days * DAY_MS).filter((at) => at > tick), tick], (at) => quietReleaseAt(at))

/** Until when an idle session's wake or job end that came due at `tick` is kept, seen at `now`; none when it may go now. */
const heldUntil = (tick: number, now: number): Option.Option<number> => Option.filter(releaseSince(tick, now), (releaseAt) => releaseAt > now)

/** A batch's release time, when it is a mode-"wake" batch kept over the Sabbath's rest. */
const releaseAtOf = (batch: Batch): Option.Option<number> => Option.fromNullishOr(batch.releaseAt)

/** The name of the batch that keeps a job's end over the rest: it has no members and is never sent; its `firedAt` is when the end came. */
const keptEndOf = (id: string) => `msg_rest_${id}`

/**
 * The time a letter the rest held for `tick` reads as sent at: a letter says a late one waited for a server, so one the rest held
 * is written as of its own time, unless no server ran at the release either.
 */
const writtenAt = (tick: number, now: number): number =>
  Option.match(quietReleaseAt(tick), {
    onNone: () => now,
    onSome: (releaseAt) => Match.value(now < releaseAt + LATE_MS).pipe(Match.when(true, () => tick), Match.orElse(() => now)),
  })

/** The letter `write` makes for a `tick` the rest held (`writtenAt`), its metadata saying when it truly went. */
const written = (tick: number, now: number, write: (at: number) => Letter): Letter => {
  const letter = write(writtenAt(tick, now))
  return { ...letter, metadata: { ...letter.metadata, firedAt: now, lateMs: Math.max(0, now - tick) } }
}

/** The letter `write` makes for a `tick` nothing held. */
const plain: typeof written = (_tick, now, write) => write(now)

const writerOf = (wasHeld: boolean): typeof written => {
  if (wasHeld) return written
  return plain
}

/** Where a managed job's letter went once sent (its session gone: nobody), and what its reconcile says. */
const SENT_TO = { sent: "letter", gone: "nobody" } as const
const SENT_OUTCOME = { sent: "fired", gone: "gone" } as const

/** A job as its end reads now: its entry (or one made from its spec), its runner's record, if any, and its view. */
interface Ended {
  readonly job: Job
  readonly record: Option.Option<JobRecord>
  readonly view: JobView
}

interface Waiter {
  signal: Deferred.Deferred<void>
  readonly takes: boolean
}

/** The alarm with no fire recorded and `dueAt` moved on. */
const advanced = (alarm: Alarm, dueAt: number): Alarm => ({
  kind: "alarm",
  id: alarm.id,
  sessionID: alarm.sessionID,
  directory: alarm.directory,
  mode: alarm.mode,
  note: alarm.note,
  setAt: alarm.setAt,
  dueAt,
  ...(alarm.everySeconds === undefined ? {} : { everySeconds: alarm.everySeconds }),
  ...(alarm.newSession === undefined ? {} : { newSession: alarm.newSession }),
})

const withFiring = (entry: FiredEntry, firing: Firing): FiredEntry =>
  entry.kind === "alarm" ? { ...entry, firing } : entry.kind === "monitor" ? { ...entry, firing } : { ...entry, firing }

/** The monitor with no fire recorded. */
const unfired = (monitor: Monitor): Monitor => {
  const { firing: _, ...rest } = monitor
  return rest
}

const ID_SPACE = 36 ** 6

export const layer = (config: Config) =>
  Layer.effect(
    WakesModel,
    Effect.gen(function* () {
      const store = yield* WakeStore
      const courier = yield* Courier
      const checks = yield* Checks
      const backstop = yield* Backstop
      const changes = yield* Changes
      const opener = yield* Opener
      const runner = yield* Runner
      const automations = yield* Automations
      const lock = yield* Semaphore.make(1)
      const locked = lock.withPermits(1)
      /** A latch read and written back: under the process's latch lock too. */
      const lockedLatches = <A, E, R>(body: Effect.Effect<A, E, R>) => latching(locked(body))
      const timers = yield* FiberMap.make<string>()
      /** Release timers for sessions whose mode-"wake" fires are kept over the Sabbath's rest. */
      const quiet = yield* FiberMap.make<string>()
      const later = yield* FiberSet.make()
      const settleMs = config.settleMs ?? 5000
      const recoverMs = config.recoverMs ?? RECOVER_MS
      /** Each monitor's check running now, by the monitor's id: one at a time, outside any row's run. */
      const checking = yield* FiberMap.make<string>()
      /** The claims an alarm's row started, run on in this server so the row's run ends at once. */
      const claims = yield* FiberSet.make()
      /** Claims and their batches' deliveries go one at a time, so a wake is claimed once. */
      const claiming = (yield* Semaphore.make(1)).withPermits(1)
      /** The jobs this server has seen, by id, with their session: the board shows one for a while after its entry went. */
      const seenJobs = new Map<string, string>()

      const sleepUntil = (at: number) =>
        Effect.gen(function* () {
          for (;;) {
            const now = yield* Clock.currentTimeMillis
            if (now >= at) return
            yield* Effect.sleep(Duration.millis(Math.min(at - now, LONGEST_SLEEP_MS)))
          }
        })

      // ── The OS backstop ──

      /** Register the entry's OS job; why not, when it was refused. */
      const guard = (entry: Entry, schedule: Schedule = scheduleOf(entry)) =>
        backstop.register({ id: entry.id, title: titleOf(entry.id), directory: entry.directory }, schedule).pipe(
          Effect.as(undefined),
          Effect.catchTag("BackstopRefused", (refused) =>
            Effect.logWarning("wake: no OS backstop", { id: entry.id, message: refused.message }).pipe(Effect.as(unguarded(refused.message))),
          ),
        )

      /** Drop the entry's OS job; with `defer`, after the job's own run had time to end. A job's entry has none. */
      const dropJob = (id: string, defer: boolean) => {
        if (isJobID(id)) return Effect.void
        const drop = backstop.remove(titleOf(id)).pipe(
          Effect.catchTag("BackstopRefused", (refused) => Effect.logWarning("wake: an OS job was not removed", { id, message: refused.message })),
        )
        return defer ? FiberSet.run(later, Effect.sleep(Duration.millis(settleMs)).pipe(Effect.andThen(drop))).pipe(Effect.asVoid) : drop
      }

      /**
       * Whether a fire's job may be running as it settles: a fire at or past the
       * job's minute (a late one, made by the start the job itself brought up).
       * Removing a running launchd job kills it mid-call, so its removal waits.
       */
      const mayRun = (firing: Firing) => firing.firedAt >= minuteOf(firing.tick)

      // ── Firing ──

      /** Record the fire on the entry (once: a fire recorded before is kept), and a `notify`'s notice, under the lock; undefined when there is no entry or nothing to fire. */
      const record = (id: string, make: (entry: FiredEntry, now: number) => Made | undefined) =>
        locked(
          Effect.gen(function* () {
            const entry = yield* store.read(id)
            if (entry === undefined || !fires(entry)) return undefined
            if (entry.firing !== undefined) return { entry, firing: entry.firing }
            const now = yield* Clock.currentTimeMillis
            const made = make(entry, now)
            if (made === undefined) return undefined
            const delivery = yield* courier.newDelivery
            const session = made.fresh === undefined ? undefined : yield* courier.newSession
            const firing: Firing = {
              delivery,
              ...(session === undefined ? {} : { session }),
              text: made.fresh === undefined || entry.kind !== "alarm" ? made.letter.text : freshPrompt(entry, made.fresh, made.tick, writtenAt(made.tick, now)),
              description: made.letter.description,
              metadata: { ...made.letter.metadata },
              firedAt: now,
              tick: made.tick,
              ...(made.again === undefined ? {} : { again: true }),
            }
            const kept: FiredEntry =
              made.again !== undefined && entry.kind === "monitor" ? { ...entry, ...made.again, fired: (entry.fired ?? 0) + 1 } : entry
            const fired = withFiring(kept, firing)
            yield* store.write(fired)
            // A notice is left before the fire is sent: a running turn may read the message, and say so, before the send returns.
            if (entry.mode === "notify")
              yield* store.writeNotice({
                delivery,
                wakeID: entry.id,
                sessionID: entry.sessionID,
                directory: entry.directory,
                description: firing.description,
                firedAt: now,
              })
            return { entry: fired, firing }
          }),
        )

      /** Send the recorded fire into its session, or start the session it names. */
      const send = (entry: FiredEntry, firing: Firing): Effect.Effect<void, DeliveryRefused> =>
        entry.kind === "alarm" && entry.newSession !== undefined && firing.session !== undefined
          ? courier.start({ sessionID: firing.session, directory: entry.newSession.directory, delivery: firing.delivery, text: firing.text })
          : courier.deliver(entry.sessionID, firing.delivery, { text: firing.text, description: firing.description, metadata: firing.metadata }, entry.mode === "wake", entry.mode === "notify")

      /** The fire reached its session: move a repeat on or drop the entry. Only the fire still recorded settles. */
      const settle = (id: string, firing: Firing, defer: boolean) =>
        locked(
          Effect.gen(function* () {
            const entry = yield* store.read(id)
            if (entry === undefined || !fires(entry) || entry.firing?.delivery !== firing.delivery) return "done" as const
            if (entry.kind === "alarm" && entry.everySeconds !== undefined) {
              const next = advanced(entry, nextDueAt(firing.tick, entry.everySeconds, firing.firedAt))
              yield* store.write(next)
              const schedule = scheduleOf(next)
              if (!schedule.recurring) yield* guard(next, schedule)
              yield* rowAgain(next, next.dueAt)
              yield* changes.changed(entry.sessionID)
              return "again" as const
            }
            if (entry.kind === "monitor" && firing.again === true) {
              yield* store.write(unfired(entry))
              yield* changes.changed(entry.sessionID)
              return "again" as const
            }
            yield* store.remove(id)
            yield* removeRows(entry)
            yield* dropJob(id, defer || mayRun(firing))
            yield* changes.changed(entry.sessionID)
            return "done" as const
          }),
        )

      /** Drop an entry whose session is gone, its job, and the notice its fire left. */
      const abandon = (id: string, firing: Firing, defer: boolean) =>
        locked(
          Effect.gen(function* () {
            const entry = yield* store.read(id)
            yield* store.removeNotice(firing.delivery)
            yield* store.remove(id)
            if (Predicate.isNotUndefined(entry)) yield* removeRows(entry)
            yield* dropJob(id, defer || mayRun(firing))
            if (entry !== undefined) yield* changes.changed(entry.sessionID)
          }),
        )

      /** Record, send and settle one fire. */
      const fire = (id: string, make: (entry: FiredEntry, now: number) => Made | undefined, defer: boolean): Effect.Effect<Fired> =>
        Effect.gen(function* () {
          const recorded = yield* record(id, make)
          if (recorded === undefined) return "gone" as const
          yield* changes.changed(recorded.entry.sessionID)
          const sent = yield* send(recorded.entry, recorded.firing).pipe(
            Effect.as("sent" as const),
            Effect.catchTag("DeliveryRefused", (refused) =>
              refused.gone
                ? abandon(id, recorded.firing, defer).pipe(Effect.as("gone" as const))
                : Effect.logWarning("wake: the session did not take a fire; it goes again", { id, message: refused.message }).pipe(Effect.as("refused" as const)),
            ),
          )
          if (sent !== "sent") return sent
          return yield* settle(id, recorded.firing, defer)
        })

      const alarmFire = (entry: FiredEntry, now: number): Made | undefined => {
        if (entry.kind !== "alarm") return undefined
        const next = entry.everySeconds === undefined ? undefined : nextDueAt(entry.dueAt, entry.everySeconds, now)
        return {
          // One that starts a session is the only alarm the rest holds outside a batch.
          letter: writerOf(Predicate.isNotUndefined(entry.newSession))(entry.dueAt, now, (at) => alarmLetter(entry, entry.dueAt, at, next)),
          tick: entry.dueAt,
          ...(entry.newSession === undefined ? {} : { fresh: entry.newSession }),
        }
      }

      // ── Jobs ──

      /** How a job's record stands: its run, its log's tail, and its progress from byte `from` (a letter's: what is not yet delivered) or all of it (a check's: the last lines). */
      const viewFrom = (record: JobRecord, from: number) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const progress = yield* runner.drip(record.spec.id, from)
          const view: JobView = {
            spec: record.spec,
            run: record.run,
            log: record.log,
            unit: record.unit,
            logTail: yield* runner.tail(record.spec.id, LOG_TAIL),
            progress: lastLines(progress.text),
            event: terminalOf(record.spec, record.run, now),
          }
          return view
        })

      /** How a job stands now; undefined for an id the runner never launched. */
      const viewOf = (id: string, from = 0) =>
        Effect.gen(function* () {
          const record = yield* runner.read(id)
          if (record === undefined) return undefined
          return yield* viewFrom(record, from)
        })

      /** The job ends the rest kept that go now (`releaseKept`): nothing holds them any more. */
      const releasing = new Set<string>()

      const endLetter = (job: Job, view: JobView, now: number): Letter => writerOf(releasing.has(job.id))(jobTick(view.run, now), now, (at) => jobLetter(job, view, at))

      const jobFire =
        (view: JobView) =>
        (entry: FiredEntry, now: number): Made | undefined =>
          entry.kind === "job" ? { letter: endLetter(entry, view, now), tick: jobTick(view.run, now) } : undefined

      /** A fresh id for one write of a job's delivery record (the courier's next message id, never reused). */
      const fresh = courier.newDelivery

      /** The newest slot of a job's delivery record; none before its end was claimed, or for an id the runner never launched. */
      const slotIn = (id: string) => runner.read(id).pipe(Effect.map((record) => Option.flatMapNullishOr(Option.fromNullishOr(record), (found) => found.delivery)))

      /**
       * A job as its end reads now, from its record, or from its entry when the runner has none. A job of this directory
       * still starting past its grace is retired first, unless a runner claimed it before: the launch slot says which,
       * and the grace only says when to try. None for an id with neither.
       */
      const endOf = (id: string, entry: Option.Option<Job>) =>
        Effect.gen(function* () {
          const before = Option.fromNullishOr(yield* runner.read(id))
          const found = Option.orElse(Option.map(before, (record) => record.spec), () => Option.map(entry, specOf))
          if (Option.isNone(found)) return Option.none<Ended>()
          const spec = found.value
          const now = yield* Clock.currentTimeMillis
          const retiring = spec.directory === config.directory && overdue(runOrStarting(Option.map(before, (record) => record.run)), spec.setAt, now)
          const record = yield* Match.value(retiring).pipe(
            Match.when(true, () => runner.retire(id).pipe(Effect.andThen(runner.read(id)), Effect.map(Option.fromNullishOr))),
            Match.orElse(() => Effect.succeed(before)),
          )
          const job = Option.getOrElse(entry, () => jobOfSpec(spec))
          if (Option.isSome(record)) return Option.some<Ended>({ job, record, view: yield* viewFrom(record.value, job.dripped) })
          // The runner has no record of it (its launch never wrote one): retired, it never started, and never will.
          const run = Match.value(retiring).pipe(Match.when(true, () => NEVER_STARTED), Match.orElse(() => STARTING))
          return Option.some<Ended>({ job, record, view: { spec, run, log: "", logTail: "", progress: "", event: terminalOf(spec, run, now) } })
        })

      /** Deliver the progress written since the last delivery, at most once per DRIP_MS, starting no turn. */
      const drip = (job: Job) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if (now - job.drippedAt < DRIP_MS) return
          const written = yield* runner.drip(job.id, job.dripped)
          const lines = lastLines(written.text)
          if (lines === "") return
          const moved = yield* locked(
            Effect.gen(function* () {
              const current = yield* store.read(job.id)
              if (current?.kind !== "job" || current.firing !== undefined || current.dripped !== job.dripped) return false
              yield* store.write({ ...current, dripped: written.offset, drippedAt: now })
              return true
            }),
          )
          if (!moved) return
          // At most once: progress is moved past before it is sent, so a lost one is not sent twice; the end letter carries what follows.
          const delivery = yield* courier.newDelivery
          yield* courier
            .deliver(job.sessionID, delivery, dripLetter(job, lines, now), false)
            .pipe(Effect.catchTag("DeliveryRefused", (refused) => Effect.logWarning("wake: a job's progress did not reach its session", { id: job.id, message: refused.message })))
        })

      /** Each job's own lock: its end is reconciled, handed to an owner's call and settled one at a time. */
      const jobLocks = new Map<string, Semaphore.Semaphore>()
      const serially =
        (id: string) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
          Effect.suspend(() => {
            const held = jobLocks.get(id) ?? Semaphore.makeUnsafe(1)
            jobLocks.set(id, held)
            return held.withPermits(1)(effect)
          })

      /**
       * The calls waiting on a job's end in this server (`wait`, a `kill` waiting for the stop), each registered before
       * it reads the job, so an end that comes between the read and the wait still reaches it. An owner's managed wait
       * takes the end itself: while one waits, a reconcile rings it instead of firing the letter.
       */
      const waiters = new Map<string, Set<Waiter>>()
      const ring = (id: string) =>
        Effect.sync(() => {
          for (const waiter of waiters.get(id) ?? []) Deferred.doneUnsafe(waiter.signal, Effect.void)
        })
      const taking = (id: string) => [...(waiters.get(id) ?? [])].some((waiter) => waiter.takes)

      // ── The recovery sweep: one per server ──

      /** Jobs to reconcile again, by when: a refused or failed fire, a call that left. */
      const retries = new Map<string, number>()
      /** When the sweep next looks at this directory's running jobs; none while none runs. */
      let sweepAt = Option.none<number>()
      let kicked = Deferred.makeUnsafe<void>()
      const kick = Effect.sync(() => void Deferred.doneUnsafe(kicked, Effect.void))
      /** Reconcile `id` again `ms` from now (the earliest asked wins), by the sweep's fiber. */
      const again = (id: string, ms: number) =>
        Effect.gen(function* () {
          const at = (yield* Clock.currentTimeMillis) + ms
          if (!Option.exists(Option.fromNullishOr(retries.get(id)), (before) => before <= at)) retries.set(id, at)
          yield* kick
        })

      /**
       * Follow a job of this server's: its runner watches for its exit and announces it, which asks the sweep's fiber to
       * reconcile it at once; then it is reconciled now (an end before the watch opened). The watch only announces: the
       * end is read from the runner's files and delivered by the one path below, so the runner's call, the watch and
       * the sweep in any order deliver it once. A job the host cannot watch is left to the sweep.
       */
      const follow = (id: string) =>
        runner
          .watch(id, () => {
            retries.set(id, 0)
            Deferred.doneUnsafe(kicked, Effect.void)
          })
          .pipe(Effect.andThen(again(id, 0)))

      // ── The rest's hold of a job's end ──

      const busyIn = (sessionID: string) => courier.busy(sessionID).pipe(Effect.orElseSucceed(() => false))

      /** Keep the job's end in the store, so a server that starts later still has its time and its release. */
      const keepEnd = (job: Job, tick: number, releaseAt: number) =>
        store
          .writeBatch({
            delivery: keptEndOf(job.id),
            sessionID: job.sessionID,
            directory: job.directory,
            mode: "wake",
            text: `Job ${job.id} ended over the Sabbath's rest.`,
            description: job.note,
            metadata: { keptEnd: job.id },
            firedAt: tick,
            members: [],
            releaseAt,
          })
          .pipe(Effect.andThen(armQuiet(job.sessionID, releaseAt)))

      /** Whether the job's letter waits for the rest's end: kept before, or it would start a turn in an idle session now. */
      const endKept = (job: Job, tick: number): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (releasing.has(job.id)) return false
          const kept = Option.flatMap(Arr.findFirst(yield* store.batches, (batch) => batch.delivery === keptEndOf(job.id)), releaseAtOf)
          if (Option.isSome(kept)) {
            yield* armQuiet(job.sessionID, kept.value)
            return true
          }
          const until = heldUntil(tick, yield* Clock.currentTimeMillis)
          if (Option.isNone(until) || (yield* busyIn(job.sessionID))) return false
          yield* keepEnd(job, tick, until.value)
          return true
        })

      /** Whether this server's start has gathered the ends of its jobs. */
      let gathered = false

      /** The ends of `jobs` that a rest on now, or since they came, places: kept for an idle session until its release (now, when it passed). */
      const gatherEnds = (jobs: ReadonlyArray<Job>) =>
        Effect.forEach(
          jobs,
          (job) =>
            Effect.gen(function* () {
              if (yield* busyIn(job.sessionID)) return
              const run = Option.map(Option.fromNullishOr(yield* runner.read(job.id)), (record) => record.run)
              if (!Option.exists(run, over)) return
              const now = yield* Clock.currentTimeMillis
              const tick = Option.match(run, { onNone: () => now, onSome: (each) => jobTick(each, now) })
              yield* Option.match(releaseSince(tick, now), { onNone: () => Effect.void, onSome: (releaseAt) => keepEnd(job, tick, releaseAt) })
            }).pipe(Effect.catchCause((cause) => Effect.logWarning("wake: a job's record could not be read at the start; it is reconciled", { id: job.id, cause: Cause.pretty(cause) }))),
          { discard: true },
        )

      /** The job's entry goes, its watch closes, and its session's board reads again when an entry went. */
      const tidy = (id: string) =>
        Effect.gen(function* () {
          const gone = yield* locked(
            Effect.gen(function* () {
              const entry = yield* store.read(id)
              if (entry?.kind !== "job") return Option.none<Job>()
              yield* store.remove(id)
              return Option.some(entry)
            }),
          )
          yield* runner.unwatch(id)
          yield* Option.match(gone, { onNone: () => Effect.void, onSome: (entry) => changes.changed(entry.sessionID) })
        })

      /** Whether the host committed the owner's call that took a job's end; `unknown` with no way to ask. */
      const ask = (holder: Exclude<Holder, { readonly kind: "letter" }>, call: string): Effect.Effect<CallAnswer> =>
        Option.match(Option.fromNullishOr(config.answered), { onNone: () => Effect.succeed<CallAnswer>("unknown"), onSome: (answered) => answered(holder.sessionID, call, holder.message) })

      /**
       * Send a managed job's letter under the delivery id its record holds (`version` its slot): the session keeps one
       * message per id, so whoever sends it again sends nothing new. Then the record reads delivered (one writer wins;
       * a loser has nothing left to do) and the entry goes.
       */
      const post = (job: Job, view: JobView, version: number, delivery: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const sent = yield* courier.deliver(job.sessionID, delivery, endLetter(job, view, now), true).pipe(
            Effect.as("sent" as const),
            Effect.catchTag("DeliveryRefused", (refused) =>
              Match.value(refused.gone).pipe(
                Match.when(true, () => Effect.succeed("gone" as const)),
                Match.orElse(() => Effect.logWarning("wake: the session did not take a job's letter; it goes again", { id: job.id, message: refused.message }).pipe(Effect.as("refused" as const))),
              ),
            ),
          )
          if (sent === "refused") {
            yield* again(job.id, RETRY_MS)
            return "refused" as const
          }
          yield* runner.advance(job.id, version, { state: "delivered", delivery, attempt: yield* fresh, to: SENT_TO[sent] })
          yield* tidy(job.id)
          return SENT_OUTCOME[sent]
        })

      const forgetCall = (holder: Holder) => {
        if (holder.kind === "letter") return
        const key = Option.zipWith(Option.fromUndefinedOr(holder.call), Option.fromUndefinedOr(holder.message), (id, message) => callKey(holder.sessionID, { id, message }))
        for (const each of Option.toArray(key)) calls.delete(each)
      }

      /** Write the job's record delivered at `version` (a loser has nothing to do), and its entry goes. */
      const delivered = (id: string, slot: Slot, to: "answer" | "nobody") =>
        Effect.gen(function* () {
          yield* runner.advance(id, slot.version, { state: "delivered", delivery: slot.delivery.delivery, attempt: yield* fresh, to })
          if (slot.delivery.state === "delivering") forgetCall(slot.delivery.holder)
          yield* tidy(id)
          return "gone" as const
        })

      /**
       * A managed job's end, delivered by its record: whoever acts writes the next slot first, and does nothing when it
       * loses. No slot yet: the letter claims it and goes. The letter holds it: it goes again under its id. The owner's
       * call holds it: the host says how that call went: committed, the end was delivered; failed (or the session gone),
       * the letter takes over under the same delivery id (nobody if deleted). A letter waits for the rest's end (`endKept`). Still running in a live server, missing
       * from a pruned view, or unreadable: keep the obligation and ask again.
       */
      const deliver = (job: Job, view: JobView, slot: Option.Option<Slot>): Effect.Effect<Due["outcome"]> =>
        Effect.gen(function* () {
          const tick = jobTick(view.run, yield* Clock.currentTimeMillis)
          if (Option.isNone(slot)) {
            if (yield* endKept(job, tick)) return "pending" as const
            const delivery = yield* courier.newDelivery
            if (!(yield* runner.advance(job.id, 0, { state: "delivering", delivery, attempt: yield* fresh, holder: { kind: "letter" } }))) return "pending" as const
            return yield* post(job, view, 1, delivery)
          }
          const held = slot.value.delivery
          if (held.state === "delivered") {
            yield* runner.stabilize(job.id)
            yield* tidy(job.id)
            return "gone" as const
          }
          const holder = held.holder
          if (holder.kind === "letter") {
            if (yield* endKept(job, tick)) return "pending" as const
            yield* runner.stabilize(job.id)
            return yield* post(job, view, slot.value.version, held.delivery)
          }
          const call = Option.fromNullishOr(holder.call)
          if (Option.isNone(call)) return "pending" as const
          const fate = yield* fateOf(holder, call.value, yield* ask(holder, call.value))
          if (fate === "answer" || fate === "nobody") return yield* delivered(job.id, slot.value, fate)
          if (fate === "held") {
            // A moved session may be the only open location. Keep asking under the same recovery scheduler.
            if (job.directory !== config.directory) yield* again(job.id, recoverMs)
            return "pending" as const
          }
          if (!(yield* toLetter(job.id, slot.value))) return "pending" as const
          if (yield* endKept(job, tick)) return "pending" as const
          return yield* post(job, view, slot.value.version + 1, held.delivery)
        })

      /**
       * The host's fact on the owner's call that holds an end, and what it makes of it: committed, the answer delivered
       * it; failed (an error or a stop), or still running in a server that no longer runs (no answer of it can be
       * committed any more), the letter takes it again under the same delivery id; the session gone, nobody. Running
       * in a live server, or unknown (the call out of the view this read had), it stays held: asked again at the next
       * reconcile, and shown held in the job list. No timer decides it.
       */
      const statedFate = (said: CallAnswer): Fate =>
        Match.value(said).pipe(
          Match.when("committed", (): Fate => "answer"),
          Match.when("failed", (): Fate => "letter"),
          Match.when("missing", (): Fate => "letter"),
          Match.when("gone", (): Fate => "nobody"),
          Match.orElse((): Fate => "held"),
        )

      const fateOf = (holder: Exclude<Holder, { readonly kind: "letter" }>, call: string, said: CallAnswer): Effect.Effect<Fate> =>
        Effect.gen(function* () {
          if (said !== "running" || !(yield* goneServer(holder))) return statedFate(said)
          // The old process might have committed between our first read and its death. Read again after proving death.
          const final = yield* ask(holder, call)
          if (final === "running") return "letter"
          return statedFate(final)
        })

      /** Whether the server that ran a held call is known to run no more. */
      const goneServer = (holder: Holder) =>
        Option.match(
          Option.zipWith(heldBy(holder, (call) => call.server), Option.fromNullishOr(config.server), (id, server) => ({ id, server })),
          { onNone: () => Effect.succeed(false), onSome: ({ id, server }) => Effect.map(server.live(id), (live) => !live) },
        )

      /** The letter takes the end a call held at `slot` again, under its delivery id; whether this write took it. */
      const toLetter = (id: string, slot: Slot) =>
        Effect.gen(function* () {
          const held = slot.delivery
          if (held.state !== "delivering") return false
          const taken = yield* runner.advance(id, slot.version, { state: "delivering", delivery: held.delivery, attempt: yield* fresh, holder: { kind: "letter" } })
          forgetCall(held.holder)
          return taken
        })

      /**
       * Settle by `decide` each end a call of `sessionID` holds, including jobs started before a location move:
       * its fate written now, a letter then sent by the job's reconcile.
       */
      const settleHeld = (sessionID: string, decide: (holder: Exclude<Holder, { readonly kind: "letter" }>, call: string) => Effect.Effect<Fate>) =>
        Effect.gen(function* () {
          const ids = yield* runner.owed({ sessionID })
          yield* Effect.forEach(
            ids,
            (id) =>
              serially(id)(
                Effect.gen(function* () {
                  const slot = yield* slotIn(id)
                  if (Option.isNone(slot) || slot.value.delivery.state !== "delivering") return
                  const holder = slot.value.delivery.holder
                  if (holder.kind === "letter" || holder.sessionID !== sessionID) return
                  const call = Option.fromNullishOr(holder.call)
                  if (Option.isNone(call)) return
                  const fate = yield* decide(holder, call.value)
                  if (fate === "answer" || fate === "nobody") yield* delivered(id, slot.value, fate)
                  if (fate === "letter") yield* toLetter(id, slot.value)
                }),
              ).pipe(
                Effect.catchCause((cause) => Effect.logWarning("wake: a held job end could not settle", { id, cause: String(cause) })),
                Effect.andThen(again(id, 0)),
              ),
            { discard: true },
          )
        })

      /** The owner's call that held a job's end could not hand it over (it failed, or was stopped): the letter takes over under the same delivery id. */
      const handBack = (id: string) =>
        serially(id)(
          Effect.gen(function* () {
            const slot = yield* slotIn(id)
            if (Option.isNone(slot) || slot.value.delivery.state !== "delivering" || slot.value.delivery.holder.kind === "letter") return
            yield* toLetter(id, slot.value)
          }),
        ).pipe(Effect.andThen(again(id, 0)))

      /** A legacy job's end (an older build's entry): its fire on the entry, as that build kept it. */
      const fireLegacy = (id: string, make: (entry: FiredEntry, now: number) => Made | undefined) =>
        Effect.gen(function* () {
          const fired = yield* fire(id, make, false)
          if (fired === "refused") {
            yield* again(id, RETRY_MS)
            return "refused" as const
          }
          return Match.value(fired).pipe(Match.when("gone", () => "gone" as const), Match.orElse(() => "fired" as const))
        })

      const legacyEnd = (job: Job, view: JobView) =>
        Effect.gen(function* () {
          if (yield* endKept(job, jobTick(view.run, yield* Clock.currentTimeMillis))) return "pending" as const
          return yield* fireLegacy(job.id, jobFire(view))
        })

      /**
       * A job's end, reconciled from what its runner recorded: a managed job's by its record (`deliver`), unless an
       * owner's call here waits to take it; a legacy job's, or one the runner has no record of, by a fire recorded on its
       * entry, which goes again under its id. A failure (a write that died, a session that refused) leaves things as
       * they were and asks again.
       */
      const reconcile = (id: string, look: { readonly drip?: boolean } = {}): Effect.Effect<Due["outcome"]> =>
        serially(id)(
          Effect.gen(function* () {
            const found = Option.fromNullishOr(yield* store.read(id))
            if (Option.exists(found, (each) => each.kind !== "job")) return "pending" as const
            const entry = Option.filter(found, (each): each is Job => each.kind === "job")
            const recorded = Option.filter(entry, (job) => job.directory === config.directory && Option.isSome(Option.fromNullishOr(job.firing)))
            if (Option.isSome(recorded)) {
              if (yield* endKept(recorded.value, recorded.value.firing?.tick ?? recorded.value.setAt)) return "pending" as const
              return yield* fireLegacy(id, () => undefined)
            }
            const read = yield* endOf(id, entry)
            if (Option.isNone(read)) return "gone" as const
            const ended = read.value
            // A moved owner's held delivery can settle here, but this location must not start attending a foreign job.
            if (ended.view.spec.directory !== config.directory && !Option.exists(ended.record, isDelivering)) return "pending" as const
            if (!over(ended.view.run)) {
              yield* Effect.forEach(Option.toArray(Option.filter(entry, () => look.drip === true)), drip, { discard: true })
              return "pending" as const
            }
            if (taking(id)) {
              yield* ring(id)
              return "pending" as const
            }
            // A managed job's end is its record's to deliver; a legacy job's, its entry's; one with neither is gone.
            const delivery = Option.flatMap(Option.filter(ended.record, () => managed(ended.view.spec)), (record) => Option.some(Option.fromNullishOr(record.delivery)))
            const outcome = yield* Option.match(delivery, {
              onSome: (slot) => deliver(ended.job, ended.view, slot),
              onNone: () => Option.match(entry, { onNone: () => Effect.succeed("gone" as const), onSome: (job) => legacyEnd(job, ended.view) }),
            })
            yield* ring(id)
            return outcome
          }),
        ).pipe(
          // Its end delivered (or its entry gone): its watch closes.
          Effect.tap((outcome) => runner.unwatch(id).pipe(Effect.when(Effect.succeed(outcome === "fired" || outcome === "gone")))),
          Effect.catchCause((cause) =>
            Effect.logWarning("wake: a job's end did not settle; it is reconciled again", { id, cause: String(cause) }).pipe(
              Effect.andThen(again(id, RETRY_MS)),
              Effect.as("pending" as const),
            ),
          ),
        )

      /** The sweep's one pass: the retries due, then, once a sweep's time came, every job of this directory still kept. */
      const sweep = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        for (const [id, at] of retries) {
          if (at > now) continue
          retries.delete(id)
          yield* reconcile(id, { drip: true })
        }
        const entries = yield* store.entries
        // A watch whose entry went by another path (a store edited under it) closes here.
        const ids = new Set(entries.map((entry) => entry.id))
        for (const id of yield* runner.watching) if (!ids.has(id)) yield* runner.unwatch(id)
        // This directory's jobs still kept, and its managed jobs whose delivery is still owed (an owner's call that took
        // the end and has not handed it over, after its entry went).
        const kept = [
          ...new Set([...entries.filter((entry) => entry.kind === "job" && entry.directory === config.directory).map((entry) => entry.id), ...(yield* runner.owed({ directory: config.directory }))]),
        ]
        if (kept.length === 0) sweepAt = Option.none()
        else if (Option.isNone(sweepAt)) sweepAt = Option.some(now + recoverMs)
        else if (now >= sweepAt.value) {
          sweepAt = Option.some(now + recoverMs)
          for (const id of kept) yield* reconcile(id, { drip: true })
        }
        const next = Math.min(Option.getOrElse(sweepAt, () => Number.POSITIVE_INFINITY), ...retries.values())
        return Option.map(Option.liftPredicate(next, Number.isFinite), (at) => Math.max(0, at - now))
      })

      /** The sweep's fiber: a pass, then sleep until the next one is due or a kick comes; with nothing kept, only a kick wakes it. */
      const recovery = Effect.gen(function* () {
        for (;;) {
          kicked = Deferred.makeUnsafe<void>()
          const signal = kicked
          const delay = yield* sweep.pipe(Effect.catchCause((cause) => Effect.logWarning("wake: the job sweep failed", { cause: String(cause) }).pipe(Effect.as(Option.some(RETRY_MS)))))
          yield* Option.match(delay, {
            onNone: () => Deferred.await(signal),
            onSome: (ms) => Effect.raceFirst(Deferred.await(signal), Effect.sleep(Duration.millis(ms))),
          })
        }
      })

      /** The job's home and the moved owner's destination can resume a recorded delivery at startup. */
      const resumeOwed = (entries: ReadonlyArray<Entry>, own: ReadonlyArray<Entry>) =>
        Effect.gen(function* () {
          const owed = yield* runner.owed({ directory: config.directory })
          for (const id of owed) if (!own.some((entry) => entry.id === id)) yield* again(id, 0)
          for (const ownerHere of Option.toArray(Option.fromUndefinedOr(config.ownerHere))) {
            const local = new Set(owed)
            const candidates = new Set(yield* runner.owed())
            for (const entry of entries) {
              if (entry.kind === "job" && (yield* ownerHere(entry.sessionID))) candidates.add(entry.id)
            }
            for (const id of candidates) {
              if (local.has(id)) continue
              const record = Option.filter(Option.fromUndefinedOr(yield* runner.read(id)), isDelivering)
              if (Option.isSome(record) && (yield* ownerHere(record.value.spec.sessionID))) yield* again(id, 0)
            }
          }
        })

      /** Take a job's entry whose end was read to the caller, so no letter follows; one whose letter is already recorded goes on. */
      const take = (id: string) =>
        Effect.gen(function* () {
          const taken = yield* locked(
            Effect.gen(function* () {
              const entry = yield* store.read(id)
              if (entry?.kind !== "job" || entry.firing !== undefined) return undefined
              yield* store.remove(id)
              return entry
            }),
          )
          if (taken === undefined) return
          yield* disarm(id)
          yield* runner.unwatch(id)
          yield* changes.changed(taken.sessionID)
        })

      const noJob = (id: string) => new WakeRejected({ reason: `No job ${id}: job({ action: "list" }) lists this session's jobs.` })

      /** Whether `sessionID` may read and stop a job of `owner`'s: it is that session, or one of its ancestors (a parent reads its subagent's). */
      const mayReach = (sessionID: string, owner: string) =>
        Effect.gen(function* () {
          let at = Option.some(owner)
          for (let hops = 0; Option.isSome(at) && hops <= MAX_ANCESTORS; hops += 1) {
            if (at.value === sessionID) return true
            at = Option.fromNullishOr(yield* courier.parentOf(at.value))
          }
          return false
        })

      /** The job as `sessionID` may read it now; a job of another session's, or none, reads as no job. */
      const viewed = (sessionID: string, id: string) =>
        Effect.gen(function* () {
          const view = yield* viewOf(id)
          if (view === undefined || !(yield* mayReach(sessionID, view.spec.sessionID))) return yield* noJob(id)
          return { now: yield* Clock.currentTimeMillis, view }
        })

      /** The owner's calls that hold a managed job's end, by the host's call id: the host's word on that call settles it. */
      const calls = new Map<string, string>()

      /**
       * Claim an ended job's end for the call that read it, when that call delivers it: the owner's own call on a
       * managed job, by writing its record's first delivery slot (held by this call, under a fresh delivery id); any
       * `wait` or `kill` that saw a legacy job's end (the old rule), by taking its entry. Whether this call won it.
       */
      const claim = (sessionID: string, view: JobView, call: Option.Option<HostCall>) =>
        Effect.gen(function* () {
          const id = view.spec.id
          if (!managed(view.spec)) {
            const entry = Option.fromNullishOr(yield* store.read(id))
            if (!Option.exists(entry, (each) => each.kind === "job" && Option.isNone(Option.fromNullishOr(each.firing)))) return false
            yield* take(id)
            return true
          }
          if (view.spec.sessionID !== sessionID) return false
          if (Option.isSome(yield* slotIn(id))) return false
          const server = Option.match(Option.fromNullishOr(config.server), { onNone: () => ({}), onSome: (each) => ({ server: each.id }) })
          const holder: Holder = { kind: "answer", sessionID, ...Option.match(call, { onNone: () => ({}), onSome: (each) => ({ call: each.id, message: each.message, ...server }) }) }
          const won = yield* runner.advance(id, 0, { state: "delivering", delivery: yield* courier.newDelivery, attempt: yield* fresh, holder })
          for (const each of Option.toArray(Option.filter(call, () => won))) calls.set(callKey(sessionID, each), id)
          return won
        }).pipe(serially(view.spec.id))

      /**
       * A model call with no host call behind it (the model's own tests) has nothing to wait for: its return is the
       * delivery. A call the host runs is delivered once the host committed its answer (`answered`).
       */
      const returned = (id: string) =>
        serially(id)(
          Effect.gen(function* () {
            const slot = yield* slotIn(id)
            if (Option.isNone(slot) || slot.value.delivery.state !== "delivering" || slot.value.delivery.holder.kind !== "answer" || slot.value.delivery.holder.call !== undefined) return
            yield* runner.advance(id, slot.value.version, { state: "delivered", delivery: slot.value.delivery.delivery, attempt: yield* fresh, to: "answer" })
          }),
        )

      /**
       * Wait up to `ms` for the job's end, woken by its reconcile (the runner's call, the start, the sweep), not by a
       * poll; with `before`, run that first, the wait already registered (a kill). The owner's call on a managed job
       * holds its letter while it waits and takes the end itself; once no call waits, the job is reconciled again, so an
       * end no call took still fires. A call that won the end and then failed or was stopped before its answer hands it
       * back to the letter.
       */
      const watch = (sessionID: string, id: string, ms: number, call: Option.Option<HostCall>, before: Effect.Effect<boolean> = Effect.succeed(false)) =>
        Effect.gen(function* () {
          const first = yield* viewed(sessionID, id)
          const takes = first.view.spec.sessionID === sessionID && managed(first.view.spec)
          const waiter: Waiter = { signal: Deferred.makeUnsafe<void>(), takes }
          const set = waiters.get(id) ?? new Set<Waiter>()
          waiters.set(id, set)
          const leave = Effect.suspend(() => {
            set.delete(waiter)
            if (set.size > 0) return Effect.void
            waiters.delete(id)
            return again(id, 0)
          })
          let held = false
          return yield* Effect.gen(function* () {
            set.add(waiter)
            const asked = yield* before
            const by = (yield* Clock.currentTimeMillis) + ms
            for (;;) {
              const read = yield* viewed(sessionID, id)
              if (over(read.view.run)) {
                held = yield* claim(sessionID, read.view, call)
                if (held && managed(read.view.spec)) {
                  yield* runner.retain(id)
                  yield* tidy(id)
                  yield* returned(id)
                }
                return { ...read, ended: true, asked, delivered: held }
              }
              if (read.now >= by) return { ...read, ended: false, asked, delivered: false }
              yield* Effect.raceFirst(Deferred.await(waiter.signal), Effect.sleep(Duration.millis(by - read.now)))
              waiter.signal = Deferred.makeUnsafe<void>()
            }
          }).pipe(
            Effect.onExit((exit) => Effect.asVoid(Effect.when(handBack(id), Effect.sync(() => Exit.isFailure(exit) && held)))),
            Effect.ensuring(leave),
          )
        })

      // ── Timers ──

      // ── Rows: an alarm's fire and a monitor's check, run by the automation store ──

      /** A wake's row as the list names it: what it is, its id, and its note's start. */
      const rowNameOf = (entry: Rowed) => `${ROW_WORDS[entry.kind]} ${entry.id}: ${excerpt(entry.note, LINE_NOTE)}`

      /** When a row of `entry` runs: an alarm's at `at` (never before a moment from now), a monitor's at its interval. */
      const rowTrigger = (entry: Rowed, at: number, now: number): RowSpec["trigger"] => {
        if (entry.kind === "alarm") return { type: "at", at: Math.max(at, now + ROW_LEAD_MS) }
        return { type: "every", seconds: Math.max(MIN_CHECK_EVERY_SECONDS, Math.ceil(entry.intervalSeconds)) }
      }

      /** Write a row that runs `entry`: an alarm's at `at` (its due time unless said), a monitor's at its interval. */
      const newRow = (entry: Rowed, at: number = dueOf(entry)) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          return yield* automations.create({ sessionID: entry.sessionID, wake: entry.id, run: ROW_RUN_OF[entry.kind], name: rowNameOf(entry), trigger: rowTrigger(entry, at, now) })
        })

      /** The rows of the session's that run `ids`; every session's rows when the session's own no longer list (it was deleted). */
      const rowsOf = (sessionID: string, ids: ReadonlyArray<string>) =>
        automations.list(Option.some(sessionID)).pipe(
          Effect.catch(() => automations.list(Option.none())),
          Effect.map((rows) => rows.filter((row) => ids.includes(row.wake))),
          Effect.catch((refused) => Effect.logWarning("wake: the automation rows could not be listed", { sessionID, message: refused.message }).pipe(Effect.as<ReadonlyArray<Row>>([]))),
        )

      /** Take out every row of `entry`: it fired, or went. */
      const removeRows = (entry: Entry) => {
        if (!isRowed(entry)) return Effect.void
        return rowsOf(entry.sessionID, [entry.id]).pipe(Effect.flatMap((rows) => Effect.forEach(rows, (row) => automations.remove(row.id), { discard: true })))
      }

      /** A new row for the alarm at `at`, then its other rows out: it is due again (a repeat, a refused fire). */
      const rowAgain = (alarm: Alarm, at: number) =>
        Effect.gen(function* () {
          const before = yield* rowsOf(alarm.sessionID, [alarm.id])
          yield* newRow(alarm, at)
          for (const row of before) yield* automations.remove(row.id)
        }).pipe(Effect.catchTag("RowRefused", (refused) => Effect.logWarning("wake: no row for an alarm due again", { id: alarm.id, message: refused.message })))

      /** What is pending of `entries`: an alarm or a monitor only while a row of it runs (the store is the one list); the rest as kept. */
      const running = (entries: ReadonlyArray<Entry>) =>
        Effect.gen(function* () {
          const sessions = Arr.dedupe(entries.flatMap((entry) => Option.toArray(Option.map(Option.liftPredicate(entry, isRowed), (rowed) => rowed.sessionID))))
          const live = new Set<string>()
          for (const sessionID of sessions) {
            const rows = yield* automations.list(Option.some(sessionID)).pipe(Effect.option)
            // A store that does not answer hides nothing.
            if (Option.isNone(rows)) return entries
            for (const row of rows.value) if (row.active) live.add(row.wake)
          }
          return entries.filter((entry) => !isRowed(entry) || live.has(entry.id))
        })

      /**
       * Of other sessions' alarms, those whose row is known to run, by one read of every session's rows however many
       * sessions there are. A read the store refuses names none: a session's own entries never depend on this read.
       */
      const runningElsewhere = (others: ReadonlyArray<Alarm>): Effect.Effect<ReadonlyArray<Alarm>> =>
        Effect.gen(function* () {
          if (others.length === 0) return others
          const rows = yield* automations.list(Option.none()).pipe(Effect.option)
          if (Option.isNone(rows)) return []
          const live = new Set(rows.value.filter((row) => row.active).map((row) => row.wake))
          return others.filter((entry) => live.has(entry.id))
        })

      /**
       * At the start, each of this directory's alarms and monitors has one running row: a row that ran its last (its
       * server was down, its tool missing) is written again, an entry kept before the fold gets its first, and a second
       * goes. An entry whose rows were all deleted in OpenCode's list was cancelled there, and goes too.
       */
      const reconcileRow = (id: string) =>
        locked(
          Effect.gen(function* () {
            const entry = yield* store.read(id)
            if (!Predicate.isNotUndefined(entry) || !isRowed(entry)) return
            const rows = (yield* automations.list(Option.some(entry.sessionID))).filter((row) => row.wake === id)
            const live = Arr.findFirst(rows, (row) => row.active)
            if (Option.isSome(live)) {
              for (const row of rows) if (row.id !== live.value.id) yield* automations.remove(row.id)
              return
            }
            if (rows.length === 0 && Predicate.isNotUndefined(entry.row)) {
              yield* drop([entry], [])
              yield* changes.changed(entry.sessionID)
              return
            }
            // A monitor kept before the fold may check more often than a row runs: it is set to the floor.
            const kept = floored(entry)
            const row = yield* newRow(kept)
            for (const old of rows) yield* automations.remove(old.id)
            if (Predicate.isUndefined(entry.row) || kept !== entry) yield* store.write({ ...kept, row })
          }),
        ).pipe(Effect.catchTag("RowRefused", (refused) => Effect.logWarning("wake: a row could not be read or written at the start", { id, message: refused.message })))

      /** What the start does for the rows: each pending wake's reconciled, and every row whose wake went taken out. */
      const reconcileRows = (own: ReadonlyArray<Entry>) =>
        Effect.gen(function* () {
          for (const entry of own) if (isRowed(entry)) yield* reconcileRow(entry.id)
          const ids = new Set(yield* store.ids)
          const rows = yield* automations.list(Option.none())
          for (const row of rows) if (!ids.has(row.wake)) yield* automations.remove(row.id)
        }).pipe(Effect.catchTag("RowRefused", (refused) => Effect.logWarning("wake: the automation rows could not be listed at the start", { message: refused.message })))

      /** A due wake's claim: its id, what it is, the time it fired for, and the part of the letter it is. */
      interface Claimed {
        readonly member: BatchMember
        readonly setAt: number
        readonly part: BatchPart
      }

      const claimOrder = Order.combine(
        Order.mapInput(Order.Number, (claimed: Claimed) => claimed.member.tick),
        Order.mapInput(Order.Number, (claimed: Claimed) => claimed.setAt),
      )

      /** What a wake due now puts in its batch, `as` the batch's mode, or nothing: an alarm due, a monitor whose condition was met. */
      const claimOf = (entry: Entry, now: number, as: Mode, write = plain): ReadonlyArray<Claimed> => {
        if (entry.kind === "alarm") {
          if (Predicate.isNotUndefined(entry.newSession) || Predicate.isNotUndefined(entry.firing) || entry.dueAt > now) return []
          const next = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entry.everySeconds), (every) => nextDueAt(entry.dueAt, every, now)))
          const member: BatchMember = { id: entry.id, kind: "alarm", mode: entry.mode, tick: entry.dueAt }
          return [{ member, setAt: entry.setAt, part: { ...member, letter: write(entry.dueAt, now, (at) => alarmLetter({ ...entry, mode: as }, entry.dueAt, at, next)) } }]
        }
        if (entry.kind !== "monitor" || Predicate.isNotUndefined(entry.firing)) return []
        return Option.toArray(
          Option.map(Option.fromUndefinedOr(entry.met), (met) => {
            const member: BatchMember = { id: entry.id, kind: "monitor", mode: entry.mode, tick: metTick(entry, met) }
            return { member, setAt: entry.setAt, part: { ...member, letter: write(member.tick, now, (at) => monitorLetter({ ...entry, mode: as }, met.outcome, met.checks, met.check, at)) } }
          }),
        )
      }

      /** Of the session's `entries`, those marked as having a row of which none is left in the list; none when it does not answer. */
      const unlisted = (sessionID: string, entries: ReadonlyArray<Entry>) =>
        Effect.gen(function* () {
          const marked = entries.filter((entry) => isRowed(entry) && Predicate.isNotUndefined(entry.row))
          if (marked.length === 0) return []
          const rows = yield* automations.list(Option.some(sessionID)).pipe(Effect.option)
          if (Option.isNone(rows)) return []
          const named = new Set(rows.value.map((row) => row.wake))
          return marked.filter((entry) => !named.has(entry.id))
        })

      /** The checks of the session's monitors running now, waited for (a while at most): a condition one meets joins the claim. */
      const joinChecks = (sessionID: string) =>
        Effect.gen(function* () {
          yield* Effect.yieldNow
          const monitors = ofSessions(yield* store.entries, [sessionID]).filter((entry) => entry.kind === "monitor")
          const running = (yield* Effect.forEach(monitors, (entry) => FiberMap.get(checking, entry.id))).flatMap((fiber) => Option.toArray(fiber))
          if (running.length > 0) yield* Fiber.joinAll(running).pipe(Effect.timeoutOption(Duration.millis(JOIN_CHECKS_MS)), Effect.ignore)
        })

      /**
       * Claim what the session owes now, as one batch kept before it is sent: a batch a stop cut short goes first, under
       * its own id; then every alarm due by now and every condition met, in due order. With `join` (an alarm's fire), the
       * session's checks running now are waited for first. What the claim did, in a line.
       */
      /**
       * Whether the session may already have a kept batch: a send of it was begun, which its time says (a batch still
       * waiting was last written before its release). Another wake joining it would go under an id the inbox has, and be lost.
       */
      const maybeSent = (batch: Batch): boolean => !Option.exists(releaseAtOf(batch), (releaseAt) => batch.firedAt < releaseAt)

      /** `batch` kept until `releaseAt`, still marked when it may be in already. */
      const keptUntil = (batch: Batch, releaseAt: number): Batch => {
        if (maybeSent(batch)) return { ...batch, releaseAt, firedAt: releaseAt }
        return { ...batch, releaseAt }
      }

      const latestOf = (releases: ReadonlyArray<number>): Option.Option<number> => Option.map(Option.liftPredicate(releases, Arr.isReadonlyArrayNonEmpty), (some) => Math.max(...some))

      const directoryFor = (id: string, due: ReadonlyArray<Entry>, entries: ReadonlyArray<Entry>): string =>
        Option.getOrElse(
          Option.orElse(
            Option.map(Arr.findFirst(due, (entry) => entry.id === id), (entry) => entry.directory),
            () => Option.map(Arr.findFirst(entries, (entry) => entry.id === id), (entry) => entry.directory),
          ),
          () => config.directory,
        )

      /** A kept batch's member, rebuilt from its entry or left as the batch has it. */
      const keptPartOf = (member: BatchMember, entry: Entry, now: number): Option.Option<Claimed> => {
        const rebuilt = claimOf(entry, now, "wake", written).filter((each) => each.member.id === member.id)
        const first = Arr.head(rebuilt)
        if (Option.isSome(first)) return Option.some(first.value)
        if (entry.kind === "alarm") {
          const next = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entry.everySeconds), (every) => nextDueAt(member.tick, every, now)))
          return Option.some({
            member,
            setAt: entry.setAt,
            part: { ...member, letter: written(member.tick, now, (at) => alarmLetter({ ...entry, mode: "wake" }, member.tick, at, next)) },
          })
        }
        if (entry.kind === "monitor") {
          const met = Option.fromNullishOr(entry.met)
          const outcome: Outcome = Option.getOrElse(Option.map(met, (value): Outcome => value.outcome), () => "matched")
          const checks = Option.getOrElse(Option.map(met, (value) => value.checks), () => 0)
          const check = Option.getOrUndefined(Option.flatMap(met, (value) => Option.fromNullishOr(value.check)))
          return Option.some({
            member,
            setAt: entry.setAt,
            part: { ...member, letter: written(member.tick, now, (at) => monitorLetter({ ...entry, mode: "wake" }, outcome, checks, check, at)) },
          })
        }
        return Option.none()
      }

      const keptClaimedOf = (kept: ReadonlyArray<Batch>, entries: ReadonlyArray<Entry>, now: number): ReadonlyArray<Claimed> =>
        Arr.sort(
          kept
            .flatMap((batch) => batch.members)
            .flatMap((member) =>
              Option.match(Arr.findFirst(entries, (entry) => entry.id === member.id), {
                onNone: () => [],
                onSome: (entry) => Option.toArray(keptPartOf(member, entry, now)),
              }),
            ),
          claimOrder,
        )

      /** One coalesced batch for the session: the wakes kept over the rest plus any wake due since. */
      const holdWakes = (
        sessionID: string,
        kept: ReadonlyArray<Batch>,
        fresh: ReadonlyArray<Claimed>,
        releaseAt: number,
        now: number,
        due: ReadonlyArray<Entry>,
        entries: ReadonlyArray<Entry>,
      ): Effect.Effect<Went> =>
        Effect.gen(function* () {
          const combined = Arr.sort([...keptClaimedOf(kept, entries, now), ...fresh], claimOrder)
          return yield* Arr.match(combined, {
            onEmpty: () => Effect.succeed(owedOnly(kept.length)),
            onNonEmpty: (all) =>
              Effect.gen(function* () {
                const [first, ...rest] = all
                const letter = batchLetter([first.part, ...rest.map((each) => each.part)], now)
                const delivery = yield* Option.match(Arr.head(kept), {
                  onNone: () => courier.newDelivery,
                  onSome: (batch) => Effect.succeed(batch.delivery),
                })
                for (const old of kept.slice(1)) yield* store.removeBatch(old.delivery)
                const batch: Batch = {
                  delivery,
                  sessionID,
                  directory: directoryFor(first.member.id, due, entries),
                  mode: "wake",
                  text: letter.text,
                  description: letter.description,
                  metadata: { ...letter.metadata },
                  firedAt: now,
                  members: all.map((each) => each.member),
                  releaseAt,
                }
                yield* store.writeBatch(batch)
                return { outcome: "pending" as const, line: `held over the Sabbath: ${all.map((each) => each.member.id).join(", ")}` }
              }),
          })
        })

      /** Send the session's wakes due now in one letter; over the rest, keep what would start a turn. A running turn's are not held, except beside a batch kept before that turn. */
      const claimDue = (sessionID: string, join: boolean) =>
        Effect.gen(function* () {
          if (join) yield* joinChecks(sessionID)
          const went = yield* claiming(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              const running = yield* busyIn(sessionID)
              const owed = Effect.map(store.batches, (batches) => batches.filter((batch) => batch.sessionID === sessionID))
              /** What the rest kept goes first once its release came, then a batch a stop or a refusal left owed. */
              const sendOwed = Effect.gen(function* () {
                yield* releaseKept(sessionID)
                for (const batch of yield* owed) if (Option.isNone(releaseAtOf(batch))) yield* deliverBatch(batch)
              })
              if (running) yield* sendOwed
              // An alarm's row or OS job may come before this server's start gathered the ends that came before it.
              if (!gathered) yield* gatherEnds(ofSessions(yield* store.entries, [sessionID]).filter((entry): entry is Job => entry.kind === "job" && entry.directory === config.directory))
              const restUntil = Option.filter(quietReleaseAt(now), () => !running)
              // In an idle session a wake batch a stop or a refusal left owed waits for the rest's end too.
              for (const batch of yield* owed)
                if (batch.mode === "wake" && Option.isNone(releaseAtOf(batch)) && Option.isSome(restUntil)) yield* store.writeBatch(keptUntil(batch, restUntil.value))
              const before = yield* owed
              const claimedBefore = new Set(before.flatMap((batch) => batch.members.map((member) => member.id)))
              const pending = ofSessions(yield* store.entries, [sessionID]).filter((entry) => !claimedBefore.has(entry.id))
              // A wake due whose rows were all deleted in OpenCode's list was cancelled there: it goes, and fires nothing.
              const cancelled = yield* unlisted(
                sessionID,
                pending.filter((entry) => claimOf(entry, now, "wake").length > 0),
              )
              if (cancelled.length > 0) {
                yield* locked(drop(cancelled, []))
                yield* changes.changed(sessionID)
              }
              const due = pending.filter((entry) => !cancelled.includes(entry))
              const mode = batchMode(due.flatMap((entry) => claimOf(entry, now, "wake")))
              const claimed = Arr.sort(
                due.flatMap((entry) => claimOf(entry, now, mode)),
                claimOrder,
              )
              // The batch the rest keeps for the session, which a wake due now joins, and until when: none when nothing holds it.
              const kept = before.filter((batch) => batch.members.length > 0 && !maybeSent(batch) && Option.exists(releaseAtOf(batch), (releaseAt) => !running || releaseAt > now))
              const placed = claimed.flatMap((each) => Option.toArray(Option.filter(releaseSince(each.member.tick, now), () => !running)))
              const holdUntil = Option.filter(latestOf([...kept.flatMap((batch) => Option.toArray(releaseAtOf(batch))), ...placed]), () => claimed.length > 0 && mode === "wake")
              const held = yield* Option.match(holdUntil, {
                onNone: () => Effect.succeed(Option.none<Went>()),
                onSome: (releaseAt) => Effect.flatMap(store.entries, (entries) => Effect.asSome(holdWakes(sessionID, kept, claimed, releaseAt, now, due, entries))),
              })
              if (!running) yield* sendOwed
              if (Option.isSome(held)) return held.value
              if (!Arr.isReadonlyArrayNonEmpty(claimed)) return owedOnly(before.length)
              const letter = batchLetter(Arr.map(claimed, (each) => each.part), now)
              const first = claimed[0].part
              const directory = Option.getOrElse(Option.fromUndefinedOr(due.find((entry) => entry.id === first.id)?.directory), () => config.directory)
              const batch: Batch = {
                delivery: yield* courier.newDelivery,
                sessionID,
                directory,
                mode,
                text: letter.text,
                description: letter.description,
                metadata: { ...letter.metadata },
                firedAt: now,
                members: claimed.map((each) => each.member),
              }
              // Kept before it is sent: a stop between the send and the settling sends it again under this id.
              yield* store.writeBatch(batch)
              return yield* deliverBatch(batch)
            }),
          )
          // A notice the claim kept goes now if the session is idle, and its answer is then what that send did.
          return Option.getOrElse(Option.filter(yield* sendIdle(sessionID), () => went.outcome === "pending"), () => went)
        })

      /** The notices kept for a step to read, by delivery, with their session. */
      const unread = new Map<string, string>()
      /** The sessions whose turn's end a claim waits for (`sendIdle`), each with the latch its next turn's start opens. */
      const starts = new Map<string, Deferred.Deferred<void>>()

      /**
       * Send a batch kept, under its id; once it is in, settle each of its wakes and forget it. A notice starts no turn,
       * but the host starts one for whatever a turn leaves in its inbox: one that comes while a turn runs is kept until a
       * request is about to read it (`rides`, whose `reading` this is), in that turn or the next,
       * or until the session is idle (`sendIdle`).
       */
      const deliverBatch = (batch: Batch, reading = false): Effect.Effect<Went> =>
        Effect.gen(function* () {
          const ids = batch.members.map((member) => member.id).join(", ")
          if (batch.mode === "notify" && !reading) {
            unread.set(batch.delivery, batch.sessionID)
            return { outcome: "pending", line: `kept for the session's next step: ${ids}` }
          }
          unread.delete(batch.delivery)
          // A notice is left before the batch is sent: a running turn may read the message before the send returns.
          if (batch.mode === "notify")
            yield* store.writeNotice({
              delivery: batch.delivery,
              wakeID: batch.members[0]?.id ?? "",
              sessionID: batch.sessionID,
              directory: batch.directory,
              description: batch.description,
              firedAt: batch.firedAt,
            })
          const sent = yield* courier
            .deliver(batch.sessionID, batch.delivery, { text: batch.text, description: batch.description, metadata: batch.metadata }, batch.mode === "wake", batch.mode === "notify")
            .pipe(
              Effect.as("sent" as const),
              Effect.catchTag("DeliveryRefused", (refused) => Effect.succeed(refusedAs(refused.gone))),
            )
          if (sent === "refused") {
            // Kept, to go again under its id: each alarm's new row is due a little later; a monitor's next check claims it.
            const now = yield* Clock.currentTimeMillis
            for (const member of batch.members) {
              const entry = yield* store.read(member.id)
              if (entry?.kind === "alarm") yield* rowAgain(entry, now + RETRY_MS)
            }
            yield* store.removeNotice(batch.delivery)
            yield* Effect.logWarning("wake: the session did not take a batch; it goes again", { sessionID: batch.sessionID, ids })
            return { outcome: "refused", line: `refused, again in ${RETRY_MS / 1000}s: ${ids}` }
          }
          for (const member of batch.members) yield* settleMember(member, batch, sent === "gone")
          if (sent === "gone") yield* store.removeNotice(batch.delivery)
          yield* store.removeBatch(batch.delivery)
          yield* changes.changed(batch.sessionID)
          return { outcome: SENT_OUTCOME[sent], line: `${sent}: ${ids}` }
        })

      /** Within a claim: send the notices kept for the session; what the last send did. */
      const sendUnread = (sessionID: string) =>
        Effect.gen(function* () {
          let went = Option.none<Went>()
          for (const batch of (yield* store.batches).filter(({ delivery }) => unread.get(delivery) === sessionID)) {
            const members = yield* Effect.forEach(batch.members, ({ id }) => store.read(id))
            // Every wake of it was cancelled meanwhile.
            if (members.every(Predicate.isUndefined)) {
              unread.delete(batch.delivery)
              yield* store.removeBatch(batch.delivery)
            } else went = Option.some(yield* deliverBatch(batch, true))
          }
          return went
        })

      const rides = (sessionID: string, first: boolean) =>
        Effect.gen(function* () {
          for (const start of Option.toArray(Option.fromUndefinedOr(starts.get(sessionID)))) {
            starts.delete(sessionID)
            yield* Deferred.succeed(start, void 0)
          }
          // A claim that found the session idle may be sending as its turn starts: the first step waits for it.
          if (!first && ![...unread.values()].includes(sessionID)) return
          yield* claiming(sendUnread(sessionID))
        })

      /**
       * Send the notices kept for the session once it is idle, the host done with its last turn: a turn over by the
       * session's times may still be ending, and the host then starts one for what comes into the inbox. None goes when a
       * turn runs or starts meanwhile: that one's step takes them (`rides`). Outside the claims, which every session's
       * steps wait for.
       */
      const sendIdle = (sessionID: string) =>
        Effect.gen(function* () {
          if (![...unread.values()].includes(sessionID)) return Option.none<Went>()
          // Listening before it looks, so a turn that starts as it looks is heard.
          const start = starts.get(sessionID) ?? Deferred.makeUnsafe<void>()
          starts.set(sessionID, start)
          if (yield* busyIn(sessionID)) return Option.none<Went>()
          yield* Effect.raceFirst(courier.settled(sessionID), Deferred.await(start))
          return yield* claiming(
            Effect.gen(function* () {
              if (Deferred.isDoneUnsafe(start) || (yield* busyIn(sessionID))) return Option.none<Went>()
              return yield* sendUnread(sessionID)
            }),
          )
        })

      /** A batch's wake once its letter is in (or nobody is left to take it): a repeat goes on, anything else goes with its rows. */
      const settleMember = (member: BatchMember, batch: Batch, gone: boolean) =>
        locked(
          Effect.gen(function* () {
            const entry = yield* store.read(member.id)
            if (Predicate.isUndefined(entry)) return
            const defer = batch.firedAt >= minuteOf(member.tick)
            if (!gone && entry.kind === "alarm" && Predicate.isNotUndefined(entry.everySeconds)) {
              const next = advanced(entry, nextDueAt(member.tick, entry.everySeconds, batch.firedAt))
              yield* store.write(next)
              const schedule = scheduleOf(next)
              if (!schedule.recurring) yield* guard(next, schedule)
              yield* rowAgain(next, next.dueAt)
              return
            }
            if (!gone && entry.kind === "monitor" && Predicate.isNotUndefined(entry.repeat) && entry.met?.outcome === "matched") {
              const { met, ...rest } = entry
              // It goes on from the state its match left.
              yield* store.write({ ...rest, ...Struct.pick(met, ["matching", "seen"]), fired: (entry.fired ?? 0) + 1 })
              return
            }
            yield* store.remove(member.id)
            yield* removeRows(entry)
            yield* dropJob(member.id, defer)
          }),
        )

      /** One timer for what the rest kept for the session: at its release a claim sends it all in due order, with the wakes that came due over the rest while no server ran. */
      const armQuiet: (sessionID: string, releaseAt: number) => Effect.Effect<void> = (sessionID, releaseAt) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          // The release runs outside its timer, so it can arm the next one.
          const release = FiberSet.run(claims, releaseQuiet(sessionID))
          yield* FiberMap.run(quiet, sessionID, Effect.sleep(Duration.millis(Math.max(0, releaseAt - now))).pipe(Effect.andThen(release)), { onlyIfMissing: true })
        })

      const releaseQuiet: (sessionID: string) => Effect.Effect<void> = (sessionID) =>
        FiberMap.remove(quiet, sessionID).pipe(
          Effect.andThen(claimDue(sessionID, false)),
          Effect.catchCause((cause) => Effect.logWarning("wake: what the rest kept did not all go; it goes again", { sessionID, cause: Cause.pretty(cause) }).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.flatMap((now) => armQuiet(sessionID, now + RETRY_MS)),
          )),
        )

      /** A kept batch as it goes now: its members still pending, with their letters written now; none when all were cancelled. */
      const refreshed = (batch: Batch, now: number) =>
        Effect.gen(function* () {
          const claimed = keptClaimedOf([batch], yield* store.entries, now)
          return Option.map(Option.liftPredicate(claimed, Arr.isReadonlyArrayNonEmpty), (some): Batch => {
            const letter = batchLetter(Arr.map(some, (each) => each.part), now)
            return { ...batch, text: letter.text, description: letter.description, metadata: { ...letter.metadata }, firedAt: now, members: some.map((each) => each.member) }
          })
        })

      const releaseBatch = (batch: Batch, now: number) =>
        Effect.gen(function* () {
          const fresh = yield* refreshed(batch, now)
          if (Option.isNone(fresh)) return yield* store.removeBatch(batch.delivery)
          yield* store.writeBatch(fresh.value)
          yield* deliverBatch(fresh.value)
        })

      /** A kept job end's letter goes through the job's own record; its batch goes once nothing is owed. */
      const releaseEnd = (batch: Batch, id: string) =>
        Effect.gen(function* () {
          releasing.add(id)
          const outcome = yield* reconcile(id).pipe(Effect.ensuring(Effect.sync(() => void releasing.delete(id))))
          if (outcome !== "pending") yield* store.removeBatch(batch.delivery)
        })

      /** Within a claim: send what the rest kept for the session and may go now, in the order it came due; the rest of it keeps its timer. */
      const releaseKept = (sessionID: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const kept = (yield* store.batches).filter((batch) => batch.sessionID === sessionID && Option.isSome(releaseAtOf(batch)))
          if (kept.length === 0) return
          const running = yield* busyIn(sessionID)
          const restUntil = Option.filter(quietReleaseAt(now), () => !running)
          const ready: Array<Batch> = []
          for (const batch of kept) {
            const releaseAt = Math.max(...Option.toArray(releaseAtOf(batch)), ...Option.toArray(restUntil))
            if (releaseAt <= now) {
              ready.push(batch)
              continue
            }
            if (!Option.contains(releaseAtOf(batch), releaseAt)) yield* store.writeBatch(keptUntil(batch, releaseAt))
            yield* armQuiet(sessionID, releaseAt)
          }
          const tickOf = (batch: Batch) => Option.match(Arr.head(batch.members), { onNone: () => batch.firedAt, onSome: (first) => first.tick })
          for (const batch of ready.toSorted((left, right) => tickOf(left) - tickOf(right))) {
            const id = batch.metadata.keptEnd
            if (Predicate.isString(id)) yield* releaseEnd(batch, id)
            else yield* releaseBatch(batch, now)
          }
        })

      /** A monitor's one check, run outside its row's run: its output kept on the monitor, and its condition, once met, claimed. */
      const checkOnce = (id: string) =>
        Effect.gen(function* () {
          const entry = yield* store.read(id)
          if (entry?.kind !== "monitor" || Predicate.isNotUndefined(entry.met) || Predicate.isNotUndefined(entry.firing)) return
          const before = yield* Clock.currentTimeMillis
          const check = yield* checks.run(entry.command, entry.cwd, Math.max(1000, Math.min(CHECK_TIMEOUT_MS, entry.deadline - before + 1000)))
          const after = yield* Clock.currentTimeMillis
          const count = (entry.checks ?? 0) + 1
          const step = stepOf(entry, check)
          const met = metOf(entry, step, { at: after, checks: count, check })
          /** The monitor with this check kept: its condition met, or the state it moved to. */
          const checked = (current: Monitor): Monitor => {
            const seen = { ...current, last: lastCheckOf(check, after), checks: count }
            if (Option.isSome(met)) return { ...seen, met: met.value }
            if (moved(current, step.state)) return { ...seen, ...step.state }
            return seen
          }
          const kept = yield* locked(
            Effect.gen(function* () {
              const current = yield* store.read(id)
              if (current?.kind !== "monitor" || Predicate.isNotUndefined(current.met)) return false
              yield* store.write(checked(current))
              return true
            }),
          )
          if (!kept) return
          yield* changes.changed(entry.sessionID)
          if (Option.isSome(met)) yield* claimDue(entry.sessionID, false)
        }).pipe(Effect.catchCause(unlessInterrupted((cause) => Effect.logWarning("wake: a monitor's check did not finish", { id, cause: Cause.pretty(cause) }))))

      /** A row ran: fire the alarm, or check the monitor. A row whose wake went takes itself out. */
      const runRow = (row: string, run: RowRun, wake: string): Effect.Effect<string> =>
        Effect.gen(function* () {
          const entry = yield* store.read(wake)
          if (Predicate.isUndefined(entry) || entry.kind !== ROW_KIND_OF[run]) {
            yield* automations.remove(row)
            return `${wake} is no longer pending`
          }
          if (entry.kind === "alarm") return yield* fireRow(entry, row)
          if (entry.kind !== "monitor") return `${wake} is no longer pending`
          if (Predicate.isNotUndefined(entry.firing)) return yield* fire(wake, () => undefined, false)
          if (Predicate.isNotUndefined(entry.met)) return (yield* claimDue(entry.sessionID, false)).line
          // The check runs on in this server, the row's run ends at once (M2): its result tells the session itself.
          yield* FiberMap.run(checking, wake, checkOnce(wake), { onlyIfMissing: true })
          return lastLine(Option.fromUndefinedOr(entry.last))
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
            // Whatever stopped this run, an alarm's fire is owed again a little later; a monitor's row runs again anyway.
            return Effect.gen(function* () {
              yield* Effect.logWarning("wake: a row's run did not finish; it goes again", { wake, cause: Cause.pretty(cause) })
              if (run !== "fire") return "the check did not finish"
              const entry = yield* store.read(wake)
              if (entry?.kind === "alarm") yield* rowAgain(entry, (yield* Clock.currentTimeMillis) + RETRY_MS)
              return `it did not finish; again in ${RETRY_MS / 1000}s`
            }).pipe(Effect.catchCause(() => Effect.succeed("it did not finish")))
          }),
        )

      /** What a fire a fault stopped does (a failed write): the alarm is owed again a little later, by a new row. */
      const fireAgain = (alarm: Alarm) =>
        unlessInterrupted((cause) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("wake: a fire did not finish; it goes again", { id: alarm.id, cause: Cause.pretty(cause) })
            const entry = yield* store.read(alarm.id)
            if (entry?.kind === "alarm") yield* rowAgain(entry, (yield* Clock.currentTimeMillis) + RETRY_MS)
          }).pipe(Effect.catchCause((again) => Effect.logError("wake: an alarm whose fire did not finish could not be owed again", { id: alarm.id, cause: Cause.pretty(again) }))),
        )

      /** Whether the alarm goes alone and waits for the rest's end: it starts a session of its own, or its recorded fire would start a turn in an idle one. Its row then runs again at the release. */
      const aloneKept = (alarm: Alarm) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const starts = Predicate.isNotUndefined(alarm.newSession)
          if (!starts && (Predicate.isUndefined(alarm.firing) || alarm.mode !== "wake")) return false
          const until = heldUntil(alarm.dueAt, now)
          if (Option.isNone(until) || alarm.dueAt > now) return false
          if (!starts && (yield* busyIn(alarm.sessionID))) return false
          yield* rowAgain(alarm, until.value)
          return true
        })

      /** Whether the rest keeps the alarm in a batch. */
      const inKeptBatch = (id: string) =>
        Effect.map(store.batches, (batches) => batches.some((batch) => Option.isSome(releaseAtOf(batch)) && batch.members.some((member) => member.id === id)))

      /** What `due` answers for a notice after a claim that did `outcome`: one in a batch still waits for the rest's end or a request, or was refused; one no claim took is a moment early, and its row fires it. */
      const dueAs = (alarm: Alarm, outcome: Due["outcome"]) =>
        Effect.gen(function* () {
          const batch = (yield* store.batches).find(({ members }) => members.some(({ id }) => id === alarm.id))
          if (Predicate.isNotUndefined(batch)) {
            if (Option.isSome(releaseAtOf(batch)) || unread.has(batch.delivery)) return "pending" as const
            return "refused" as const
          }
          const entry = yield* store.read(alarm.id)
          if (entry?.kind === "alarm" && entry.dueAt === alarm.dueAt) return "pending" as const
          return outcome
        })

      /** A notice an earlier build recorded on its alarm and did not settle: owed as a batch under the id it has, so it waits out a running turn as any other. */
      const unrecorded = (alarm: Alarm) =>
        claiming(
          locked(
            Effect.gen(function* () {
              const entry = yield* store.read(alarm.id)
              if (entry?.kind !== "alarm" || !isNotice(entry) || Predicate.isUndefined(entry.firing)) return
              const { firing, ...rest } = entry
              // Kept before the alarm loses it: a stop between the two keeps it again under the same id.
              yield* store.writeBatch({
                ...Struct.pick(firing, ["delivery", "text", "description", "metadata", "firedAt"]),
                ...Struct.pick(entry, ["sessionID", "directory", "mode"]),
                members: [{ id: entry.id, kind: "alarm", mode: entry.mode, tick: firing.tick }],
              })
              yield* store.write(rest)
            }),
          ),
        )

      /** Whether the alarm is a notice for its session: it never goes alone, by its row or the OS job's call. */
      const isNotice = (alarm: Alarm) => alarm.mode === "notify" && Predicate.isUndefined(alarm.newSession)

      /** Whether the alarm goes with what a rest keeps for its session: in a batch already, or placed by a rest in an idle one. */
      const batchKept = (alarm: Alarm, now: number) =>
        Effect.gen(function* () {
          if (Predicate.isNotUndefined(alarm.newSession) || Predicate.isNotUndefined(alarm.firing)) return false
          if (yield* inKeptBatch(alarm.id)) return true
          if (alarm.mode !== "wake" || Option.isNone(releaseSince(alarm.dueAt, now))) return false
          return !(yield* busyIn(alarm.sessionID))
        })

      /** Fire an alarm due now with whatever else its session is owed, as one batch. */
      const fireClaimed = (alarm: Alarm) => Effect.andThen(unrecorded(alarm), claimDue(alarm.sessionID, true))

      /** An alarm's row ran: one that starts a session, or whose fire was recorded before, goes alone; any other claims its session's batch. */
      const fireRow = (alarm: Alarm, row: string) =>
        Effect.gen(function* () {
          if (yield* aloneKept(alarm)) return "held over the Sabbath"
          if (!isNotice(alarm) && (Predicate.isNotUndefined(alarm.newSession) || Predicate.isNotUndefined(alarm.firing))) {
            const alone = Effect.gen(function* () {
              const fired = yield* fire(alarm.id, alarmFire, false)
              if (fired === "refused") yield* rowAgain(alarm, (yield* Clock.currentTimeMillis) + RETRY_MS)
            })
            yield* FiberSet.run(claims, alone.pipe(Effect.catchCause(fireAgain(alarm))))
            return "due: it fires now"
          }
          const now = yield* Clock.currentTimeMillis
          // Run before its time (a row written by hand): it waits for a row at its time.
          if (Predicate.isUndefined(alarm.firing) && alarm.dueAt > now + ROW_LEAD_MS) {
            yield* rowAgain(alarm, alarm.dueAt)
            yield* automations.remove(row)
            return "not due yet"
          }
          // The claim runs on in this server, the row's run ends at once: its letter is kept before it is sent.
          yield* FiberSet.run(claims, fireClaimed(alarm).pipe(Effect.asVoid, Effect.catchCause(fireAgain(alarm))))
          return "due: its letter goes now"
        })

      // ── Latches ──

      /** What an answer did to a latch, under the lock: it went (`opened`, `failed`), it waits again (`held`), or it was gone already. */
      type Settled =
        | { readonly outcome: "opened"; readonly latch: Latch; readonly over: Option.Option<Over> }
        | { readonly outcome: "held"; readonly latch: Latch; readonly before: Latch }
        | { readonly outcome: "failed"; readonly latch: Latch; readonly message: string }
        | { readonly outcome: "gone" }

      /**
       * The opener could not be asked of a due latch (no answer in time, a failure): the latch keeps why, how many
       * times, and its next ask, which backs off (OPEN_RETRY_MS, doubling, at most OPEN_RETRY_MAX_MS), so its row says
       * why it waits and when it is asked again; logged once a run of failures, at its first, with its count when it ends.
       * Asked again of the same state, the opener answers what it decided, or decides it once (orchestrate `openLatch`).
       */
      const unasked = (due: Latch, why: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const count = (due.unasked?.count ?? 0) + 1
          const nextAt = now + Math.min(OPEN_RETRY_MS * 2 ** (count - 1), OPEN_RETRY_MAX_MS)
          if (count === 1) yield* Effect.logWarning("wake: the opener could not be asked; the latch asks again, backing off", { id: due.id, message: why })
          const kept = yield* lockedLatches(
            Effect.gen(function* () {
              const current = yield* store.read(due.id)
              if (current?.kind !== "latch" || current.directory !== due.directory || current.recheckAt !== due.recheckAt) return false
              yield* store.write({ ...current, unasked: { count, since: current.unasked?.since ?? now, why, nextAt } })
              return true
            }),
          )
          if (kept) yield* changes.changed(due.sessionID)
          yield* sleepUntil(nextAt)
        })

      /** The root session above `sessionID` (itself when it has no parent), which a start `held` on a silent peer is told to; none when it is not. */
      const rootWhen = (held: boolean, sessionID: string) =>
        Effect.gen(function* () {
          if (!held) return Option.none<string>()
          let root = sessionID
          let above = yield* parentOf(root)
          for (let hops = 0; Option.isSome(above) && hops < MAX_STEER_HOPS; hops += 1) {
            root = above.value
            above = yield* parentOf(root)
          }
          return Option.some(root)
        })

      /**
       * Tell `root` of its starts held on a silent peer, when a notice is due (fleet-hold.ts). It is marked told, on every
       * latch it speaks of, before the letter goes, so no other latch's recheck tells it again; a letter the session
       * would not take is unmarked, and the next recheck tries again.
       */
      const tellHeld = (root: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          /** Each of the root's held latches marked with what `mark` says of it, as it stands now. */
          const marked = (mark: (toldAt: Option.Option<number>) => Option.Option<number>) =>
            Effect.gen(function* () {
              for (const latch of stuckOf(yield* store.entries, root))
                yield* store.write({ ...latch, stuck: toldAs(latch.stuck, mark(Option.fromUndefinedOr(latch.stuck.toldAt))) })
            })
          const due = yield* lockedLatches(
            Effect.gen(function* () {
              const group = stuckOf(yield* store.entries, root)
              const held = noticeDue(group, now)
              if (Option.isSome(held)) yield* marked(() => Option.some(now))
              return Option.map(held, (held) => ({ held, before: toldAtOf(group) }))
            }),
          )
          if (Option.isNone(due)) return
          const { held, before } = due.value
          const unmark = lockedLatches(marked((toldAt) => Option.orElse(Option.filter(toldAt, (at) => at !== now), () => before)))
          yield* courier.deliver(root, yield* courier.newDelivery, fleetHeldLetter(held, now), true).pipe(
            Effect.catchTag("DeliveryRefused", (refused) =>
              Effect.logWarning("wake: a hold on a silent peer did not reach its root", { root, message: refused.message }).pipe(
                Effect.andThen(Effect.when(unmark, Effect.succeed(!refused.gone))),
              ),
            ),
          )
        })

      /** Tell the root, which knew of the hold, that it is over. */
      const tellOver = ({ root, held }: Over) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          yield* courier.deliver(root, yield* courier.newDelivery, fleetOpenLetter(held, now), true).pipe(
            Effect.catchTag("DeliveryRefused", (refused) => Effect.logWarning("wake: a hold's end did not reach its root", { root, message: refused.message })),
          )
        })

      /** Under the latches' lock: `current` opened, which ends the hold on a silent peer for its root's others; what that root is told. */
      const endHold = (current: Latch) =>
        Effect.gen(function* () {
          const was = Option.fromUndefinedOr(current.stuck)
          if (Option.isNone(was)) return Option.none<Over>()
          const others = stuckOf(yield* store.entries, was.value.root).filter((latch) => latch.id !== current.id)
          for (const { stuck: _over, ...latch } of others) yield* store.write(latch)
          return endedFor({ ...current, stuck: was.value }, others)
        })

      /** A latch's timer: wait for its time, ask the opener, and settle by the answer; held goes round again at its new time. */
      const runLatch = (id: string): Effect.Effect<void> =>
        Effect.gen(function* () {
          for (;;) {
            const entry = yield* store.read(id)
            if (entry?.kind !== "latch") return
            yield* sleepUntil(entry.recheckAt)
            // Read again before the opener is asked: a withdrawal or a move another directory's server made in the
            // shared store meanwhile is seen here, never opened from the stale copy.
            const due = yield* store.read(id)
            if (due?.kind !== "latch" || due.directory !== entry.directory) return
            if (due.recheckAt > entry.recheckAt) continue
            const opened = yield* opener.open(due).pipe(
              Effect.catchTag("OpenerUnavailable", (unavailable) => unasked(due, unavailable.message).pipe(Effect.as(undefined))),
            )
            if (opened === undefined) continue
            yield* Option.match(Option.fromUndefinedOr(due.unasked), {
              onNone: () => Effect.void,
              onSome: (was) => Effect.logInfo("wake: the opener answered the latch again", { id, failed: was.count, message: was.why }),
            })
            const root = yield* rootWhen(heldOnFleet(opened), due.sessionID)
            const settled = yield* lockedLatches(
              Effect.gen(function* (): Effect.fn.Return<Settled> {
                const current = yield* store.read(id)
                if (current?.kind !== "latch" || current.directory !== due.directory) return { outcome: "gone" }
                if (opened.outcome === "held") {
                  const now = yield* Clock.currentTimeMillis
                  const recheckAt = Math.max(Math.min(opened.recheckAt, opened.opensAt), now + MIN_RECHECK_MS)
                  const next = heldAgain(current, { ...opened, recheckAt }, root, yield* store.entries, now)
                  yield* store.write(next)
                  return { outcome: "held", latch: next, before: current }
                }
                yield* store.remove(id)
                yield* dropJob(id, opened.outcome === "opened")
                if (opened.outcome === "opened") return { outcome: "opened", latch: current, over: yield* endHold(current) }
                return { outcome: "failed", latch: current, message: opened.message }
              }),
            )
            if (settled.outcome === "gone") return
            yield* changes.changed(settled.latch.sessionID)
            if (settled.outcome === "held") {
              yield* courier.mark(settled.latch.child, markOf(settled.latch)).pipe(Effect.ignore)
              if (minuteOf(settled.latch.opensAt) !== minuteOf(settled.before.opensAt)) yield* guard(settled.latch)
              // Off the latch's own fiber, whose cancel would end it.
              yield* Option.match(root, { onNone: () => Effect.void, onSome: (root) => FiberSet.run(later, tellHeld(root)) })
              continue
            }
            if (settled.outcome === "opened") {
              yield* courier.mark(settled.latch.child, undefined).pipe(Effect.ignore)
              yield* Option.match(settled.over, { onNone: () => Effect.void, onSome: (over) => FiberSet.run(later, tellOver(over)) })
              return
            }
            yield* courier.mark(settled.latch.child, { ...markOf(settled.latch), failed: settled.message }).pipe(Effect.ignore)
            const now = yield* Clock.currentTimeMillis
            const delivery = yield* courier.newDelivery
            yield* courier.deliver(settled.latch.sessionID, delivery, latchFailedLetter(settled.latch, settled.message, now), true).pipe(
              Effect.catchTag("DeliveryRefused", (refused) => Effect.logWarning("wake: a latch's failure did not reach its parent", { id, message: refused.message })),
            )
            return
          }
        })

      /** A latch's timer, or a job's follow; an alarm and a monitor have none here: their row runs them. */
      const arm = (entry: Entry, onlyIfMissing = false) => {
        switch (entry.kind) {
          case "alarm":
          case "monitor":
            return Effect.void
          case "latch":
            return FiberMap.run(timers, entry.id, runLatch(entry.id), { onlyIfMissing }).pipe(Effect.asVoid)
          case "job":
            // A job has no timer: its end is reconciled when announced (its runner's call, its watch), at the start, or by the sweep.
            return FiberMap.run(timers, entry.id, follow(entry.id), { onlyIfMissing }).pipe(Effect.asVoid)
        }
      }
      const disarm = (id: string) => FiberMap.remove(timers, id)

      // ── Setting ──

      const newID = (prefix: "w" | "j") =>
        Effect.gen(function* () {
          for (;;) {
            const id = `${prefix}${(yield* Random.nextIntBetween(0, ID_SPACE - 1)).toString(36).padStart(6, "0")}`
            if ((yield* store.read(id)) === undefined) return id
          }
        })

      /** Store what `make` builds for the calling session, unless the session holds `most` of its kind already. */
      const keep = <E extends Entry>(
        sessionID: string,
        prefix: "w" | "j",
        full: (count: number) => string,
        make: (place: Place) => E | WakeRejected,
        placed: (made: E) => Effect.Effect<void, WakeRejected> = () => Effect.void,
      ) =>
        locked(
          Effect.gen(function* () {
            const mine = ofSessions(yield* store.entries, [sessionID]).filter((entry) => fires(entry) && (entry.kind === "job") === (prefix === "j"))
            if (mine.length >= (prefix === "j" ? MAX_JOBS : MAX_PENDING)) return yield* new WakeRejected({ reason: full(mine.length) })
            const made = make({ id: yield* newID(prefix), sessionID, directory: config.directory, now: yield* Clock.currentTimeMillis })
            if (made instanceof WakeRejected) return yield* made
            yield* store.write(made)
            // Kept with what it needs beside it (an alarm's or a monitor's row), or not at all.
            yield* placed(made).pipe(Effect.tapError(() => store.remove(made.id)))
            return made
          }),
        )

      /** Set what `make` builds for the calling session: refuse a subagent and a full session, store it with its row, give it an OS job. */
      const set = <E extends Alarm | Monitor>(sessionID: string, make: (place: Place) => E | WakeRejected) =>
        Effect.gen(function* () {
          if ((yield* courier.parentOf(sessionID)) !== undefined) return yield* new WakeRejected({ reason: SUBAGENT })
          const entry = yield* keep(
            sessionID,
            "w",
            (count) => `this session has ${count} wakes pending, the most it takes; cancel one with wake_cancel first`,
            make,
            (made) =>
              newRow(made).pipe(
                Effect.mapError((refused) => new WakeRejected({ reason: `OpenCode's automation store did not take it: ${refused.message}` })),
                // Marked as having a row: a row of it gone from the store later was deleted there, which cancels it.
                Effect.flatMap((row) => store.write({ ...made, row })),
              ),
          )
          yield* changes.changed(sessionID)
          const warning = yield* guard(entry)
          return { entry, now: entry.setAt, ...(warning === undefined ? {} : { warning }) }
        })

      /** Drop entries (their timers and jobs) and notices; the ids that went. With `cancelledAt`, a latch's child reads cancelled. A job dropped is killed. */
      const drop = (entries: ReadonlyArray<Entry>, notices: ReadonlyArray<Notice>, cancelledAt?: number) =>
        Effect.gen(function* () {
          for (const entry of entries) {
            yield* disarm(entry.id)
            yield* FiberMap.remove(checking, entry.id)
            yield* store.remove(entry.id)
            yield* removeRows(entry)
            if (guarded(entry)) yield* dropJob(entry.id, false)
            if (entry.kind === "job") yield* runner.kill(entry.id).pipe(Effect.andThen(runner.unwatch(entry.id)))
            if (entry.kind === "latch" && cancelledAt !== undefined) yield* courier.mark(entry.child, { ...markOf(entry), cancelledAt } satisfies Mark).pipe(Effect.ignore)
          }
          for (const notice of notices) yield* store.removeNotice(notice.delivery)
          return [...entries.map((entry) => entry.id), ...notices.map((notice) => notice.wakeID)]
        })

      // ── Steering a latched start from outside ──

      /** The latch waiting to start `child`, read now. */
      const latchOf = (child: string) =>
        Effect.gen(function* () {
          const found = Option.fromUndefinedOr((yield* store.entries).find((entry): entry is Latch => entry.kind === "latch" && entry.child === child))
          if (Option.isNone(found)) return yield* new WakeRejected({ reason: `${child} has no waiting start: it opened, was withdrawn, or never latched.` })
          return found.value
        })

      const parentOf = (sessionID: string) => Effect.map(courier.parentOf(sessionID), Option.fromUndefinedOr)

      /**
       * Who steers `latch`, in the parent's words, or why `by` may not: the parent itself, a session above it, or the
       * owner (no session: the TUI or `bun cmd/wake/steer.ts`; or a root session, the owner's own). A sibling, the child, or any
       * session below the parent's line is refused.
       */
      const steererOf = (latch: Latch, asker: Option.Option<string>) =>
        Effect.gen(function* () {
          if (Option.isNone(asker)) return { words: "the owner", parent: false }
          const by = asker.value
          if (by === latch.sessionID) return { words: "you", parent: true }
          let above = yield* parentOf(latch.sessionID)
          for (let hops = 0; Option.isSome(above) && hops < MAX_STEER_HOPS; hops += 1) {
            if (above.value === by) return { words: `session ${by}, above you`, parent: false }
            above = yield* parentOf(above.value)
          }
          if (Option.isNone(yield* parentOf(by))) return { words: `the owner, from session ${by}`, parent: false }
          return yield* new WakeRejected({
            reason: `session ${by} may not steer ${latch.child}'s start: a session steers only its own subagents'; another's is withdrawn or moved from the owner's own session.`,
          })
        })

      /** Tell the parent once what another did to its latched start; `resume` wakes it to read it. */
      const tellParent = (latch: Latch, letter: Letter, resume: boolean) =>
        Effect.gen(function* () {
          const delivery = yield* courier.newDelivery
          yield* courier.deliver(latch.sessionID, delivery, letter, resume).pipe(
            Effect.catchTag("DeliveryRefused", (refused) => Effect.logWarning("wake: a latch's steering did not reach its parent", { id: latch.id, message: refused.message })),
          )
        })

      // The sweep's one fiber, for this server's life.
      yield* Effect.forkScoped(recovery)

      // Rows run their wake through this server while it runs (a stand-in store calls it; OpenCode's rows call the tools).
      yield* automations.attach(runRow)

      return {
        wake: (sessionID, ask) => set(sessionID, (place) => alarmOf(ask, place)),
        monitor: (sessionID, ask) =>
          set(sessionID, (place) => monitorOf(ask, place)).pipe(
            // Its first check runs now; its row runs the next ones, an interval apart.
            Effect.tap((placed) => FiberMap.run(checking, placed.entry.id, checkOnce(placed.entry.id), { onlyIfMissing: true })),
            Effect.map((placed): PlacedMonitor => ({
              ...placed,
              raised: Option.fromUndefinedOr(ask.intervalSeconds).pipe(
                Option.filter((asked) => asked < MIN_CHECK_EVERY_SECONDS),
                Option.map((asked) => raisedWords(placed.entry, asked)),
              ),
            })),
          ),
        latch: (ask) =>
          Effect.gen(function* () {
            const existing = Option.fromUndefinedOr(ask.child)
            const child = yield* Option.match(existing, { onNone: () => courier.newSession, onSome: Effect.succeed })
            const root = yield* rootWhen(ask.reasonCode === FLEET_UNAVAILABLE, ask.sessionID)
            const latch = yield* locked(
              Effect.gen(function* () {
                const entries = yield* store.entries
                if (Option.isSome(existing) && entries.some((entry) => entry.kind === "latch" && entry.child === child))
                  return yield* new WakeRejected({ reason: `subagent ${child} is already latched` })
                const now = yield* Clock.currentTimeMillis
                const made: Latch = {
                  kind: "latch",
                  id: yield* newID("w"),
                  sessionID: ask.sessionID,
                  directory: config.directory,
                  setAt: now,
                  child,
                  subagent: ask.subagent,
                  ...Struct.pick(ask, ["hold", "reason", "reasonCode"]),
                  ...Option.match(root, {
                    onNone: () => ({}),
                    onSome: (root) => ({ stuck: heldOn(Option.none(), stuckOf(entries, root), { root, reason: ask.reason }, now) }),
                  }),
                  opensAt: ask.opensAt,
                  recheckAt: Math.max(Math.min(ask.recheckAt, ask.opensAt), now + MIN_RECHECK_MS),
                  context: ask.context,
                }
                const publish = Option.match(existing, {
                  onSome: () => courier.mark(child, markOf(made)),
                  onNone: () =>
                    courier.child({
                      sessionID: child,
                      parentID: ask.sessionID,
                      directory: config.directory,
                      title: ask.subagent.description,
                      agent: ask.subagent.agent,
                      model: ask.subagent.model,
                      mark: markOf(made),
                    }),
                })
                // Keep the record first for recovery, but never leave it armed if the host refused the child.
                yield* store.write(made).pipe(
                  Effect.andThen(publish),
                  Effect.onError(() => store.remove(made.id)),
                  Effect.mapError((refused) => new WakeRejected({ reason: Option.match(existing, {
                    onSome: () => `the existing subagent could not be marked: ${refused.message}`,
                    onNone: () => `the latched subagent's session could not be made: ${refused.message}`,
                  }) })),
                )
                return made
              }),
            )
            yield* changes.changed(ask.sessionID)
            yield* guard(latch)
            yield* arm(latch)
            return { id: latch.id, child }
          }),
        job: (sessionID, ask) =>
          Effect.gen(function* () {
            const job = yield* keep(
              sessionID,
              "j",
              (count) => `this session has ${count} jobs kept, the most it takes; wait for one, or stop one with job({ action: "kill", id })`,
              (place) => jobOf({ ...ask, heavy: ask.heavy === true }, place),
            )
            // The entry is kept before the launch: a runner that calls `due` at once finds it.
            const launched = yield* runner.launch(specOf(job)).pipe(
              Effect.catchTag("JobRefused", (refused) =>
                locked(store.remove(job.id)).pipe(
                  Effect.andThen(Effect.fail(new WakeRejected({ reason: `the job did not start: ${refused.message}` }))),
                ),
              ),
            )
            seenJobs.set(job.id, sessionID)
            yield* changes.changed(sessionID)
            // No timer of its own: its watch announces its end, and the sweep starts counting toward its next look.
            yield* follow(job.id)
            return { job, launched }
          }),
        board: (sessionID) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const kept = new Map(
              ofSessions(yield* store.entries, [sessionID])
                .filter((entry): entry is Job => entry.kind === "job")
                .map((job) => [job.id, job] as const),
            )
            for (const id of kept.keys()) seenJobs.set(id, sessionID)
            const ids = [...seenJobs].flatMap(([id, owner]) => [id].filter(() => owner === sessionID))
            const read = yield* Effect.forEach(ids, (id) =>
              Effect.gen(function* () {
                const record = Option.fromNullishOr(yield* runner.read(id))
                const job = Option.fromNullishOr(kept.get(id))
                // A kept job the runner has no record of yet reads from its entry.
                const spec = record.pipe(
                  Option.map((each) => each.spec),
                  Option.orElse(() => Option.map(job, specOf)),
                )
                const tail = yield* runner.tail(id, BOARD_TAIL)
                return Option.toArray(spec).map((each) => ({
                  shown: jobShownOf(each, runOrStarting(Option.map(record, (found) => found.run)), tail),
                  kept: Option.isSome(job),
                }))
              }),
            )
            const live = (shown: JobShown) => shown.state === "starting" || shown.state === "running"
            const endedAt = (shown: JobShown) => shown.endedAt ?? shown.startedAt ?? shown.setAt
            const newest = (left: JobShown, right: JobShown) => right.setAt - left.setAt
            const all = read.flat()
            const running = all.filter((each) => live(each.shown)).map((each) => each.shown)
            // A kept job (its letter not yet sent) always shows; one whose entry went stays its while.
            const ended = all
              .filter((each) => !live(each.shown) && (each.kept || now - endedAt(each.shown) <= ENDED_SHOWN_MS))
              .map((each) => each.shown)
              .toSorted(newest)
              .slice(0, ENDED_SHOWN)
            const shown = [...running.toSorted(newest), ...ended]
            // What leaves the board is forgotten.
            for (const id of ids) if (!shown.some((each) => each.id === id)) seenJobs.delete(id)
            return { now, jobs: shown }
          }),
        stop: (sessionID, id) =>
          Effect.gen(function* () {
            const found = Option.filter(Option.fromNullishOr(yield* runner.read(id)), (record) => record.spec.sessionID === sessionID)
            if (Option.isNone(found)) return yield* new WakeRejected({ reason: `No job ${id} in this session.` })
            const record = found.value
            const run = record.run
            if (over(run)) return yield* new WakeRejected({ reason: `Job ${id} is not running: ${endWords(jobShownOf(record.spec, run, ""))}.` })
            yield* runner.kill(id)
            yield* changes.changed(sessionID)
            // A stop takes nothing: its end is reconciled now, and fires its letter once recorded.
            yield* again(id, 0)
          }),
        jobs: (sessionID) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const kept = new Map(
              ofSessions(yield* store.entries, [sessionID])
                .filter((entry): entry is Job => entry.kind === "job")
                .map((entry) => [entry.id, entry] as const),
            )
            const ids = new Set([...kept.keys(), ...(yield* runner.owed({ sessionID }))])
            const listed = yield* Effect.forEach(ids, (id) =>
              Effect.gen(function* () {
                const record = Option.fromNullishOr(yield* runner.read(id))
                const run = runOrStarting(Option.map(record, (each) => each.run))
                const slot = Option.flatMapNullishOr(record, (each) => each.delivery)
                const held = Option.flatMap(slot, ({ delivery }) =>
                  Match.value(delivery).pipe(
                    Match.when({ state: "delivering" }, (open) => heldBy(open.holder, (call) => call.call)),
                    Match.orElse(() => Option.none<string>()),
                  ),
                )
                const job = Option.orElse(Option.fromUndefinedOr(kept.get(id)), () => Option.map(Option.filter(record, () => Option.isSome(held)), ({ spec }) => jobOfSpec(spec)))
                return Option.map(job, (each): ListedJob => ({ job: each, run, held }))
              }),
            )
            return { now, jobs: listed.flatMap(Option.toArray).toSorted((left, right) => left.job.setAt - right.job.setAt) }
          }),
        check: viewed,
        rides,
        compacting: (sessionID, answer) => settleHeld(sessionID, (holder, call) => answer(call, holder.message).pipe(Effect.flatMap((said) => fateOf(holder, call, said)))),
        recheckOwner: (sessionID) => settleHeld(sessionID, (holder, call) => ask(holder, call).pipe(Effect.flatMap((said) => fateOf(holder, call, said)))),
        park: (sessionID, id, call) => watch(sessionID, id, 0, Option.fromNullishOr(call)),
        wait: (sessionID, id, ms, call) => watch(sessionID, id, ms, Option.fromNullishOr(call)),
        kill: (sessionID, id, call) =>
          Effect.gen(function* () {
            const before = yield* viewed(sessionID, id)
            if (over(before.view.run)) return yield* watch(sessionID, id, 0, Option.fromNullishOr(call))
            return yield* watch(sessionID, id, KILL_WAIT_MS, Option.fromNullishOr(call), runner.kill(id))
          }),
        answered: (sessionID, call, outcome) =>
          Effect.gen(function* () {
            const key = callKey(sessionID, call)
            const id = calls.get(key)
            if (id === undefined) return
            calls.delete(key)
            if (outcome === "failed") {
              return yield* handBack(id)
            }
            yield* serially(id)(
              Effect.gen(function* () {
                const slot = yield* slotIn(id)
                if (Option.isNone(slot) || slot.value.delivery.state !== "delivering") return
                const held = slot.value.delivery
                if (held.holder.kind === "letter" || held.holder.sessionID !== sessionID || held.holder.call !== call.id || held.holder.message !== call.message) return
                yield* delivered(id, slot.value, "answer")
              }),
            )
          }),
        cancel: (sessionID, id) =>
          Effect.gen(function* () {
            const gone = yield* lockedLatches(
              Effect.gen(function* () {
                const wakes = ofSessions(yield* store.entries, [sessionID]).filter((entry) => entry.kind !== "job")
                const entries = wakes.filter((entry) => id === undefined || entry.id === id)
                const notices = ofSessions(yield* store.notices, [sessionID]).filter((notice) => id === undefined || notice.wakeID === id)
                if (id !== undefined && isJobID(id))
                  return yield* new WakeRejected({ reason: `${id} is a job, which wake_cancel does not stop: job({ action: "kill", id: "${id}" }) stops it.` })
                if (id !== undefined && entries.length === 0 && notices.length === 0) {
                  const pending = wakes.map((entry) => entry.id)
                  return yield* new WakeRejected({ reason: `No pending wake ${id} in this session. Pending: ${pending.length === 0 ? "none" : pending.join(", ")}.` })
                }
                return yield* drop(entries, notices, yield* Clock.currentTimeMillis)
              }),
            )
            if (gone.length > 0) yield* changes.changed(sessionID)
            return [...new Set(gone)]
          }),
        withdraw: (child, by) =>
          Effect.gen(function* () {
            const who = yield* steererOf(yield* latchOf(child), Option.fromUndefinedOr(by))
            const gone = yield* lockedLatches(
              Effect.gen(function* () {
                // Read under the lock: it may have opened or gone meanwhile.
                const current = yield* latchOf(child)
                yield* drop([current], [], yield* Clock.currentTimeMillis)
                return current
              }),
            )
            yield* changes.changed(gone.sessionID)
            if (!who.parent) yield* tellParent(gone, latchWithdrawnLetter(gone, who.words, yield* Clock.currentTimeMillis), true)
            return { id: gone.id, parent: gone.sessionID }
          }),
        remodel: (child, model, by) =>
          Effect.gen(function* () {
            if (!/^[^/\s]+\/\S+$/.test(model)) return yield* new WakeRejected({ reason: `${model} is not a model: name it as provider/id, e.g. anthropic/claude-opus-4-5.` })
            const who = yield* steererOf(yield* latchOf(child), Option.fromUndefinedOr(by))
            const moved = yield* lockedLatches(
              Effect.gen(function* () {
                const current = yield* latchOf(child)
                // Decided at once, and armed by this server from now on: another directory's server, whose copy this
                // was, sees it moved and lets it go (`runLatch`).
                // Another provider's hold is its own: what it was held on says nothing of the new one.
                const { stuck, ...rest } = current
                const kept = Option.filter(Option.fromUndefinedOr(stuck), () => sameProvider(current.subagent.model, model))
                const next: Latch = { ...rest, ...Option.match(kept, { onNone: () => ({}), onSome: (stuck) => ({ stuck }) }), directory: config.directory, subagent: { ...current.subagent, model }, recheckAt: yield* Clock.currentTimeMillis }
                yield* store.write(next)
                return { next, before: current }
              }),
            )
            yield* changes.changed(moved.next.sessionID)
            yield* courier.mark(child, markOf(moved.next)).pipe(Effect.ignore)
            if (moved.before.directory !== moved.next.directory) yield* guard(moved.next)
            yield* arm(moved.next)
            if (!who.parent) yield* tellParent(moved.next, latchRemodelledLetter(moved.next, who.words, moved.next.recheckAt), false)
            return { id: moved.next.id, parent: moved.next.sessionID }
          }),
        list: (sessionID) =>
          Effect.gen(function* () {
            const entries = yield* store.entries
            const others = entries.filter((entry): entry is Alarm => entry.kind === "alarm" && entry.sessionID !== sessionID && Predicate.isNotUndefined(entry.newSession))
            return {
              now: yield* Clock.currentTimeMillis,
              entries: yield* running(ofSessions(entries, [sessionID])),
              notices: ofSessions(yield* store.notices, [sessionID]),
              foreign: yield* runningElsewhere(others),
            }
          }),
        pending: (sessionIDs) =>
          Effect.gen(function* () {
            return {
              now: yield* Clock.currentTimeMillis,
              entries: (yield* running(ofSessions(yield* store.entries, sessionIDs)))
                .filter(shown)
                .map(shownOf)
                .toSorted((left, right) => left.dueAt - right.dueAt),
              notices: ofSessions(yield* store.notices, sessionIDs),
            }
          }),
        due: (id) =>
          Effect.gen(function* () {
            const entry = yield* store.read(id)
            // A job whose entry went may still owe its delivery (an owner's call took the end and did not hand it over): its record says.
            if (entry === undefined && isJobID(id)) return { outcome: yield* reconcile(id) }
            if (entry === undefined) {
              yield* dropJob(id, true)
              return { outcome: "gone" as const }
            }
            if (entry.directory !== config.directory) return { outcome: "pending" as const }
            // A job's runner announces its end once its exit is recorded: reconcile it from that record now.
            if (entry.kind === "job") return { outcome: yield* reconcile(id) }
            const now = yield* Clock.currentTimeMillis
            if (entry.kind !== "alarm" || (entry.firing === undefined && entry.dueAt > now + 1000)) {
              yield* arm(entry, true)
              return { outcome: "pending" as const }
            }
            if (yield* aloneKept(entry)) return { outcome: "pending" as const }
            if (isNotice(entry)) {
              const { outcome } = yield* fireClaimed(entry)
              return { outcome: yield* dueAs(entry, outcome) }
            }
            if (yield* batchKept(entry, now)) {
              yield* claimDue(entry.sessionID, false)
              if (yield* inKeptBatch(id)) return { outcome: "pending" as const }
              return { outcome: "fired" as const }
            }
            yield* disarm(id)
            const fired = yield* fire(id, alarmFire, true)
            const after = yield* store.read(id)
            if (after !== undefined) yield* arm(after)
            return { outcome: fired === "done" || fired === "again" ? ("fired" as const) : fired }
          }),
        start: Effect.gen(function* () {
          // Titles first, then the entries: an entry is stored before its job is registered, so a job listed has its entry listed unless it truly went.
          const titles = yield* backstop.titles.pipe(
            Effect.catchTag("BackstopRefused", (refused) => Effect.logWarning("wake: the OS jobs could not be listed", { message: refused.message }).pipe(Effect.as(undefined))),
          )
          const ids = yield* store.ids
          const entries = yield* store.entries
          const own = entries.filter((entry) => entry.directory === config.directory)
          // Before anything reconciles them, so what a rest places goes in the order it came due.
          yield* gatherEnds(own.filter((entry) => entry.kind === "job"))
          gathered = true
          for (const entry of own) yield* (entry.kind === "job" ? follow(entry.id) : arm(entry))
          yield* resumeOwed(entries, own)
          yield* reconcileRows(own)
          // What came due while no server ran, or a batch a stop cut short, goes now, one letter for each session.
          const now = yield* Clock.currentTimeMillis
          const batches = yield* store.batches
          const owing = new Set([
            ...batches.filter((batch) => batch.directory === config.directory).map((batch) => batch.sessionID),
            ...own.filter((entry) => claimOf(entry, now, "wake").length > 0).map((entry) => entry.sessionID),
          ])
          // A monitor not checked for an interval is checked now: a condition met while no server ran is told once, now.
          for (const entry of own)
            if (entry.kind === "monitor" && Predicate.isUndefined(entry.met) && (entry.last?.at ?? 0) + entry.intervalSeconds * 1000 <= now)
              yield* FiberMap.run(checking, entry.id, checkOnce(entry.id), { onlyIfMissing: true })
          // Each claim waits for its session's checks just started: a condition met while no server ran shares the letter.
          // Side by side: a session whose turn still ends does not hold up the others.
          yield* Effect.forEach(
            owing,
            (sessionID) => claimDue(sessionID, true).pipe(Effect.catchCause((cause) => Effect.logWarning("wake: a claim at the start did not finish", { sessionID, cause: Cause.pretty(cause) }))),
            { concurrency: 16, discard: true },
          )
          if (titles === undefined) return
          for (const title of titles) {
            const id = idOfTitle(title)
            if (id !== undefined && !ids.includes(id)) yield* dropJob(id, false)
          }
          for (const entry of own) if (guarded(entry) && !titles.includes(titleOf(entry.id))) yield* guard(entry)
        }),
        forget: (sessionID) =>
          Effect.gen(function* () {
            yield* settleHeld(sessionID, () => Effect.succeed("nobody"))
            for (const [id, owner] of seenJobs) if (owner === sessionID) seenJobs.delete(id)
            const gone = yield* locked(
              Effect.gen(function* () {
                const entries = yield* store.entries
                const children = entries.filter((entry) => entry.kind === "latch" && entry.child === sessionID && entry.sessionID !== sessionID)
                return {
                  owners: [...new Set(children.map((entry) => entry.sessionID))],
                  ids: yield* drop([...ofSessions(entries, [sessionID]), ...children], ofSessions(yield* store.notices, [sessionID])),
                }
              }),
            )
            if (gone.ids.length > 0) yield* changes.changed(sessionID)
            for (const owner of gone.owners) yield* changes.changed(owner)
          }),
        row: runRow,
        read: (delivery) =>
          Effect.gen(function* () {
            const notice = yield* locked(
              Effect.gen(function* () {
                const found = (yield* store.notices).find((candidate) => candidate.delivery === delivery)
                if (found !== undefined) yield* store.removeNotice(delivery)
                return found
              }),
            )
            if (notice !== undefined) yield* changes.changed(notice.sessionID)
          }),
      }
    }),
  )
