// The frames the kernel host and its worker process send each other: the
// worker protocol, an outside contract between two programs. The host decodes
// every frame the worker sends with `Response`; the worker reads the host's
// frames as these types. The worker imports this file for its types only
// (`import type`), so it loads no Effect. wire.ts puts frames on the pipes.
import { Schema } from "effect"

export type Json = Schema.Json

/**
 * One tool the cell can call, as the worker lists it: `description` is its
 * full words in a cell (tools.ts, `docsOf`), and `input` its input as JSON
 * Schema when the host has one; `tools.docs(id)` gives both.
 */
export const Listing = Schema.Struct({ id: Schema.String, description: Schema.String, input: Schema.optionalKey(Schema.Json) })
export interface Listing extends Schema.Schema.Type<typeof Listing> {}

/** A tool the cell's agent is not offered, with the reason the tool states; a cell naming it is told that reason. */
export const Withheld = Schema.Struct({ id: Schema.String, reason: Schema.String })
export interface Withheld extends Schema.Schema.Type<typeof Withheld> {}

/**
 * Why a binding was left out of a snapshot: it holds a function, something
 * live (a promise, a weak reference, an iterator, a module), an object of a
 * class, something else a clone cannot carry, or too much.
 */
export const OmissionReason = Schema.Union([
  Schema.Literals(["function", "live", "unsupported", "too-deep", "too-large"]),
  Schema.TemplateLiteral(["instance of ", Schema.String]),
  // A function that reads a binding a restore cannot bring back alive: it would come back and fail on use.
  Schema.TemplateLiteral(["uses ", Schema.String]),
])
export type OmissionReason = typeof OmissionReason.Type

/** One stored binding: its name and its value as the codec encodes it. */
export const SnapshotBinding = Schema.Struct({ name: Schema.String, value: Schema.Json })
export interface SnapshotBinding extends Schema.Schema.Type<typeof SnapshotBinding> {}

export const Omission = Schema.Struct({ name: Schema.String, reason: OmissionReason })
export interface Omission extends Schema.Schema.Type<typeof Omission> {}

/**
 * What a worker that keeps its session's bindings in its own file (worker/kept.ts) stored of one snapshot: the bytes
 * it holds there in all, the bytes this snapshot wrote (only the bindings that changed), how many bindings it holds,
 * and the largest by name, largest first.
 */
export const KeptReport = Schema.Struct({
  held: Schema.Number,
  written: Schema.Number,
  count: Schema.Number,
  largest: Schema.Array(Schema.Struct({ name: Schema.String, bytes: Schema.Number })),
})
export interface KeptReport extends Schema.Schema.Type<typeof KeptReport> {}

const snapshotFields = {
  /** The bindings, for the host to store; none when the worker stored them in its own file (`kept`). */
  bindings: Schema.Array(SnapshotBinding),
  omitted: Schema.Array(Omission),
  /** The cells the snapshot carries, suspended, by id: a restore resumes them (psychoscript). */
  continuations: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What each of those had written since its answer, by id: its end tells it, also when a next worker runs it to there. */
  said: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** True: it could not be taken now, and these are the last one's bindings; nothing set since is in it. */
  stale: Schema.optionalKey(Schema.Boolean),
  /** The worker stored the bindings in its own file, and what that took. */
  kept: Schema.optionalKey(KeptReport),
}
export const Snapshot = Schema.Struct(snapshotFields)
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

const evaluationFields = {
  ok: Schema.Boolean,
  /** Console output, then the last value or the error. */
  display: Schema.String,
  truncated: Schema.Boolean,
  /** The bindings the cell added or rebound. */
  bindings: Schema.Array(Schema.String),
  /** The files the cell passed to `attach`, absolute, each once, in order (attachment.ts). */
  attached: Schema.Array(Schema.String),
}
/** What one evaluation left: its display, the bindings it added or rebound, and the files it attached. */
export const Evaluation = Schema.Struct(evaluationFields)
export interface Evaluation extends Schema.Schema.Type<typeof Evaluation> {}

/**
 * Why the host cut a cell short (spec "How a cell ends"): its calls waited out the waiting budget, it was asleep
 * when the compute budget ran out, a call it awaited answered with work still running, or a permission ask stood
 * open past its limit.
 */
// "compute": a worker that yields while it computes (psychoscript) heard its cut when its compute ran out.
// "timer": its code sat idle on its timers, no call in flight, past the waiting budget: a wait, never compute.
export const CutReason = Schema.Literals(["waiting", "idle", "started", "asking", "status", "compute", "timer"])
export type CutReason = typeof CutReason.Type

/**
 * How a cell's continuation ended: its program ran to its end, threw, or was stopped at its compute bound; or it was
 * lost, with its worker (not carried by the last snapshot) or with a call of it that a restart could not hand back.
 */
export const ContinuationOutcome = Schema.Literals(["succeeded", "failed", "cut", "lost"])
export type ContinuationOutcome = typeof ContinuationOutcome.Type

/** Why a call a continuation awaited across a restart fails: the host no longer holds it, and it is never run again. */
export const CALL_LOST = "This call was in flight when the kernel stopped, and was lost with it; its tool may have run"

/** Where one of the cell's calls stood when the host decided the cut. */
export const CallState = Schema.Literals(["finished", "pending", "interrupted", "started"])
export type CallState = typeof CallState.Type

/**
 * One `tools.map` in flight at a cut: every item is in exactly one of `finished`, `pending` (its call a handle),
 * `started` (its call answered with work still running) and `notStarted`; `remaining` holds the values of the
 * pending and not-started items, in order, so `tools.map(kernel.cut.maps[0].remaining, fn)` runs what is left.
 */
export const MapRecord = Schema.Struct({
  items: Schema.Number,
  finished: Schema.Array(Schema.Struct({ index: Schema.Number, value: Schema.Json })),
  pending: Schema.Array(Schema.Number),
  started: Schema.Array(Schema.Struct({ index: Schema.Number, handle: Schema.String })),
  notStarted: Schema.Array(Schema.Number),
  remaining: Schema.Array(Schema.Json),
})
export interface MapRecord extends Schema.Schema.Type<typeof MapRecord> {}

/** Host to worker. */
export const Request = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("evaluate"),
    id: Schema.String,
    /** Echoed in the end-of-output marker, so cell output cannot forge one. */
    token: Schema.String,
    source: Schema.String,
    tools: Schema.Array(Listing),
    withheld: Schema.Array(Withheld),
    /** The last cut's record, as the cell reads it at `kernel.cut`. */
    cut: Schema.optionalKey(Schema.Json),
  }),
  /** The host decided to cut the running cell: where each of its calls stood. The worker answers `cut` and is retired; with `spare` it lives on for the other cells that run in it. */
  Schema.Struct({
    type: Schema.Literal("cut"),
    id: Schema.String,
    reason: CutReason,
    calls: Schema.Array(Schema.Struct({ call: Schema.String, state: CallState, handle: Schema.optionalKey(Schema.String) })),
    spare: Schema.optionalKey(Schema.Boolean),
  }),
  /** `final`: the worker is to be stopped once this is stored, so the cells the snapshot carries run no further in it. */
  Schema.Struct({ type: Schema.Literal("snapshot"), id: Schema.String, final: Schema.optionalKey(Schema.Boolean) }),
  /**
   * `ended`: the continuations whose end the host already told; a resumed snapshot does not run them again. `keep`:
   * the continuations this host parked and serves; with it, any other the snapshot carries ran under an earlier host,
   * so it is not run but told `lost` (`continued`).
   */
  Schema.Struct({
    type: Schema.Literal("restore"),
    id: Schema.String,
    bindings: Schema.Array(SnapshotBinding),
    /**
     * The file the worker keeps the session's bindings in (worker/kept.ts): it opens it, takes it over from any earlier
     * worker, restores what it holds before `bindings`, and stores every snapshot there from then on.
     */
    store: Schema.optionalKey(Schema.String),
    ended: Schema.optionalKey(Schema.Array(Schema.String)),
    keep: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The source of each cell in `keep`, by id: what its next lines set is read from it. */
    sources: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  /**
   * The open cell's wait is over, so its turn ends and it runs on: the worker answers `evaluated` with `continues`, the
   * cell as it stands, and tells its end later (`continued`). Only to a worker that said it can (`ready.outlives`).
   */
  Schema.Struct({ type: Schema.Literal("outlive"), id: Schema.String }),
  /** The cell `id` that runs on used its compute, or was cancelled: the worker stops it, and tells its end as `cut`. */
  Schema.Struct({ type: Schema.Literal("stop"), id: Schema.String }),
  /** The row of cell `id`, which runs on, names line `line` now: the line may run (the `line` it asked with `ahead`). None comes when it may not. */
  Schema.Struct({ type: Schema.Literal("go"), id: Schema.String, line: Schema.Number }),
  /** `running`: the call runs on past its hold as this handle, and `value` is what it answered then. */
  Schema.Struct({ type: Schema.Literal("reply"), call: Schema.String, ok: Schema.Literal(true), value: Schema.Json, running: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("reply"), call: Schema.String, ok: Schema.Literal(false), message: Schema.String }),
])
export type Request = typeof Request.Type

/** The names a cell that runs on set since the last save that stands (worker/cell-sets.ts). */
const Unsaved = Schema.Array(Schema.String)

/** Worker to host. */
export const Response = Schema.Union([
  /** `outlives`: this worker can run an open cell on past its turn (`outlive`). `parks`: its snapshot carries the cells that run on, for a next worker to resume. */
  Schema.Struct({ type: Schema.Literal("ready"), outlives: Schema.optionalKey(Schema.Boolean), parks: Schema.optionalKey(Schema.Boolean) }),
  /** Cell `id`, which runs on, reaches the machine (a file, a fetch) for the first time since the last snapshot: it no longer stands where that has it. */
  Schema.Struct({ type: Schema.Literal("moved"), id: Schema.String }),
  /** Cell `id` stands at its top-level line `line`, of `lines`. With `ahead` it runs on and waits to start that line until the host's `go`. `unsaved`: what it set, or may set in that line, that no save has; absent, nothing. */
  Schema.Struct({ type: Schema.Literal("line"), id: Schema.String, line: Schema.Number, lines: Schema.Number, ahead: Schema.optionalKey(Schema.Boolean), unsaved: Schema.optionalKey(Unsaved) }),
  /** `continues`: the cell runs on past this answer: its turn ended first (`outlive`), or its top level did with work it did not await (psychoscript). `continued` tells its end. */
  Schema.Struct({ type: Schema.Literal("evaluated"), id: Schema.String, ...evaluationFields, continues: Schema.optionalKey(Schema.Boolean) }),
  /** Cell `id`, which ran on, ended: how, and what it wrote after its answer, its last value or failure included. */
  Schema.Struct({ type: Schema.Literal("continued"), id: Schema.String, outcome: ContinuationOutcome, output: Schema.String }),
  /** A restore resumed the continuation of cell `id` (its program was suspended into the snapshot): it runs on. */
  Schema.Struct({ type: Schema.Literal("resumed"), id: Schema.String }),
  /**
   * A resumed continuation awaits the call it made before the restart, by its lasting `key`: the host hands its answer
   * over as the reply to `call` (never running it again), or answers it lost.
   */
  Schema.Struct({ type: Schema.Literal("rejoin"), call: Schema.String, key: Schema.String, cell: Schema.optionalKey(Schema.String) }),
  /**
   * Cell `id` (the open cell, or its continuation) waits on its timers alone (`resting`), or runs again (a timer rang,
   * a call answered): its compute stands still while it rests, and the open cell's wait runs instead.
   */
  Schema.Struct({ type: Schema.Literal("resting"), id: Schema.String, resting: Schema.Boolean }),
  /** `unsaved`: what each cell that runs on has set and this snapshot, once stored, does not have. */
  Schema.Struct({ type: Schema.Literal("snapshot"), id: Schema.String, ...snapshotFields, unsaved: Schema.optionalKey(Schema.Record(Schema.String, Unsaved)) }),
  /** `kept`: the names the worker's own file held, when it held a snapshot (a restore that opened one, `store`). */
  Schema.Struct({ type: Schema.Literal("restored"), id: Schema.String, names: Schema.Array(Schema.String), kept: Schema.optionalKey(Schema.Array(Schema.String)) }),
  /** A call the cell made; `explicit` when the cell asked for its handle (`tools.start`, or a promise it did not await in the tick it made it). */
  /**
   * `cell`: the id of the cell whose program made it, from an engine whose cells run on as continuations (psychoscript);
   * `key`: the call's lasting key there, by which a restored continuation asks for it again (`rejoin`). `unsaved`: what
   * its cell, which runs on, set and no save has, when that is not what it last said.
   */
  Schema.Struct({ type: Schema.Literal("call"), call: Schema.String, name: Schema.String, input: Schema.Json, explicit: Schema.Boolean, cell: Schema.optionalKey(Schema.String), key: Schema.optionalKey(Schema.String), unsaved: Schema.optionalKey(Unsaved) }),
  /** A cut request heard: the worker is not computing, and its answer follows (it may take a snapshot's time). */
  Schema.Struct({ type: Schema.Literal("cutting"), id: Schema.String }),
  /** The cut cell as it stood: what it showed and bound so far, its bindings for the store, its maps in flight and the timers it awaited. */
  Schema.Struct({
    type: Schema.Literal("cut"),
    id: Schema.String,
    ...evaluationFields,
    snapshot: Snapshot,
    maps: Schema.Array(MapRecord),
    sleeps: Schema.Number,
  }),
])
export type Response = typeof Response.Type
