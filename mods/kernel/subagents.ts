// A session's own subagents, as the `subagents` tool reads and stops them:
// each one's state, its last words, and a stop. There is no wait: a subagent
// reports to its parent when it is done.
//
// A session reaches only its own descendants: a child, a child's child, and
// so on. Any other session is refused, so no session stops another's work.
// One exception, the wakes' own rule (mods/wake model.ts `withdraw`): a
// latched start not yet opened is withdrawn, or moved to another model, by
// an ancestor of its child or by the owner's root session, never by a
// sibling or a session below; its parent is told once.
//
// A stop is the host's own session stop, on each of the subagent's own
// subagents, deepest first, then on it, each waited on to settle: it ends the
// session's turn, the background work it owns (its shells) and its queued
// input, and keeps it from waking on a notice until it is given a new task.
// The host owns cancellation and report delivery. An unconfirmed stop is
// not an observed exit, and stopping a local child cannot stop remote work.
//
// The typed observation preserves phases the historical state enum cannot
// express. Its compatibility projection never makes a current live phase
// terminal; a phase as of an earlier server's observation defers to the host's
// session record.
import { Duration, Effect, Option, Predicate, Schema } from "effect"
import { Observation, Phase, type Outcome } from "./child-lifecycle.ts"
export type { Outcome } from "./child-lifecycle.ts"

export const State = Schema.Literals(["running", "done", "stopped", "failed"])
export type State = typeof State.Type

/** A session as the subagents tool reads it. Times are epoch ms. */
export interface Session {
  readonly id: string
  readonly parentID: Option.Option<string>
  readonly agent: string
  readonly description: string
  readonly outcome: Option.Option<Outcome>
  readonly busy: Option.Option<number>
  readonly idle: Option.Option<number>
  readonly observation?: Observation
}

/** The host's sessions: read one, list one's children, stop one, its last words. */
export interface Host {
  readonly parent?: (sessionID: string) => Effect.Effect<Option.Option<Option.Option<string>>>
  readonly get: (sessionID: string) => Effect.Effect<Option.Option<Session>>
  readonly children: (sessionID: string) => Effect.Effect<ReadonlyArray<Session>>
  /** Ends the session's turn, its background work and queued input, and resolves once it settled; whether a turn ran. */
  readonly stop: (sessionID: string) => Effect.Effect<Option.Option<boolean>>
  readonly lastWords: (sessionID: string) => Effect.Effect<string>
  readonly stopUncertain?: (sessionID: string, after: number) => Effect.Effect<void>
  /**
   * The wakes' steering of a latched start (mods/wake `withdraw`, `remodel`): withdraw it before it opens, or move it
   * to `model` and decide it on that model at once, asked by session `by`. The wakes decide who may (an ancestor of
   * the child, or a root session: the owner's) and tell the parent once. Answers none once done, else why not.
   */
  readonly withdraw?: (child: string, by: string) => Effect.Effect<Option.Option<string>>
  readonly remodel?: (child: string, model: string, by: string) => Effect.Effect<Option.Option<string>>
}

/** The note of a latched start withdrawn by a stop. */
const WITHDRAWN = "its latched start was withdrawn: it will never run, and its parent is told unless it withdrew it itself"

/** Said when the host has no wakes to steer a latched start through. */
const NO_WAKES = "the wakes are not reachable here to steer a latched start"

/** One subagent as the tool answers it; `note` says what the call did when it did something worth saying, else "". */
export const View = Schema.Struct({
  sessionID: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  state: State,
  message: Schema.String,
  note: Schema.String,
  observation: Schema.optionalKey(Observation),
  /** When the host's session row says it ended, when that is its state (epoch ms). */
  endedAt: Schema.optionalKey(Schema.Number),
  /** When the host's session row says its running execution started, while one runs (epoch ms). */
  runningSince: Schema.optionalKey(Schema.Number),
})
export interface View extends Schema.Schema.Type<typeof View> {}

/** The session's subagents, newest first, without their messages. */
export const Listed = Schema.Struct({ subagents: Schema.Array(View) })
export interface Listed extends Schema.Schema.Type<typeof Listed> {}

/** The call names no session the caller may reach: none such, or not one of its descendants. */
export class Refused extends Schema.TaggedError<Refused>()("SubagentRefused", { message: Schema.String }) {}

/** How many descendants a stop walks. A reach looks up a parent chain to its root, at any depth. */
const MAX_TREE = 200
/** The longest a stop waits for each stopped session to settle. */
const SETTLE = Duration.seconds(30)
/** The most characters of a subagent's last words a view carries: the newest. */
export const MAX_MESSAGE_CHARS = 20_000

const OUTCOMES: Readonly<Record<Outcome, State>> = { succeeded: "done", failed: "failed", interrupted: "stopped" }

/**
 * The state an observation says: running in any phase but Settled, else its
 * outcome. One as of an earlier server's observation says nothing of now (a
 * restart ends the shells it saw running, and the settlement it saw is not
 * re-witnessed), so `record`, the state the host's own session record gives
 * (`recordState`), decides: a child that settled before a restart reads
 * settled, not running, at the first read after it.
 */
export const observedState = ({ phase, basis }: Observation, record: State): State => {
  if (basis === "as-of-last-observation") return record
  if (phase._tag !== "Settled") return "running"
  return OUTCOMES[phase.outcome]
}

/** Whether the session's newest execution still runs: it started after the last one ended, or none ended yet. */
const busy = (session: Session) => Option.exists(session.busy, (busyAt) => Option.match(session.idle, { onNone: () => true, onSome: (idleAt) => busyAt > idleAt }))

/** The host record's state: running, else what its last execution came to; one that never ran yet is about to. */
const recordState = (session: Session): State => {
  if (busy(session)) return "running"
  return Option.match(session.outcome, { onNone: (): State => "running", onSome: (outcome) => OUTCOMES[outcome] })
}

/** A session's state: its current observation's, else its host record's. */
export const stateOf = (session: Session): State => {
  if (session.observation) return observedState(session.observation, recordState(session))
  return recordState(session)
}

/** A phase that holds a start or a step: it waits, it does not work. */
const held = Predicate.or(Predicate.isTagged("Latched"), Predicate.isTagged("Held"))

/**
 * What a running subagent waits on, in a few words, as its parent's status names it: its current observation's
 * phase (its own shell, a subagent under it, the host's wake, a held start or step), else working.
 */
export const waitsOf = (session: Session): string => {
  const phase = Option.filter(Option.fromUndefinedOr(session.observation), (seen) => seen.basis !== "as-of-last-observation")
  return Option.getOrElse(
    Option.map(phase, ({ phase }) => {
      if (phase._tag === "Continuing") return { Shell: "waits on its shell", Child: "waits on a subagent", Wake: "waits on the host's wake" }[phase.on]
      if (held(phase)) return "held"
      if (phase._tag === "Recovering") return "recovering"
      return "working"
    }),
    () => "working",
  )
}

/** The words of a view of `session` with its last words and a note. */
const viewOf = (session: Session, message: string, note: string): View => {
  const view = {
    sessionID: session.id,
    description: session.description,
    agent: session.agent,
    state: stateOf(session),
    message: message.slice(-MAX_MESSAGE_CHARS),
    note,
    ...Option.match(Option.filter(session.idle, () => recordState(session) !== "running"), { onNone: () => ({}), onSome: (endedAt) => ({ endedAt }) }),
    ...Option.match(Option.filter(session.busy, () => busy(session)), { onNone: () => ({}), onSome: (runningSince) => ({ runningSince }) }),
  }
  if (session.observation) return { ...view, observation: session.observation }
  return view
}

/** The subagents tool's reads and its stop, over the host's sessions. */
export const make = (host: Host) => {
  const link = host.parent ?? ((id: string) => host.get(id).pipe(Effect.map(Option.map(({ parentID }) => parentID))))
  const authority = Effect.fn("Subagents.authority")(function* (caller: string, target: string) {
    const found = yield* link(target)
    if (Option.isNone(found)) return yield* new Refused({ message: `No session ${target}.` })
    const parent = found.value
    // Up to the root, however deep: no depth bounds a tree, only the pool. A cycle (no host makes one) ends the walk.
    const seen = new Set([target])
    let above = parent
    while (Option.isSome(above) && !seen.has(above.value)) {
      if (above.value === caller) return parent
      seen.add(above.value)
      above = Option.flatten(yield* link(above.value))
    }
    return yield* new Refused({ message: `${target} is not a subagent of this session: a session reaches only its own subagents.` })
  })
  /** Do not carry a target observation through ancestor reads. Get it after checking ownership. */
  const own = Effect.fn("Subagents.own")(function* (caller: string, target: string) {
    const parent = yield* authority(caller, target)
    const observed = yield* host.get(target)
    if (Option.isSome(observed) && Option.contains(Option.zipWith(parent, observed.value.parentID, (a, b) => a === b), true)) return observed.value
    return yield* new Refused({ message: `No session ${target}.` })
  })

  /** The session as it stands now, else as it was read. */
  const unobserved = (session: Session): Session => ({
    ...session,
    observation: { version: 1, child: session.id, phase: Phase.cases.Unknown.make({}) },
  })

  /** Every descendant of `root`, breadth first, up to `MAX_TREE`. */
  const below = Effect.fn("Subagents.below")(function* (root: string) {
    const found: Array<string> = []
    const queue = [root]
    // An array's iterator reads its length at each step, so the children pushed are walked too.
    for (const next of queue) {
      if (found.length >= MAX_TREE) break
      const children = yield* host.children(next)
      const ids = children.map((child) => child.id)
      found.push(...ids)
      queue.push(...ids)
    }
    return found.slice(0, MAX_TREE)
  })

  /** The wakes' withdrawal of `child`'s latched start, asked by `caller`: none once withdrawn, else why not. */
  const withdraw = (caller: string, child: string) =>
    Option.match(Option.fromUndefinedOr(host.withdraw), { onNone: () => Effect.succeed(Option.some(NO_WAKES)), onSome: (steer) => steer(child, caller) })

  const stopAfter = (view: Session) => {
    const phase = view.observation?.phase
    if (phase?._tag === "Latched") return Option.none()
    if (phase?._tag === "Settled" && phase.terminal) return Option.some(phase.terminal.seq)
    return Option.some(-1)
  }
  /** Stops the session even if only its background work currently runs; a latched one's start is withdrawn. */
  const halt = Effect.fn("Subagents.halt")(function* (caller: string, target: string) {
    const inScope = yield* Effect.option(Effect.map(own(caller, target), stopAfter))
    if (Option.isNone(inScope)) return "unknown"
    const after = inScope.value
    if (Option.isNone(after)) {
      if (Option.isNone(yield* withdraw(caller, target))) return "withdrawn"
      return "idle"
    }
    const stopped = yield* host.stop(target).pipe(Effect.timeoutOption(SETTLE), Effect.map(Option.flatten))
    if (Option.contains(stopped, true)) return "stopped"
    if (Option.contains(stopped, false)) return "idle"
    if (host.stopUncertain) yield* host.stopUncertain(target, after.value)
    return "unknown"
  })

  /**
   * A stop of a session that is not the caller's own: its latched start is still withdrawn when the wakes allow the
   * caller (the owner's root session); anything else keeps the refusal.
   */
  const outside = Effect.fn("Subagents.outside")(function* (caller: string, target: string, refusal: Refused) {
    const found = yield* host.get(target)
    if (Option.isNone(found)) return yield* refusal
    if (Option.isSome(yield* withdraw(caller, target))) return yield* refusal
    return viewOf(found.value, "", WITHDRAWN)
  })

  return {
    /** The caller's own subagents, newest first. */
    list: Effect.fn("Subagents.list")(function* (caller: string) {
      const children = yield* host.children(caller)
      return { subagents: children.map((child) => viewOf(child, "", "")) } satisfies Listed
    }),

    /** One of the caller's subagents, with its last words. */
    get: Effect.fn("Subagents.get")(function* (caller: string, target: string) {
      yield* authority(caller, target)
      const words = yield* host.lastWords(target)
      return viewOf(yield* own(caller, target), words, "")
    }),

    /**
     * Stops one of the caller's subagents: its own subagents first, deepest first, then it, each through the host's
     * stop and waited on to settle. One whose turn does not run keeps its state; its background work stops all the same.
     */
    stop: Effect.fn("Subagents.stop")(function* (caller: string, target: string) {
      const reached = yield* Effect.result(own(caller, target))
      // Not the caller's own: the owner's root session still withdraws another's latched start, as the wakes allow.
      if (reached._tag === "Failure") return yield* outside(caller, target, reached.failure)
      const initial = unobserved(reached.success)
      const tree = yield* below(target)
      const halted = yield* Effect.forEach(tree.toReversed(), (each) => halt(caller, each))
      const nested = halted.filter((result) => result === "stopped").length
      const withdrawn = halted.filter((result) => result === "withdrawn").length
      const ran = yield* halt(caller, target)
      const stillOwned = yield* Effect.option(authority(caller, target))
      const words = yield* Option.match(stillOwned, { onNone: () => Effect.succeed(""), onSome: () => host.lastWords(target) })
      const verified = yield* Effect.option(own(caller, target))
      let now = Option.getOrElse(verified, () => initial)
      if (ran === "unknown" && !host.stopUncertain) now = unobserved(now)
      const notes: Array<string> = []
      if (ran === "stopped") notes.push("stopped")
      else if (ran === "withdrawn") notes.push(WITHDRAWN)
      else if (ran === "unknown") notes.push("stop not confirmed")
      else if (now.observation?.phase._tag === "Latched") notes.push("still latched; its start could not be withdrawn")
      else notes.push(`it was not running (${stateOf(now)})`)
      if (nested > 0) notes.push(`stopped ${nested} of its own subagents too`)
      if (withdrawn > 0) notes.push(`withdrew ${withdrawn} latched start(s) below it, which will never run`)
      return viewOf(now, Option.getOrElse(Option.as(verified, words), () => ""), notes.join("; "))
    }),

    /** Moves a latched subagent's start to `model`, decided on it at once: the caller's own, or any as the owner's root session. */
    remodel: Effect.fn("Subagents.remodel")(function* (caller: string, target: string, model: string) {
      const refused = yield* Option.match(Option.fromUndefinedOr(host.remodel), {
        onNone: () => Effect.succeed(Option.some(NO_WAKES)),
        onSome: (steer) => steer(target, model, caller),
      })
      if (Option.isSome(refused)) return yield* new Refused({ message: `${target}'s start was not moved: ${refused.value}` })
      const now = yield* host.get(target)
      if (Option.isNone(now)) return yield* new Refused({ message: `No session ${target}.` })
      return viewOf(now.value, "", `its start moves to ${model} and is decided on that model now`)
    }),
  }
}

export type Subagents = ReturnType<typeof make>
