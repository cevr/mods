// The supervisor's durable record: what a home restart keeps. A box entry is written BEFORE its create call and
// leaves only after a check that the box is gone; the queue keeps the ticket order (and held starts their config)
// across a restart. Everything else the supervisor knows is forgotten on a restart and rebuilt from this and list().
import { Context, Data, Effect, Layer, Schema } from "effect"
import { SecretName } from "./instabox.ts"

/**
 * The home checkout a boxed subagent works on: its directory and branch, the branch's head when the box was asked
 * for, and the unit directory whose files go into the box and come home at hand-back. Home paths, kept only here.
 */
export const BoxWorkspace = Schema.Struct({
  directory: Schema.String,
  branch: Schema.String,
  head: Schema.String,
  unit: Schema.optional(Schema.String),
})
export type BoxWorkspace = typeof BoxWorkspace.Type

export const RecordedConfig = Schema.Struct({
  role: Schema.optional(Schema.Literals(["orchestrator", "worker"])),
  snapshot: Schema.optional(Schema.String),
  template: Schema.optional(Schema.String),
  secrets: Schema.Array(SecretName),
  vcpus: Schema.optional(Schema.Number),
  memMib: Schema.optional(Schema.Number),
  /** Path in the box (relative to its home) of an existing clone of the repository; only missing commits are carried in. */
  repo: Schema.optional(Schema.String),
  /** A shell command run once in the box workspace after the carry in and before the first tool call. */
  setup: Schema.optional(Schema.String),
  /** The setup command's time limit in seconds (1..3600; 300 when absent). */
  setupTimeoutSeconds: Schema.optional(Schema.Number),
  /** The box's root disk in GiB (instabox resize --disk), applied before the carry in. */
  diskGb: Schema.optional(Schema.Number),
  workspace: Schema.optional(BoxWorkspace),
})
export type RecordedConfig = typeof RecordedConfig.Type

/** How a subagent ended: its box is removing for this reason. */
export const Outcome = Schema.Literals(["handback", "cancelled", "deleted"])
export type Outcome = typeof Outcome.Type

/** A box entry's subagent: still live, or ended with an outcome. */
export const Ending = Schema.Literals(["live", "handback", "cancelled", "deleted"])
export type Ending = typeof Ending.Type

/** A start waiting for its box: held by the pool (no ticket) or queued (its place in `queue` is its ticket). */
export const Pending = Schema.Struct({ session: Schema.String, config: RecordedConfig })
export type Pending = typeof Pending.Type

/**
 * A box this home asked for: "creating" from before the create call, "ready" once it answered, "removing" once its
 * subagent ended (ending) until a list() shows it gone.
 */
export const BoxEntry = Schema.Struct({
  session: Schema.String,
  name: Schema.String,
  config: RecordedConfig,
  phase: Schema.Literals(["creating", "ready", "removing"]),
  ending: Ending,
  /** The last removal attempt failed: visible until a retry removes the box. */
  failed: Schema.Boolean,
  /** Why the start's last resize, carry in or setup failed (the reason the child's calls read); cleared when ready. */
  reason: Schema.optional(Schema.String),
})
export type BoxEntry = typeof BoxEntry.Type

export const BoxRecord = Schema.Struct({
  held: Schema.Array(Pending),
  queue: Schema.Array(Pending),
  boxes: Schema.Array(BoxEntry),
})
export type BoxRecord = typeof BoxRecord.Type

export const EMPTY_RECORD: BoxRecord = { held: [], queue: [], boxes: [] }

/** The record could not be read or written; a home never guesses an empty record over a file it cannot read. */
export class RecordFailed extends Data.TaggedError("RecordFailed")<{ readonly message: string }> {}

/** Where the record is kept: read at start and after a restart, written whole after every change. */
export class RecordStore extends Context.Service<
  RecordStore,
  {
    readonly read: Effect.Effect<BoxRecord, RecordFailed>
    readonly write: (record: BoxRecord) => Effect.Effect<void, RecordFailed>
  }
>()("dotfiles-opencode/box/RecordStore") {}

/** A record kept in this process only: survives the supervisor's restart() but not the process. */
export const memoryRecord = (initial: BoxRecord = EMPTY_RECORD): RecordStore["Service"] => {
  let kept = initial
  return RecordStore.of({
    read: Effect.sync(() => kept),
    write: (record) =>
      Effect.sync(() => {
        kept = record
      }),
  })
}

export const memoryLayer = (initial: BoxRecord = EMPTY_RECORD) => Layer.succeed(RecordStore, memoryRecord(initial))
