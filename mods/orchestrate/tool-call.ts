// One tool call, keyed by session and call id: its id, its four commands
// (StartSubagent, OpenLatch, UseTool, FinishSubagent) with their events and
// rejections, and the ToolCall decider. Its history is the call log
// (call-line.ts): the subagent it started or latched, and how that ended.
//
// A new subagent the Sabbath or the pace holds latches (SubagentLatched): the
// call answers at once, the wakes keep the latch (mods/wake latch.ts), and at
// its time OpenLatch decides it again, to latch once more or to start.
//
// A new start the pace holds latches on its own model: no role falls back to
// another (role.ts `roleModels`), and a new implementor that names no model and would run on a
// Codex one with no Opus offered is refused (CodexNeverImplements). One that names a Codex model runs on it.
//
// `decide` never reads the state. A kernel cell's tool calls share the cell's
// call id, so one call can start several subagents, and a finish can arrive
// for a start the log never saw (the plugin loaded mid-call). Every command is
// decided on its own inputs; the state is what the history says happened.
import { Effect, Option, Schema } from "effect"
import type { Decider } from "@dotfiles/decider/decider"
import { LaunchStatus } from "@dotfiles/opencode-kernel/launch-status"
import { codeOf, PaceHold, Whose } from "./pace.ts"
import { capEffort, IMPLEMENTOR, Reason, roleModels, route, unspecific, verificationModel } from "./role.ts"
import { explain, Place, resumesAt, SabbathRest } from "./sabbath.ts"
import { roleOf, stepField, StepRefused, stepOf, UnitStep } from "./step.ts"

// ── The id ──

/** One tool call: the session that made it and the host's call id. A kernel cell's calls share its id. */
export const ToolCallId = Schema.Struct({
  sessionID: Schema.String,
  callID: Schema.String,
})
export interface ToolCallId extends Schema.Schema.Type<typeof ToolCallId> {}

/** The call's stream key, `sessionID/callID`. */
export const streamOf = (id: ToolCallId) => `${id.sessionID}/${id.callID}`

// ── StartSubagent ──
// Starting a subagent: a new one latches over the Sabbath or when the pace
// has no room on its model; a follow-up is refused over the Sabbath or while its child is
// still latched, latches on its child while the pace holds its model, and otherwise it runs as the agent the guard routes it to. A
// worker at max runs at its model's default unless its work is mechanical.

/**
 * A subagent call, with what the guard gathered for it: the follow-up's child,
 * its agent and its latch, the model it runs on, and the pace's hold, if any.
 */
export const StartSubagent = Schema.TaggedStruct("StartSubagent", {
  call: ToolCallId,
  /** The agent making the call. */
  from: Schema.String,
  /** The input's `agent`, as the model passed it. */
  asked: Schema.Unknown,
  /** The session a follow-up continues. */
  child: Schema.optionalKey(Schema.String),
  /** The follow-up's child's agent, gathered when the call names none. */
  childAgent: Schema.optionalKey(Schema.String),
  /** The model it runs on: the input's, else the role's at its effort, when that model offers it. */
  model: Schema.optionalKey(Schema.String),
  /**
   * The model a new role start named that is the role's own, with no variant: dropped, so the start runs
   * as if it named none, at the role's effort, with the latch. Its reason is `model-dropped`.
   */
  dropped: Schema.optionalKey(Schema.String),
  /** The model, with its variant, a new worker that names none runs on (the agent's own, else its parent's): gathered for the worker's ceiling. */
  inherited: Schema.optionalKey(Schema.String),
  /** That model, or `model`, at the worker's own effort: what a worker the ceiling lowers runs on. Bare when absent. */
  capped: Schema.optionalKey(Schema.String),
  background: Schema.Boolean,
  description: Schema.optionalKey(Schema.String),
  /** The input's `step`, as the model passed it (step.ts `stepOf` reads it). */
  step: Schema.optionalKey(Schema.Unknown),
  /** The run the ledger holds the step's unit open in, when the run the step names does not hold it. */
  openIn: Schema.optionalKey(Schema.String),
  /** The input's `mechanical`: the work needs no thought, so a worker keeps `max` for it. */
  mechanical: Schema.optionalKey(Schema.Boolean),
  /** The full-agent escape: an untyped or general call runs as asked. */
  fullAgent: Schema.Boolean,
  place: Place,
  /**
   * The pace's answer when it holds the agent on its model: a new one latches on a new child; a follow-up latches
   * on its own child, its prompt kept with the latch, and its round starts by itself at the opening.
   */
  hold: Schema.optionalKey(PaceHold),
  /** When the follow-up's child, still latched, opens (epoch ms). */
  childLatched: Schema.optionalKey(Schema.Number),
  /** The Codex model (role.ts `isCodexModel`) a new start would run on, with no Opus offered: a new implementor that named no model is refused on it. */
  codex: Schema.optionalKey(Schema.String),
})
export interface StartSubagent extends Schema.Schema.Type<typeof StartSubagent> {}

/** The subagent runs: the agent the guard routed it to and why, on its model. */
export const SubagentStarted = Schema.TaggedStruct("SubagentStarted", {
  call: ToolCallId,
  from: Schema.String,
  asked: Schema.optionalKey(Schema.String),
  agent: Schema.String,
  reason: Reason,
  model: Schema.optionalKey(Schema.String),
  child: Schema.optionalKey(Schema.String),
  background: Schema.optionalKey(Schema.Literal(true)),
  description: Schema.optionalKey(Schema.String),
  /** The unit, run and round it works on, and as which role; none for an agent that runs no step. */
  step: Schema.optionalKey(UnitStep),
  /** A worker asked for this variant (`max`) and runs at the worker's effort: the worker's ceiling (role.ts `capEffort`). */
  lowered: Schema.optionalKey(Schema.String),
  /** The model the call named and does not run on: the role's own model. */
  dropped: Schema.optionalKey(Schema.String),
  /** The start asked fast, and what came of it (`fastLine`): `fast, as asked`, or why it runs standard. */
  fast: Schema.optionalKey(Schema.String),
  /** The start asked force, and what came of it (call-line.ts `FORCED`, `FORCE_IGNORED`). */
  force: Schema.optionalKey(Schema.String),
})
export interface SubagentStarted extends Schema.Schema.Type<typeof SubagentStarted> {}

/** What holds a latched start: an account's pace, or the Sabbath. */
export const Hold = Schema.Literals(["pace", "sabbath"])
export type Hold = typeof Hold.Type

/**
 * A new subagent is held, and latches: the agent it was routed to, on its
 * model, what holds it and why, when it opens and when it is decided again.
 * Its child is the latch's, once the wakes keep it.
 */
export const SubagentLatched = Schema.TaggedStruct("SubagentLatched", {
  call: ToolCallId,
  from: Schema.String,
  asked: Schema.optionalKey(Schema.String),
  agent: Schema.String,
  reason: Reason,
  model: Schema.optionalKey(Schema.String),
  child: Schema.optionalKey(Schema.String),
  background: Schema.optionalKey(Schema.Literal(true)),
  description: Schema.optionalKey(Schema.String),
  /** The step it starts at the opening. */
  step: Schema.optionalKey(UnitStep),
  /** A worker asked for this variant (`max`) and latched at the worker's effort. */
  lowered: Schema.optionalKey(Schema.String),
  /** The model the call named and does not run on. */
  dropped: Schema.optionalKey(Schema.String),
  /** The start asked fast, and what came of it (`fastLine`). */
  fast: Schema.optionalKey(Schema.String),
  /** The start asked force, and what came of it (call-line.ts `FORCED`, `FORCE_IGNORED`). */
  force: Schema.optionalKey(Schema.String),
  hold: Hold,
  /** The pace's owner, for a pace hold. */
  whose: Schema.optionalKey(Whose),
  /** Why it is held, in the hold's own words. */
  why: Schema.String,
  /** The pool's code of a pace hold (its `HoldReason`), when it gave one. */
  reasonCode: Schema.optionalKey(Schema.String),
  /** Epoch ms: when the hold says it opens. */
  opensAt: Schema.Number,
  /** Epoch ms: when it is decided again, at or before `opensAt`. */
  recheckAt: Schema.Number,
})
export interface SubagentLatched extends Schema.Schema.Type<typeof SubagentLatched> {}

/** A follow-up to a child that is still latched: it starts by itself at `opensAt`. */
export class StillLatched extends Schema.TaggedError<StillLatched>()("StillLatched", {
  child: Schema.String,
  opensAt: Schema.Number,
}) {}

/** A new implementor that named no model would run on a Codex model, and no Opus is offered for it. */
export class CodexNeverImplements extends Schema.TaggedError<CodexNeverImplements>()("CodexNeverImplements", {
  agent: Schema.String,
  model: Schema.String,
}) {}

/**
 * The pace holds the start on a hold no wait opens (pace.ts `NeverOpens`: the provider refuses the model from this
 * host's region): refused at once in the pool's words, never latched.
 */
export class NeverStarts extends Schema.TaggedError<NeverStarts>()("NeverStarts", {
  reason: Schema.String,
  model: Schema.optionalKey(Schema.String),
}) {}

export class VerificationRequiresOpus extends Schema.TaggedError<VerificationRequiresOpus>()("VerificationRequiresOpus", {
  requested: Schema.optionalKey(Schema.String),
}) {}

/** A step in a run that does not hold its unit, which is open in another: started, it would move nothing. */
export class StepMisplaced extends Schema.TaggedError<StepMisplaced>()("StepMisplaced", {
  unit: Schema.String,
  run: Schema.String,
  openIn: Schema.String,
}) {}

export declare namespace StartSubagent {
  export type Rejections = StepRefused | StepMisplaced | SabbathRest | StillLatched | CodexNeverImplements | VerificationRequiresOpus | NeverStarts
}

/** A held agent asks again no sooner than this after now. */
const MIN_WAIT_MS = 1_000
/** When the pace names no time, ask again this long after now. */
const DEFAULT_WAIT_MS = 60_000
/** A pace may open before the time it names (an agent ends, spend shows): a latch on it is decided again at least this often. */
export const PACE_POLL_MS = 120_000

/** When a pace hold opens: the time it names, no sooner than a second from now; a minute from now when it names none. */
const opensOf = (hold: PaceHold, now: number) =>
  hold.retryAt !== undefined && Number.isFinite(hold.retryAt) ? Math.max(now + MIN_WAIT_MS, hold.retryAt) : now + DEFAULT_WAIT_MS

type Routed = Omit<SubagentStarted, "_tag">

/** The latch a pace hold makes of a routed start: until it opens, asked again every PACE_POLL_MS. */
const pacedOf = (fields: Routed, hold: PaceHold, now: number) => {
  const opensAt = opensOf(hold, now)
  return SubagentLatched.make({ ...fields, hold: "pace", whose: hold.whose, why: hold.reason, ...codeOf(hold), opensAt, recheckAt: Math.min(opensAt, now + PACE_POLL_MS) })
}

/**
 * Where a routed start goes. The Sabbath latches it on its model until work
 * resumes. No hold starts it on its model; a hold latches it on its model.
 */
const admit = (
  fields: Routed,
  now: number,
  rests: { readonly resumes: number; readonly place: Place } | undefined,
  hold: PaceHold | undefined,
): SubagentStarted | SubagentLatched => {
  if (rests !== undefined)
    return SubagentLatched.make({ ...fields, hold: "sabbath", why: explain(rests.resumes, rests.place), opensAt: rests.resumes, recheckAt: rests.resumes })
  if (hold === undefined) return SubagentStarted.make(fields)
  return pacedOf(fields, hold, now)
}

/**
 * Whether a call continues its child naming no particular agent (none, a
 * general one, or the worker; role.ts `unspecific`); such a call keeps the
 * child's agent, so a resume asked of `general` never moves a verifier to the worker.
 */
export const continues = (command: Pick<StartSubagent, "asked" | "child">) =>
  command.child !== undefined && (typeof command.asked !== "string" || unspecific(command.asked))

/**
 * The agent a call runs as and why: a follow-up naming no particular agent
 * keeps its child's; otherwise the guard's route (role.ts), which reads the
 * step's role only for a new subagent: a follow-up never changes agent by it.
 */
export const routeOf = (
  command: Pick<StartSubagent, "asked" | "child" | "childAgent" | "fullAgent" | "step">,
) => {
  if (command.childAgent && roleModels(command.childAgent).kind === "verification") return { agent: "verifier", reason: "continued" as const }
  if (command.childAgent && continues(command)) return { agent: command.childAgent, reason: "continued" as const }
  return route(command.asked, command.fullAgent, Option.filter(roleOf(Option.fromNullishOr(command.step)), () => !command.child))
}

/** Supplied model evidence must obey the role policy, even if a caller skipped model selection. */
const forbiddenModel = (agent: string, model: string | undefined) =>
  Option.filter(Option.fromUndefinedOr(model), (ref) => roleModels(agent).kind === "verification" && !verificationModel(ref))

const decideStart = (
  command: StartSubagent,
  step: Option.Option<UnitStep>,
  now: number,
): Effect.Effect<ReadonlyArray<SubagentStarted | SubagentLatched>, StartSubagent.Rejections> => {
  const resumes = resumesAt(now, command.place)
  // A follow-up continues a child the parent already has: over the Sabbath it is refused, not latched.
  if (resumes !== undefined && command.child !== undefined) return Effect.fail(new SabbathRest({ resumesAt: resumes, place: command.place }))
  if (command.child !== undefined && command.childLatched !== undefined)
    return Effect.fail(new StillLatched({ child: command.child, opensAt: command.childLatched }))
  // A hold no wait opens (the model is unavailable from this host's region): refused at once, never latched.
  const never = Option.filter(Option.fromUndefinedOr(command.hold), (hold) => hold.never === true)
  if (Option.isSome(never))
    return Effect.fail(new NeverStarts({ reason: never.value.reason, ...Option.match(Option.fromUndefinedOr(command.model), { onNone: () => ({}), onSome: (model) => ({ model }) }) }))
  // A follow-up the pace holds on its model latches on its child, as a new start does: its round starts by itself at the opening.
  const { agent, reason: routed } = routeOf(command)
  const forbidden = forbiddenModel(agent, command.model)
  if (Option.isSome(forbidden)) return Effect.fail(new VerificationRequiresOpus({ requested: forbidden.value }))
  const reason: Reason = command.dropped !== undefined && command.child === undefined ? "model-dropped" : routed
  // The worker's ceiling: a worker at max, asked or inherited, runs at the worker's effort unless its work is mechanical.
  const capped = capEffort(agent, command.mechanical === true, command.model ?? command.inherited, command.capped)
  const model = capped.lowered === undefined ? command.model : capped.model
  const fields = {
    call: command.call,
    from: command.from,
    ...(typeof command.asked === "string" ? { asked: command.asked } : {}),
    agent,
    reason,
    ...(model === undefined ? {} : { model }),
    ...(command.child === undefined ? {} : { child: command.child }),
    ...(command.background ? { background: true as const } : {}),
    ...(command.description === undefined ? {} : { description: command.description }),
    ...stepField(step),
    ...(capped.lowered === undefined ? {} : { lowered: capped.lowered }),
    ...(command.dropped === undefined ? {} : { dropped: command.dropped }),
  }
  const rests = resumes === undefined ? undefined : { resumes, place: command.place }
  return Effect.succeed([admit(fields, now, rests, command.hold)])
}

/**
 * A start whose step does not read, or names a run that does not hold its unit, is refused first, before anything
 * latches. A new implementor that named no model and would run on a Codex model is refused. Any other start is decided.
 */
const decideStartOnModel = (command: StartSubagent, now: number): Effect.Effect<ReadonlyArray<SubagentStarted | SubagentLatched>, StartSubagent.Rejections> => {
  const { agent } = routeOf(command)
  const step = stepOf(agent, Option.fromNullishOr(command.step))
  if (step instanceof StepRefused) return Effect.fail(step)
  const openIn = Option.fromUndefinedOr(command.openIn)
  if (Option.isSome(step) && Option.isSome(openIn)) return Effect.fail(new StepMisplaced({ unit: step.value.unit, run: step.value.run, openIn: openIn.value }))
  return Option.match(
    Option.filter(Option.fromNullishOr(command.codex), () => agent === IMPLEMENTOR),
    {
      onNone: () => decideStart(command, step, now),
      onSome: (model) => Effect.fail(new CodexNeverImplements({ agent: IMPLEMENTOR, model })),
    },
  )
}

// ── OpenLatch ──
// A latch's time came: the start is decided again on its own terms, on its
// model. Still held, it latches again with the new reason
// and time; admitted, it starts in the background on its child, on the model
// that admitted it. A child that already ran records nothing.

/** A latched start at its time, with the pace's hold now on its model, if any. */
export const OpenLatch = Schema.TaggedStruct("OpenLatch", {
  call: ToolCallId,
  from: Schema.String,
  agent: Schema.String,
  reason: Reason,
  /** The model it latched on. */
  model: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  /** The step its start named, kept with the latch. */
  step: Schema.optionalKey(UnitStep),
  child: Schema.String,
  place: Place,
  hold: Schema.optionalKey(PaceHold),
  /** The child has run already: an earlier open started it. */
  started: Schema.Boolean,
})
export interface OpenLatch extends Schema.Schema.Type<typeof OpenLatch> {}

export declare namespace OpenLatch {
  export type Rejections = VerificationRequiresOpus
}

const decideOpen = (command: OpenLatch, now: number): Effect.Effect<ReadonlyArray<SubagentStarted | SubagentLatched>, OpenLatch.Rejections> => {
  if (command.started) return Effect.succeed([])
  const forbidden = forbiddenModel(command.agent, command.model)
  if (Option.isSome(forbidden)) return Effect.fail(new VerificationRequiresOpus({ requested: forbidden.value }))
  const resumes = resumesAt(now, command.place)
  const fields = {
    call: command.call,
    from: command.from,
    agent: command.agent,
    reason: command.reason,
    ...(command.model === undefined ? {} : { model: command.model }),
    child: command.child,
    background: true as const,
    ...(command.description === undefined ? {} : { description: command.description }),
    ...stepField(Option.fromUndefinedOr(command.step)),
  }
  const rests = resumes === undefined ? undefined : { resumes, place: command.place }
  return Effect.succeed([admit(fields, now, rests, command.hold)])
}

// ── UseTool ──
// Any other tool call: over the Sabbath a running subagent's next call is
// refused so it ends its turn. The main session answers as always.

/** A tool call other than `subagent`, and whether its session is a subagent's (it has a parent). */
export const UseTool = Schema.TaggedStruct("UseTool", {
  call: ToolCallId,
  tool: Schema.String,
  inSubagent: Schema.Boolean,
  place: Place,
})
export interface UseTool extends Schema.Schema.Type<typeof UseTool> {}

export declare namespace UseTool {
  export type Rejections = SabbathRest
}

/** Records nothing: the call runs, or the rest refuses it. */
const decideUse = (command: UseTool, now: number): Effect.Effect<ReadonlyArray<never>, UseTool.Rejections> => {
  const resumes = command.inSubagent ? resumesAt(now, command.place) : undefined
  return resumes === undefined ? Effect.succeed([]) : Effect.fail(new SabbathRest({ resumesAt: resumes, place: command.place }))
}

// ── FinishSubagent ──
// A subagent call returned: its child session, and whether it finished, is
// running in the background, latched, unconfirmed, or failed.

export const Status = Schema.Union([LaunchStatus, Schema.Literal("error")])
export type Status = typeof Status.Type

export const FinishSubagent = Schema.TaggedStruct("FinishSubagent", {
  call: ToolCallId,
  child: Schema.optionalKey(Schema.String),
  status: Status,
})
export interface FinishSubagent extends Schema.Schema.Type<typeof FinishSubagent> {}

export const SubagentFinished = Schema.TaggedStruct("SubagentFinished", {
  call: ToolCallId,
  child: Schema.optionalKey(Schema.String),
  status: Status,
})
export interface SubagentFinished extends Schema.Schema.Type<typeof SubagentFinished> {}

export declare namespace FinishSubagent {
  export type Rejections = never
}

const decideFinish = (command: FinishSubagent): Effect.Effect<ReadonlyArray<SubagentFinished>> =>
  Effect.succeed([
    SubagentFinished.make({
      call: command.call,
      ...(command.child === undefined ? {} : { child: command.child }),
      status: command.status,
    }),
  ])

// ── The ToolCall decider ──

export const Idle = Schema.TaggedStruct("Idle", {})
export const Started = Schema.TaggedStruct("Started", { agent: Schema.String })
export const Latched = Schema.TaggedStruct("Latched", { agent: Schema.String, opensAt: Schema.Number })
export const Finished = Schema.TaggedStruct("Finished", { status: Status })
export const Stage = Schema.Union([Idle, Started, Latched, Finished])
export type Stage = typeof Stage.Type

export type Command = StartSubagent | OpenLatch | UseTool | FinishSubagent
export type Event = SubagentStarted | SubagentLatched | SubagentFinished
export type Rejection = StartSubagent.Rejections

export const ToolCall: Decider<Stage, Command, Event, Rejection> = {
  initial: Idle.make({}),
  decide: (_state, command, now) => {
    switch (command._tag) {
      case "StartSubagent":
        return decideStartOnModel(command, now)
      case "OpenLatch":
        return decideOpen(command, now)
      case "UseTool":
        return decideUse(command, now)
      case "FinishSubagent":
        return decideFinish(command)
    }
  },
  evolve: (_state, event) => {
    switch (event._tag) {
      case "SubagentStarted":
        return Started.make({ agent: event.agent })
      case "SubagentLatched":
        return Latched.make({ agent: event.agent, opensAt: event.opensAt })
      case "SubagentFinished":
        return Finished.make({ status: event.status })
    }
  },
}
