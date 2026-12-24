// The contracts the kernel needs from outside: the worker processes, the store
// of each session's bindings, OpenCode's sessions and agents, the tools of the
// call at hand, and the files a cell attaches. Each states its failures;
// `laws.ts` states what every implementation owes.
import { Context, type Effect, type Option, Schema, type Stream } from "effect"
import type { Standing } from "./cell-line.ts"
import type { FileTooLarge, FileUnreadable } from "./attachment.ts"
import type { CellTimeState } from "./cell-time.ts"
import type { CacheTime, RunningChild } from "./status.ts"
import type { CallState, ContinuationOutcome, CutReason, Evaluation, Json, Listing, MapRecord, Snapshot, SnapshotBinding, Withheld } from "./frame.ts"
import type { CutMark, Operation } from "./operations.ts"
import type { KernelSessionId } from "./session.ts"
import type { CallFailed, Rule } from "./tools.ts"

// ── Workers ──

/** The session's worker is gone: it exited, used its compute, did not start, broke the protocol or was stopped (`stopped`: the host's own `stop`, no failure of the worker). */
export class WorkerLost extends Schema.TaggedError<WorkerLost>()("WorkerLost", { message: Schema.String, stopped: Schema.optionalKey(Schema.Boolean) }) {}

/**
 * A snapshot as the host took it, for the log: the bytes its frame took, when the worker sent one, and the bytes of
 * every frame between the host and the worker since the snapshot before it (`crossed`).
 */
export interface Taken extends Snapshot {
  readonly bytes?: number
  readonly crossed?: number
  /** To be run once the bindings are stored: until then each cell that runs on still names what it set before them. */
  readonly landed?: Effect.Effect<void>
}

/** What a reopened worker found in its session's own file: the names it held, and the names the worker defined of them. */
export interface Reopened {
  readonly kept: ReadonlyArray<string>
  readonly restored: ReadonlyArray<string>
}

/** A snapshot that took past the wait it was given (`withinMs`): the worker lives on, its bindings held, none stored this time. */
export class SnapshotLate extends Schema.TaggedError<SnapshotLate>()("SnapshotLate", { withinMs: Schema.Number }) {}

/**
 * A call's answer whose work goes on after it: a shell still running at its limit, a job started, a subagent
 * running. `handle` names the work, which its own deliverer tells the end of; `value` is what the call answered.
 */
export class Unfinished extends Schema.TaggedClass<Unfinished>()("Unfinished", { handle: Schema.String, value: Schema.Json }) {
  static readonly is = (value: unknown): value is Unfinished => Schema.is(Unfinished)(value)
}

/** What one call answers: a value, or work still running. */
export type Answer = Json | Unfinished

/**
 * How a call's answer settles its handle: a value, or `started` with what it started, which hands the handle on
 * (handle.ts `Handed`): what it started is told by its own deliverer, once, and no letter is the handle's.
 */
export type Settled = { readonly disposition: "succeeded"; readonly value: Json } | { readonly disposition: "started"; readonly to: string }
export const settleOf = (answer: Answer): Settled => {
  if (Unfinished.is(answer)) return { disposition: "started", to: answer.handle }
  return { disposition: "succeeded", value: answer }
}

/** What the worker tells a call beside its input: whether the cell asked for its handle, and the cell's waiting budget left (ms). */
export interface How {
  readonly explicit: boolean
  readonly remainingMs: number
  /** Tells the call's newest line of output as the tool reports it, for its status (status.ts). */
  readonly report?: (line: string) => Effect.Effect<void>
  /** Tells how to read the call's newest line of output where its tool writes it (a shell's file), for its status. */
  readonly follow?: (last: Effect.Effect<Option.Option<string>>) => Effect.Effect<void>
  /**
   * Tells that the call answers by itself within `remainingMs` (a shell held to the hold, hold.ts): the cut at the
   * cell's bound waits for its answer, for at most the grace, so the two never race.
   */
  readonly bounded?: Effect.Effect<void>
  /** The id the call takes as a `call` handle when it is still running at its hold (hold.ts). */
  readonly handle?: string
  /**
   * Tells, as the call runs on past its hold as a handle, what ends when its work ends: while it runs, a cell resting
   * on its timers beside it waits for no bound (something still runs that may end the wait).
   */
  readonly runsOn?: (ended: Effect.Effect<void>) => Effect.Effect<void>
  /**
   * Tells that the call outlasted its hold, when the cell can outlive its turn: the turn ends, the cell runs on, and the
   * call stays the cell's own, never a handle. Absent (psychoscript, an automation): the call is a handle past its hold.
   */
  readonly outlasts?: Effect.Effect<void>
}

/** One cell to run: its source, the tools it may call, and how a call runs. */
export interface Cell {
  readonly source: string
  readonly tools: ReadonlyArray<Listing>
  /** The tools withheld from the cell's agent, with their reasons (frame.ts `Withheld`). */
  readonly withheld?: ReadonlyArray<Withheld>
  readonly call: (name: string, input: Json, how: How) => Effect.Effect<Answer, CallFailed>
  /** When its call arrived on the host's clock, for the log: the time before its worker was ready is from here. */
  readonly arrivedAt?: number
  /** An automation's cell: no session waits on it, so it is never cut and a call's unfinished answer is only its value. */
  readonly automation?: boolean
  /** The most this cell waits on its calls, when it is less than the kernel's own wait (hold.ts `waitOf`: a root's 30 s). */
  readonly waitMs?: number
  /** Whether one of the session's permission asks is open now: the waiting clock stands still while it is, for at most `askMs`. */
  readonly asking?: Effect.Effect<boolean>
  /** The last cut's record, which the cell reads as `kernel.cut`. */
  readonly cut?: Json
  /**
   * When the session's status is due (status.ts `statusDue`), read as the cell starts to wait: a cell still waiting
   * then is cut, reason `status`, its calls kept as handles and named in its answer. None: no status is due.
   */
  readonly statusAt?: Effect.Effect<Option.Option<number>>
  /**
   * The cell as it runs on past its answer: `opened` (whether it was recorded) before the cell answers and names it by `handle`, with where it
   * stands (`stands`; none for work a psychoscript cell left past its top level); `ended` once, when it ends, so the session wakes.
   */
  readonly continuation?: {
    /**
     * `cancel` stops it, and no line, call or timer of it starts after. The calls a cell has in flight are interrupted;
     * those of work left past a top level (psychoscript) are answered, each kept running as its own handle. `lost`: its end
     * were it lost now, with this server, so what its call answers is not known. `leave` stops it once it was told as lost:
     * of its calls only those that take another work's end on themselves (waiting.ts `takesEnd`) are interrupted.
     */
    readonly opened: (handle: string, startedAt: number, cancel: Effect.Effect<ReadonlyArray<Detached>>, stands: Option.Option<Stands>, lost: Effect.Effect<ContinuationEnd>, leave: Effect.Effect<void>) => Effect.Effect<boolean>
    readonly ended: (end: ContinuationEnd) => Effect.Effect<void>
    /** Its worker ended and it did not: the next worker resumes it where it stood. `lost` gives this park of it up, unless one did. */
    readonly parked?: (lost: Effect.Effect<void>) => Effect.Effect<void>
    /** Where it is to stand, stored before the line runs: false, and the line does not run. Absent: nothing stores it. */
    readonly line?: (handle: string, at: Standing) => Effect.Effect<boolean>
  }
}

/** A running cell as it stands now: its line, and the newest output of the call it waits on. */
export interface Stands {
  readonly at: Effect.Effect<Standing>
  readonly last: Effect.Effect<Option.Option<string>>
}

/** How a cell that ran on ended: the handle its answer named it by, how, and what it wrote after that answer. */
export interface ContinuationEnd {
  readonly handle: string
  readonly outcome: ContinuationOutcome
  readonly output: string
  /** Where it stood at its end; none for work past a cell's top level (psychoscript). */
  readonly at?: Standing
  /** The tools it called since its answer, those in flight then too. */
  readonly since?: ReadonlyArray<string>
  /** The last call of work that stands at no line, lost. */
  readonly lastCall?: string
  /** What such work set that no save has; a cell's own is in `at`. */
  readonly unsaved?: ReadonlyArray<string>
  /** A lost one's: what the call it waited on answered, as text (of several, each by its name). None: it waited on none, or that is not known. */
  readonly answered?: string
  /** The `state` field of that answer, when it waited on one call whose answer has one (a shell's: `running`, or its end). */
  readonly answeredState?: string
  /** It was stopped because the line it was to run next could not be stored. */
  readonly unwritten?: boolean
  /** What the save at its end says of its bindings: those left out, or why none was stored. Absent: nothing to say. */
  readonly saved?: string
}

/** One of a cut cell's calls in flight, kept running: a handle by `handle`, and its own answer when it ends. */
export interface Detached {
  readonly name: string
  readonly input: Json
  readonly handle: string
  /** When it was made, on the host's clock. */
  readonly startedAt: number
  /** Its newest line of output, when its tool reported one. */
  readonly last?: Effect.Effect<Option.Option<string>>
  /** Its answer, the moment it ends; an interrupted call's never comes. */
  readonly result: Effect.Effect<Answer, CallFailed>
  /** Stops the call: a cancel, the owner's stop, or a handle that could not be recorded. */
  readonly interrupt: Effect.Effect<void>
}

/** How a cell was cut short (spec "How a cell ends"), each of its calls in exactly one list. */
export interface Cut {
  readonly reason: CutReason
  /** In flight, kept running, each a handle. */
  readonly detached: ReadonlyArray<Detached>
  /** Stopped at the bound (`atBound: "interrupt"`): its effect may have happened. */
  readonly interrupted: ReadonlyArray<{ readonly name: string; readonly input: Json; readonly mayHaveRun: true }>
  /** Ended before the cut was decided, while the cell still waited on its fellows. */
  readonly finished: ReadonlyArray<{ readonly name: string; readonly input: Json; readonly value: Json }>
  /** Every call that answered with work still running. */
  readonly started: ReadonlyArray<{ readonly name: string; readonly handle: string }>
  /** The cell's journal: each call it made, in order. */
  readonly calls: ReadonlyArray<{ readonly name: string; readonly input: Json; readonly state: CallState; readonly handle?: string }>
  readonly maps: ReadonlyArray<MapRecord>
  /** The timers the cell awaited: the sign of a poll. */
  readonly sleeps: number
  /** As many cells ran on as may: this one could not, and where it stood. */
  readonly full?: Standing
  /** Its worker lives on: other cells run in it. */
  readonly spared?: boolean
}

/** One cell's outcome: what it wrote outside `console`, and its evaluation; a cut cell's cut, and its bindings as stored, since its worker is retired. */
export interface CellResult extends Evaluation {
  readonly output: string
  readonly cut?: Cut
  readonly snapshot?: Snapshot
  /** The calls it left running past their holds, each kept as a handle whose end wakes the session. */
  readonly kept?: ReadonlyArray<{ readonly name: string; readonly handle: string }>
  /** Its turn ended and it runs on: its handle, and where it stood. `unkept`: no registry could record it, so it was stopped there. */
  readonly runsOn?: Standing & { readonly handle: string; readonly unkept?: boolean }
}

/**
 * The worker processes, one per session, each in the session's working
 * directory. Every operation but `start` runs on the session's live worker and
 * fails with `WorkerLost` when it has none. A cell, a snapshot and a restore
 * run under the compute limit; past it the worker is killed. Interrupting a
 * cell kills its worker. A worker that is killed or dies takes every binding
 * since its last snapshot with it.
 */
export class Workers extends Context.Service<
  Workers,
  {
    /** Whether the session's worker runs. */
    readonly alive: (session: KernelSessionId) => Effect.Effect<boolean>
    /** Starts the session's worker in `directory`, ending any it had, and waits until it is ready. */
    readonly start: (session: KernelSessionId, directory: string) => Effect.Effect<void, WorkerLost>
    readonly evaluate: (session: KernelSessionId, cell: Cell) => Effect.Effect<CellResult, WorkerLost>
    /**
     * The worker's bindings as structured clones, with those it could not encode named, and the bytes its frame took.
     * Waited on, never the cell's compute: within the waiting budget (the kernel's, or `waitMs` when less). Past it
     * the worker lives on and finishes it before its next cell (that cell's wait pays for it): `SnapshotLate`.
     * `final`: the worker is to be stopped after, so the cells that run on in it run no further once it is taken.
     */
    readonly snapshot: (session: KernelSessionId, waitMs?: number, final?: boolean) => Effect.Effect<Taken, WorkerLost | SnapshotLate>
    /**
     * Puts stored bindings back into the worker: the names it defined. The session waits on it as on a call, so it is
     * bounded by the waiting budget (the kernel's, or `waitMs` when less: the next cell's own) and never by the compute
     * limit; the next cell's wait is charged its time.
     */
    readonly restore: (session: KernelSessionId, bindings: ReadonlyArray<SnapshotBinding>, waitMs?: number) => Effect.Effect<ReadonlyArray<string>, WorkerLost>
    /**
     * Has a new worker open the session's own file of bindings (worker/kept.ts), take it over from any earlier worker
     * and restore what it holds, bounded as `restore` is: the names the file held and the names the worker defined.
     * From then on the worker stores each snapshot there itself, and the snapshot carries no binding (`Taken.kept`).
     * None: these workers keep no file, or the file holds no snapshot yet (the store's entry, `Snapshots`, is restored).
     */
    readonly reopen: (session: KernelSessionId, waitMs?: number) => Effect.Effect<Option.Option<Reopened>, WorkerLost>
    /** Kills the session's worker, if it has one. */
    readonly stop: (session: KernelSessionId) => Effect.Effect<void>
  }
>()("dotfiles-opencode/kernel/Workers") {}

// ── Snapshots ──

/**
 * Each session's stored bindings: the last snapshot of its worker, which a new
 * worker restores. A store that cannot be read, or holds something else,
 * holds no bindings.
 */
export class Snapshots extends Context.Service<
  Snapshots,
  {
    readonly load: (session: KernelSessionId) => Effect.Effect<ReadonlyArray<SnapshotBinding>>
    readonly save: (session: KernelSessionId, bindings: ReadonlyArray<SnapshotBinding>) => Effect.Effect<void>
    readonly drop: (session: KernelSessionId) => Effect.Effect<void>
  }
>()("dotfiles-opencode/kernel/Snapshots") {}

// ── Sessions ──

/** The host could not read the session. */
export class SessionUnreadable extends Schema.TaggedError<SessionUnreadable>()("SessionUnreadable", {
  session: Schema.String,
  message: Schema.String,
}) {}

/** Where a session's worker runs, and the permission rules its cell's tools are filtered by. */
export interface Scope {
  readonly directory: string
  readonly rules: ReadonlyArray<Rule>
  /** Whether the session is a root (it has no parent): the owner's turn, which no await of a call holds past the hold (hold.ts). */
  readonly root: boolean
}

/** OpenCode's sessions and agents, as the kernel reads them. */
export class Sessions extends Context.Service<
  Sessions,
  {
    /** The session's working directory, its agent's rules then its own, and whether it is a root. An agent that cannot be read has no rules. */
    readonly scope: (session: KernelSessionId, agent: string) => Effect.Effect<Scope, SessionUnreadable>
  }
>()("dotfiles-opencode/kernel/Sessions") {}

// ── Call handles ──

/** How a detached call ended, as the registry is told it (mods/wake/handle.ts `Outcome`). */
export type CallOutcome = "succeeded" | "failed" | "lost" | "declined" | "started"

/**
 * The handle registry, as the kernel reaches it (the wakes' HANDLES RPC): it records each call a cut left in flight
 * before the call's end is observed, is told that end once, and tells which handles' work is to stop (a cancel, the
 * owner's stop). A cell reads it through `tools.handles`. A registry that cannot be reached opens nothing.
 */
export class CallHandles extends Context.Service<
  CallHandles,
  {
    /** Records a `call` handle of `session`, with what it ran and when it started; false when it was not recorded. A routine tool's (routine.ts) is recorded as one: its success nobody awaited starts no turn. */
    readonly open: (session: KernelSessionId, id: string, tool: string, ran: { readonly note: string; readonly startedAt: number } & Partial<Standing>) => Effect.Effect<boolean>
    /** The running cell `id` is about to stand at `at`: whether its row says so, stored when this returns. False: the line must not run. */
    readonly line: (id: string, at: Standing) => Effect.Effect<boolean>
    /** The cells that ran on, as the plugin stops, each as its last save left it: on their rows when this returns, if a registry still hears. */
    readonly stopped: (cells: ReadonlyArray<{ readonly id: string; readonly at: Standing }>) => Effect.Effect<void>
    /**
     * Its end, once: a value, the reason it failed, or what it started; with `record`, the call's end as its kernel
     * call's record has it, which the handle's letter carries for the transcript to read as that call's completion.
     * `awaited`: a cell waited on the handle, so its end wakes the session whatever its tool. `cell`: the end of a cell
     * that ran on: the characters its letter may show, and whether it is routine (H13: it starts no turn).
     */
    readonly settle: (id: string, outcome: CallOutcome, value: Option.Option<Json>, to: Option.Option<string>, record: Option.Option<Operation>, awaited: boolean, cell?: { readonly viewChars: number; readonly routine: boolean }) => Effect.Effect<void>
    /** The handles whose work is to be interrupted, as the registry tells them. */
    readonly cancelled: Stream.Stream<ReadonlyArray<string>>
    /** The handles another instance of the registry is to tell as lost while this kernel runs yet (plugins reloaded under a turn). */
    readonly lost: Stream.Stream<ReadonlyArray<string>>
    /** This kernel runs none of `ids` (`lost`) any more and settled each whose end it knows: the registry tells the rest as lost. */
    readonly left: (ids: ReadonlyArray<string>) => Effect.Effect<void>
    /** `tools.handles.<action>(input)` in a cell of `session`: `get`, `list` or `cancel`, answered at once. */
    readonly read: (session: KernelSessionId, action: HandleAction, input: Json) => Effect.Effect<Json, CallFailed>
  }
>()("dotfiles-opencode/kernel/CallHandles") {}

// ── Cache clock ──

/**
 * When each session's newest request went out and its cache's lifetime, as the cache mod knows them (its `clock`
 * RPC and `sent` event). A host without the cache mod answers none and tells nothing, so no status is ever due.
 */
export class CacheClock extends Context.Service<
  CacheClock,
  {
    readonly last: (session: KernelSessionId) => Effect.Effect<Option.Option<CacheTime>>
    /**
     * Each primary request as it goes out: its session, when, and its cache's lifetime; `kept` when the cache mod's
     * keep-warm decides that cache's warmth, so the idle status never wakes the session for it.
     */
    readonly sent: Stream.Stream<{ readonly session: string; readonly kept?: boolean } & CacheTime>
  }
>()("dotfiles-opencode/kernel/CacheClock") {}

/** A session's subagents still at work, as its status names them (status.ts `RunningChild`). */
export class Children extends Context.Service<
  Children,
  { readonly running: (session: KernelSessionId, now: number) => Effect.Effect<ReadonlyArray<RunningChild>> }
>()("dotfiles-opencode/kernel/Children") {}

/** Wakes an idle session with a message it reads at once (a status of its running calls). */
export class Wakes extends Context.Service<
  Wakes,
  { readonly wake: (session: KernelSessionId, notice: { readonly text: string; readonly description: string }) => Effect.Effect<void> }
>()("dotfiles-opencode/kernel/Wakes") {}

/** What a cell asks of its handles. */
export const HANDLE_ACTIONS = ["get", "list", "cancel"] as const
export type HandleAction = (typeof HANDLE_ACTIONS)[number]

// ── Toolbox ──

/** The tools one cell may call: what `tools.list()` shows, and the call itself. */
export interface CellTools {
  readonly listing: ReadonlyArray<Listing>
  /** The tools the agent's rules withhold, each with the reason it states: a cell naming one is told it. */
  readonly withheld: ReadonlyArray<Withheld>
  readonly call: (id: string, input: Json, how?: How) => Effect.Effect<Json, CallFailed>
  /** The cell was cut: the calls still running are marked in the call's record (operations.ts `Journal.cut`). */
  readonly cut?: (marks: ReadonlyArray<CutMark>) => Effect.Effect<void>
  /** How a call the cut kept as `handle` ended, as the call's record has it (operations.ts `Journal.settled`). */
  readonly settled?: (handle: string) => Option.Option<Operation>
  /** The call told `How.handle` is kept as it past its hold: marked in the call's record (operations.ts `Journal.kept`). */
  readonly kept?: (handle: string) => Effect.Effect<void>
}

/**
 * The tools of the kernel call at hand, provided for that call: through the
 * agent's runtime when the kernel is it, else each registered tool's own
 * `execute` with the call's context.
 */
export class Toolbox extends Context.Service<
  Toolbox,
  {
    /** The tools a cell reaches under `rules`. */
    readonly reach: (rules: ReadonlyArray<Rule>) => Effect.Effect<CellTools>
  }
>()("dotfiles-opencode/kernel/Toolbox") {}

// ── Cell times ──

/**
 * Each session's view of its cells' times (cell-time.ts), kept across a
 * restart so the last hour survives it. A store that cannot be read, or holds
 * something else, holds the empty view.
 */
export class CellTimes extends Context.Service<
  CellTimes,
  {
    readonly load: (session: KernelSessionId) => Effect.Effect<CellTimeState>
    readonly save: (session: KernelSessionId, state: CellTimeState) => Effect.Effect<void>
    readonly drop: (session: KernelSessionId) => Effect.Effect<void>
  }
>()("dotfiles-opencode/kernel/CellTimes") {}

/**
 * Tells a root session something without waking it: the message waits for its
 * next turn. A session with a parent is told nothing.
 */
export class Notices extends Context.Service<
  Notices,
  { readonly tell: (session: KernelSessionId, notice: { readonly text: string; readonly description: string }) => Effect.Effect<void> }
>()("dotfiles-opencode/kernel/Notices") {}

// ── Files ──

/**
 * The files a cell attaches (attachment.ts), read after the cell. A path that
 * names no regular file, or one that cannot be read, fails `FileUnreadable`
 * with the reason; a file over `limit` bytes fails `FileTooLarge` unread.
 */
export class Files extends Context.Service<
  Files,
  {
    /** The bytes of the regular file at `path`, an absolute path, when it holds at most `limit` of them. */
    readonly read: (path: string, limit: number) => Effect.Effect<Uint8Array, FileUnreadable | FileTooLarge>
  }
>()("dotfiles-opencode/kernel/Files") {}
