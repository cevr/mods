// One session's kernel: whether a worker holds its bindings now. A call resets
// it, starts a worker from the stored bindings, records the cell it ran, or
// loses the worker under it; the host stops an idle or deleted session's
// worker. Each command is decided on its own inputs, which the handler
// gathered from the worker; only a stop reads the state, to record nothing
// when no worker runs. No command is refused: a cell that throws and a worker
// that dies are facts the call's answer reads (answer.ts).
//
// The state lives in memory, as the worker does. What a restart keeps is not
// this history but the worker's bindings, stored as its snapshot (service.ts,
// `Snapshots`).
import { Effect, Option, Predicate, Schema, Struct } from "effect"
import type { Decider } from "@dotfiles/decider/decider"
import { CutReason, Omission } from "./frame.ts"

/** One OpenCode session's kernel: the session's id. */
export const KernelSessionId = Schema.String.pipe(Schema.brand("KernelSessionId"))
export type KernelSessionId = typeof KernelSessionId.Type

/** Where a cell stands (cell-line.ts `Standing`). */
const Standing = Schema.Struct({ line: Schema.Number, lines: Schema.Number, call: Schema.optional(Schema.String) })

// ── ResetKernel: a call asked for `reset`; the worker and its stored bindings go ──

/** The cells a reset stopped as they ran on, each where it stood. */
const StoppedCells = Schema.Array(Schema.Struct({ handle: Schema.String, ...Standing.fields }))

export const ResetKernel = Schema.TaggedStruct("ResetKernel", { session: KernelSessionId, stopped: Schema.optional(StoppedCells) })
export interface ResetKernel extends Schema.Schema.Type<typeof ResetKernel> {}

/** Always recorded: the call's answer opens with it. */
export const KernelReset = Schema.TaggedStruct("KernelReset", { session: KernelSessionId, stopped: Schema.optional(StoppedCells) })
export interface KernelReset extends Schema.Schema.Type<typeof KernelReset> {}

export declare namespace ResetKernel {
  export type Rejections = never
}

// ── StartKernel: a call found no live worker; a new one took back the stored bindings ──

/**
 * `stored` bindings were in the store; the worker defined `restored` from
 * them, and `lost` names the stored ones it could not.
 */
export const StartKernel = Schema.TaggedStruct("StartKernel", {
  session: KernelSessionId,
  stored: Schema.Number,
  restored: Schema.Array(Schema.String),
  lost: Schema.Array(Schema.String),
})
export interface StartKernel extends Schema.Schema.Type<typeof StartKernel> {}

/**
 * `restored` is set when the store had bindings; `lost` names those that did
 * not come back: the last worker held them and this one does not. Only a loss
 * is news to the call's answer (answer.ts).
 */
export const KernelStarted = Schema.TaggedStruct("KernelStarted", {
  session: KernelSessionId,
  restored: Schema.optional(Schema.Array(Schema.String)),
  lost: Schema.optional(Schema.Array(Schema.String)),
})
export interface KernelStarted extends Schema.Schema.Type<typeof KernelStarted> {}

export declare namespace StartKernel {
  export type Rejections = never
}

/** A cell that runs on past its turn. */
const RunsOn = Schema.Struct({ handle: Schema.String, unkept: Schema.optional(Schema.Boolean), line: Schema.Number, lines: Schema.Number, call: Schema.optional(Schema.String) })

// ── A cut: the host ended the cell at a bound, or where a call answered with work still running ──

/** A call the cut names. */
const Named = Schema.Struct({ name: Schema.String })
const NamedHandle = Schema.Struct({ name: Schema.String, handle: Schema.String })

/**
 * How the cell was cut (spec "How a cell ends"), as its answer tells it: why, the calls kept running as handles,
 * those stopped (they may have run), those that had finished, those that answered with work still running, how
 * many calls it made, each `tools.map` in flight, and the timers it awaited. Its worker was retired; its bindings
 * were stored.
 */
export const CutNote = Schema.Struct({
  reason: CutReason,
  detached: Schema.Array(NamedHandle),
  interrupted: Schema.Array(Named),
  finished: Schema.Array(Named),
  started: Schema.Array(NamedHandle),
  calls: Schema.Number,
  maps: Schema.Array(Schema.Struct({ items: Schema.Number, finished: Schema.Number, running: Schema.Array(Schema.String), notStarted: Schema.Number })),
  sleeps: Schema.Number,
  /** As many cells ran on as may, so this one could not: where it stood. */
  full: Schema.optional(Standing),
  /** Its kernel lives on: other cells run in it. */
  spared: Schema.optional(Schema.Boolean),
  /** A status cut's calls kept running, each with how long it has run and its newest line of output (status.ts). */
  running: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, handle: Schema.String, ranMs: Schema.Number, last: Schema.optional(Schema.String) }))),
})
export interface CutNote extends Schema.Schema.Type<typeof CutNote> {}

// ── RecordCell: a cell ran to its end in the worker ──

/**
 * What the cell left: whether it threw, what it wrote outside `console`, its
 * display, the bindings it added or rebound and the files it attached. `omitted` is set when the
 * worker lived on and its snapshot was stored: every binding the snapshot
 * left out.
 */
/** The bytes a session's bindings hold, and the largest of them by name, largest first. */
export const Held = Schema.Struct({ bytes: Schema.Number, largest: Schema.Array(Schema.String) })
export interface Held extends Schema.Schema.Type<typeof Held> {}

export const RecordCell = Schema.TaggedStruct("RecordCell", {
  session: KernelSessionId,
  ok: Schema.Boolean,
  output: Schema.String,
  display: Schema.String,
  bindings: Schema.Array(Schema.String),
  /** Bindings no answer named yet, which a cell that runs on, or that ended beside this one, made. */
  others: Schema.optional(Schema.Array(Schema.String)),
  attached: Schema.optional(Schema.Array(Schema.String)),
  omitted: Schema.optional(Schema.Array(Omission)),
  cut: Schema.optional(CutNote),
  /** The calls it left running past their holds, each a handle whose end wakes the session. */
  kept: Schema.optional(Schema.Array(NamedHandle)),
  /** Its turn ended and it runs on: its handle, and where it stood. */
  runsOn: Schema.optional(RunsOn),
  /** Its bindings were not stored this time: storing them took past this bound, in ms (the cell's wait). */
  unsaved: Schema.optional(Schema.Number),
  /** What the session's bindings hold now, as its worker's own file stores them: the bytes, and the largest by name. */
  held: Schema.optional(Held),
})
export interface RecordCell extends Schema.Schema.Type<typeof RecordCell> {}

/**
 * `unkept`: the bindings this cell made that a restart loses, and those of `others`. `stored`: the
 * worker lived on and its bindings were stored. `attached`: the files the cell
 * attached, set when it attached any.
 */
export const CellRan = Schema.TaggedStruct("CellRan", {
  session: KernelSessionId,
  ok: Schema.Boolean,
  output: Schema.String,
  display: Schema.String,
  unkept: Schema.Array(Omission),
  stored: Schema.Boolean,
  attached: Schema.optional(Schema.Array(Schema.String)),
  cut: Schema.optional(CutNote),
  /** The calls it left running past their holds, each a handle whose end wakes the session. */
  kept: Schema.optional(Schema.Array(NamedHandle)),
  /** Its turn ended and it runs on: its handle, and where it stood. */
  runsOn: Schema.optional(RunsOn),
  /** Its bindings were not stored this time: storing them took past this bound, in ms. */
  unsaved: Schema.optional(Schema.Number),
  /** What the session's bindings hold now: the bytes, and the largest by name. */
  held: Schema.optional(Held),
})
export interface CellRan extends Schema.Schema.Type<typeof CellRan> {}

export declare namespace RecordCell {
  export type Rejections = never
}

// ── LoseKernel: the worker died under a call ──

/**
 * It crashed, used its compute, could not start, was aborted or sent what the
 * protocol does not allow. Its state since the last stored snapshot is gone;
 * the next call starts a new one.
 */
export const LoseKernel = Schema.TaggedStruct("LoseKernel", { session: KernelSessionId, message: Schema.String })
export interface LoseKernel extends Schema.Schema.Type<typeof LoseKernel> {}

export const KernelLost = Schema.TaggedStruct("KernelLost", { session: KernelSessionId, message: Schema.String })
export interface KernelLost extends Schema.Schema.Type<typeof KernelLost> {}

export declare namespace LoseKernel {
  export type Rejections = never
}

// ── StopKernel: the host ends a session's worker ──

/** It sat idle too long, or its session was deleted. Its stored bindings stay unless the session was deleted. */
export const StopReason = Schema.Literals(["idle", "deleted"])
export type StopReason = typeof StopReason.Type

export const StopKernel = Schema.TaggedStruct("StopKernel", { session: KernelSessionId, reason: StopReason })
export interface StopKernel extends Schema.Schema.Type<typeof StopKernel> {}

export const KernelStopped = Schema.TaggedStruct("KernelStopped", { session: KernelSessionId, reason: StopReason })
export interface KernelStopped extends Schema.Schema.Type<typeof KernelStopped> {}

export declare namespace StopKernel {
  export type Rejections = never
}

// ── The decider ──

export const NoKernel = Schema.TaggedStruct("NoKernel", {})
export const LiveKernel = Schema.TaggedStruct("LiveKernel", {})
export const KernelSessionState = Schema.Union([NoKernel, LiveKernel])
export type KernelSessionState = typeof KernelSessionState.Type

export type Command = ResetKernel | StartKernel | RecordCell | LoseKernel | StopKernel
export type Event = KernelReset | KernelStarted | CellRan | KernelLost | KernelStopped

export const KernelSession: Decider<KernelSessionState, Command, Event> = {
  initial: NoKernel.make({}),
  decide: (state, command) => {
    switch (command._tag) {
      case "ResetKernel":
        return Effect.succeed([KernelReset.make({ session: command.session, ...Struct.pick(command, ["stopped"]) })])
      case "StartKernel":
        return Effect.succeed([
          KernelStarted.make({
            session: command.session,
            ...(command.stored > 0 ? { restored: command.restored } : {}),
            lost: command.lost,
          }),
        ])
      case "RecordCell":
        // A binding left out is named once, by the cell that bound it; later cells do not repeat it.
        return Effect.succeed([
          CellRan.make({
            session: command.session,
            ok: command.ok,
            output: command.output,
            display: command.display,
            unkept: (command.omitted ?? []).filter((item) => command.bindings.includes(item.name) || command.others?.includes(item.name) === true),
            stored: command.omitted !== undefined,
            ...(command.attached !== undefined && command.attached.length > 0 ? { attached: command.attached } : {}),
            ...Option.match(Option.fromUndefinedOr(command.cut), { onNone: () => ({}), onSome: (cut) => ({ cut }) }),
            ...Option.match(Option.fromUndefinedOr(command.kept), { onNone: () => ({}), onSome: (kept) => ({ kept }) }),
            ...Option.match(Option.fromUndefinedOr(command.runsOn), { onNone: () => ({}), onSome: (runsOn) => ({ runsOn }) }),
            ...Option.match(Option.fromUndefinedOr(command.unsaved), { onNone: () => ({}), onSome: (unsaved) => ({ unsaved }) }),
            ...Option.match(Option.fromUndefinedOr(command.held), { onNone: () => ({}), onSome: (held) => ({ held }) }),
          }),
        ])
      case "LoseKernel":
        return Effect.succeed([KernelLost.make({ session: command.session, message: command.message })])
      case "StopKernel":
        // Nothing when the session has no live worker.
        return Effect.succeed(state._tag === "NoKernel" ? [] : [KernelStopped.make({ session: command.session, reason: command.reason })])
    }
  },
  evolve: (_state, event) => {
    switch (event._tag) {
      case "KernelStarted":
        return LiveKernel.make({})
      case "CellRan":
        // A cut retires the worker, unless other cells run in it: its bindings are stored, and the next call starts a new one.
        return event.stored && (Predicate.isUndefined(event.cut) || event.cut.spared === true) ? LiveKernel.make({}) : NoKernel.make({})
      case "KernelReset":
      case "KernelLost":
      case "KernelStopped":
        return NoKernel.make({})
    }
  },
}
