// The `subagents` tool: a session lists, reads and stops its own
// subagents (../subagents.ts), through the host's sessions. A direct tool, so
// a session without the kernel has it too, and a kernel cell reaches it as
// `tools.subagents`; a cell's subagent handle (../worker/subagent-handle.ts)
// calls it underneath.
//
// A stop is the host's own session stop (`ctx.session.stop`, the fork's
// addition to the plugin API; upstream has only `interrupt`, which leaves the
// session's shells and queued input to wake it): it ends the subagent's turn,
// its background shells and its queued prompts, and the host settles it as
// cancelled and tells its parent once, never later that it finished.
//
// Every answer is `{ subagents }`: the session's subagents for a list, the one
// it named for the other actions.
//
// It has no wait: a subagent reports when it is done, as a message to its
// parent, so a parent never blocks on one (a blocked parent queues the
// owner's messages behind the wait).
//
// At run time a plugin gets only `effect` and `@opencode/plugin` from
// OpenCode; any other package comes from the checkout's own node_modules,
// links that point nowhere in a copy of it. So this file imports
// `@opencode/schema` for its types only and brands a session id itself, as
// the queue's host does (mods/queue/opencode/host.ts).
import { type Plugin, Tool } from "@opencode/plugin/effect"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SessionID as HostSessionID } from "@opencode/schema/session-id"
import { fleetHeld, holdCause } from "@dotfiles/decider/hold-reason"
import { DateTime, Effect, Match, Option, Schema } from "effect"
import { Diagnostic, type Observation, Phase, signInHold } from "../child-lifecycle.ts"
import { Listed, make, type Host, type Session, type Subagents, type View } from "../subagents.ts"
import type { ChildLifecycle } from "./child-lifecycle.ts"

export const name = "subagents"

/** A session id as the host's calls take it, branded here (see the header). */
const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const sessionIDOf = (sessionID: string): HostSessionID => SessionID.make(sessionID)

/** Why there is no wait, as the tool says it: a finished subagent's report arrives on its own. */
export const NO_WAIT = "A finished subagent's report arrives as your next message. Keep working or end your turn; don't wait."

export const Input = Schema.Struct({
  action: Schema.Literals(["list", "get", "stop", "model"]).annotate({
    description:
      'What to do: "list" this session\'s subagents, "get" one (its state and last message), "stop" one (a latched one\'s start is withdrawn), or "model": move a latched one\'s start to another model.',
    message: `Expected "list", "get", "stop" or "model"; there is no "wait". ${NO_WAIT}`,
  }),
  sessionID: Schema.optionalKey(SessionID).annotate({ description: "Get, stop, model: the subagent's sessionID, as the subagent tool returned it." }),
  model: Schema.optionalKey(Schema.String).annotate({ description: "Model: the model its latched start runs on instead, as provider/id, e.g. anthropic/claude-opus-4-5." }),
})
export interface Input extends Schema.Schema.Type<typeof Input> {}

export const Output = Listed

export const description = [
  "List, read and stop this session's descendants.",
  '{ action: "list" } lists them. { action: "get", sessionID } reads one\'s observation and last message. A notice is not settlement.',
  '{ action: "stop", sessionID } stops its descendants first, then its turn, shells and queued prompts; a latched one\'s start is withdrawn and never runs.',
  '{ action: "model", sessionID, model } moves a latched one\'s start to that model, decided on it at once.',
  "From the owner's own root session, stop and model reach any latched start on this host, not only your own; its parent is told once.",
  NO_WAIT,
  "To give a subagent more work, call subagent with its sessionID.",
].join("\n")

const isAssistant = (message: SessionMessage.Info): message is SessionMessage.Assistant => message.type === "assistant"
const isText = (part: SessionMessage.AssistantContent): part is SessionMessage.AssistantText => part.type === "text"

/** The text of a session's newest assistant message that has some. */
export const wordsOf = (messages: ReadonlyArray<SessionMessage.Info>): string => {
  const said = messages
    .values()
    .filter(isAssistant)
    .map((message) => message.content.values().filter(isText).map((part) => part.text).filter((text) => text.trim() !== "").toArray())
    .filter((parts) => parts.length > 0)
    .toArray()
    .at(-1)
  return Option.match(Option.fromNullishOr(said), { onNone: () => "", onSome: (parts) => parts.join("\n") })
}

type Info = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>

const millis = (time: Info["time"]["busy"]) => Option.map(Option.fromNullishOr(time), DateTime.toEpochMillis)

/** A host session as the subagents tool reads it: its title is its description. */
export const sessionOf = (info: Info, observation?: Observation): Session => {
  const base = {
    id: info.id,
    parentID: Option.fromNullishOr(info.parentID),
    agent: Option.getOrElse(Option.fromNullishOr(info.agent), () => "subagent"),
    description: Option.getOrElse(Option.fromNullishOr(info.title), () => "Subagent"),
    outcome: Option.fromNullishOr(info.outcome),
    busy: millis(info.time.busy),
    idle: millis(info.time.idle),
  }
  if (observation) return { ...base, observation }
  return base
}

/** The host's sessions, through the plugin context. A session it cannot read is none; a list it cannot read is empty. */
export const hostOf = (ctx: Plugin.Context, lifecycle: ChildLifecycle): Host => ({
  parent: (sessionID) => lifecycle.parent(sessionID),
  get: (sessionID) =>
    Effect.map(lifecycle.read(sessionID), Option.map(({ info, observation }) => sessionOf(info, Option.getOrUndefined(observation)))),
  children: (sessionID) =>
    ctx.session.list({ parentID: sessionIDOf(sessionID), order: "desc", limit: 100 }).pipe(
      Effect.flatMap((page) => Effect.forEach(page.data, (child) => lifecycle.read(child.id))),
      Effect.map((children) => children.flatMap((child) => Option.toArray(Option.map(
        Option.filter(child, ({ info }) => info.parentID === sessionID),
        ({ info, observation }) => sessionOf(info, Option.getOrUndefined(observation)),
      )))),
      Effect.orElseSucceed((): ReadonlyArray<Session> => []),
    ),
  stop: (sessionID) =>
    ctx.session.stop({ sessionID: sessionIDOf(sessionID) }).pipe(
      Effect.map((result) => Option.some(result.interrupted)),
      Effect.orElseSucceed(() => Option.none<boolean>()),
      // An external agent's worker kept between turns (an agy child's) ends too. A host with the seam's release tells
      // the acp-agent plugin itself, and the plugin then answers this call with nothing; an older host tells no plugin.
      Effect.tap(() => ctx.rpc(ACP_RELEASE).release({ sessionID }).pipe(Effect.ignoreCause)),
    ),
  lastWords: (sessionID) =>
    ctx.session.context({ sessionID: sessionIDOf(sessionID) }).pipe(
      Effect.map(wordsOf),
      Effect.orElseSucceed(() => ""),
    ),
  stopUncertain: lifecycle.stopUncertain,
  withdraw: (child, by) => steered(ctx.rpc(WAKES_STEER).withdraw({ child, by })),
  remodel: (child, model, by) => steered(ctx.rpc(WAKES_STEER).remodel({ child, model, by })),
})

/**
 * The acp-agent plugin's `release` (mods/acp-agent rpc.ts `ACP_AGENT`), as the kernel calls it after a stop: the
 * host publishes nothing for a stop of an idle session, so the agy an agy child keeps between turns ends here. With no
 * acp-agent plugin loaded the call fails, and is ignored.
 */
export const ACP_RELEASE = {
  id: "dotfiles-opencode.acp-agent",
  methods: { release: { input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] }, output: { type: "object" } } },
  events: {},
} as const

/**
 * The two methods of the wakes' RPC (mods/wake wake.ts `WAKES`) the tool calls, as it defines them: the kernel
 * depends on no wake package, as the queue's host (mods/queue/opencode/host.ts `WAKES_PENDING`) does not.
 */
const text = { type: "string" } as const
export const WAKES_STEER = {
  id: "dotfiles-opencode.wake",
  methods: {
    withdraw: { input: { type: "object", properties: { child: text, by: text }, required: ["child"] }, output: { type: "object" } },
    remodel: { input: { type: "object", properties: { child: text, model: text, by: text }, required: ["child", "model"] }, output: { type: "object" } },
  },
  events: {},
} as const

const Steered = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("steered") }),
  Schema.Struct({ outcome: Schema.Literal("refused"), reason: Schema.String }),
])
const decodeSteered = Schema.decodeUnknownOption(Steered)

/** The wakes' answer as the subagents host reads it: none once steered, else why not. */
export const steered = (call: Effect.Effect<unknown, unknown>): Effect.Effect<Option.Option<string>> =>
  call.pipe(
    Effect.map((answer) =>
      Option.match(decodeSteered(answer), {
        onNone: () => Option.some("the wakes' answer did not read"),
        onSome: (read) => {
          if (read.outcome === "refused") return Option.some(read.reason)
          return Option.none()
        },
      }),
    ),
    Effect.catchCause(() => Effect.succeed(Option.some("the wakes could not be asked"))),
  )

const phaseOf = Match.type<Phase>().pipe(Match.tagsExhaustive({
  Latched: (phase) => {
    const recheck = Option.flatMap(Option.fromUndefinedOr(phase.recheckAt), DateTime.make)
    const time = Option.match(recheck, { onNone: () => "", onSome: (at) => `; recheck ${DateTime.formatIso(at)}` })
    const what = Match.value(phase.hold).pipe(
      Match.tag("Fleet", ({ reasonCode, reason }) => fleetHeld(reasonCode, reason)),
      Match.orElse((hold) => hold._tag.toLowerCase()),
    )
    return `latched (${what}${time})`
  },
  Continuing: ({ on }) => {
    if (on === "Wake") return "continuing (awaiting host wake)"
    return `continuing (${on.toLowerCase()} still running)`
  },
  Recovering: () => "recovering",
  Unknown: ({ reason }) => {
    if (reason) return "undetermined (background command ended after a failed step; the host does not say whether a result is still to be delivered)"
    return "unknown (no current settlement)"
  },
  Running: () => "running",
  // What holds it, as a held start reads: a sign-in, else the cause the hold records, until when; the pool's words follow.
  Held: ({ reason, until }) => {
    if (signInHold(reason)) return "held: sign-in"
    return `held: ${holdCause(reason)}${timed("until", Option.some(until))}`
  },
  Settled: ({ outcome, cause }) => {
    if (cause === "Unknown") return `settled: ${outcome}`
    return `settled: ${outcome} (${cause})`
  },
}))

const diagnosticOf = Match.type<NonNullable<Observation["diagnostic"]>>().pipe(Match.tagsExhaustive({
  StepError: ({ cause }) => `step ended in error (${cause})`,
  RetryScheduled: ({ cause, attempt }) => `host scheduled retry ${attempt} (${cause})`,
  Held: ({ reason }) => reason,
}))
export const observedPhase = (view: Observation) => {
  if (view.basis !== "as-of-last-observation") return phaseOf(view.phase)
  if (view.phase._tag === "Settled") return "unknown (no current settlement; since before reload)"
  return `${phaseOf(view.phase)} (as of last observation)`
}

/** A time as the line writes it: ` <word> <ISO>`, or nothing. */
const timed = (word: string, at: Option.Option<number>) =>
  Option.getOrElse(Option.map(Option.flatMap(at, DateTime.make), (when) => ` ${word} ${DateTime.formatIso(when)}`), () => "")

/** How the host's session row says it stands: running since when, or ended, how and when; else that it records no run. */
const rowPhase = (view: View) => {
  const since = Option.fromUndefinedOr(view.runningSince)
  if (Option.isSome(since)) return `running${timed("since", since)}`
  if (view.state !== "running") return `ended: ${view.state}${timed("at", Option.fromUndefinedOr(view.endedAt))}`
  return "unknown (the host's session row records no run)"
}

/** A settlement seen before a reload is not re-witnessed: the host's session row says how the session stands now. */
const phaseOfView = (view: View) => (observation: Observation) => {
  if (observation.basis === "as-of-last-observation" && observation.phase._tag === "Settled") return rowPhase(view)
  return observedPhase(observation)
}

/** One subagent as the model reads it: its sessionID, state, agent and description, what the call did. */
const lineOf = (view: View) => {
  const observation = Option.fromUndefinedOr(view.observation)
  // A held one says the holder's words (the pool's: why, and what clears it) where a diagnostic would be.
  const held = Option.flatMap(observation, ({ phase }) => Option.map(Option.liftPredicate(phase, Phase.guards.Held), ({ reason, until }) => Diagnostic.cases.Held.make({ reason, at: until })))
  const step = Option.getOrElse(Option.map(Option.orElse(Option.flatMap(observation, (value) => Option.fromUndefinedOr(value.diagnostic)), () => held), diagnosticOf), () => "")
  const phase = Option.getOrElse(Option.map(observation, phaseOfView(view)), () => view.state)
  return [`${view.sessionID} ${phase} (${view.agent}: ${view.description})`, step, view.note].filter((part) => part !== "").join(": ")
}

/** An answer as the model reads it: a line per subagent, and the last message of one the call named. */
export const textOf = (answer: Listed): string => {
  if (answer.subagents.length === 0) return "No subagents."
  return answer.subagents.map((view) => [lineOf(view), view.message].filter((part) => part !== "").join("\n\n")).join("\n")
}

const one = (view: Effect.Effect<View, Tool.Error>) => Effect.map(view, (found): Listed => ({ subagents: [found] }))

/** Runs one call of the tool for `caller`. */
export const run = (subagents: Subagents, caller: string, input: Input): Effect.Effect<Listed, Tool.Error> => {
  const refused = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
    Effect.mapError(effect, (failure) => new Tool.Error({ message: failure.message, error: failure }))
  if (input.action === "list") return refused(subagents.list(caller))
  return Option.match(Option.fromNullishOr(input.sessionID), {
    onNone: () => Effect.fail(new Tool.Error({ message: `Give the sessionID of the subagent to ${input.action}.` })),
    onSome: (target) =>
      Match.value(input.action).pipe(
        Match.when("get", () => one(refused(subagents.get(caller, target)))),
        Match.when("model", () =>
          Option.match(Option.fromNullishOr(input.model), {
            onNone: () => Effect.fail(new Tool.Error({ message: "Give the model its latched start moves to, as provider/id." })),
            onSome: (model) => one(refused(subagents.remodel(caller, target, model))),
          }),
        ),
        Match.orElse(() => one(refused(subagents.stop(caller, target)))),
      ),
  })
}

/** The tool, over the plugin context's sessions. */
export const tool = (ctx: Plugin.Context, lifecycle: ChildLifecycle): Tool.Info<typeof Input, typeof Output> => {
  const subagents = make(hostOf(ctx, lifecycle))
  return {
    name,
    description,
    input: Input,
    output: Output,
    // A direct tool beside the others, so it is offered without code mode and reached from a kernel cell.
    options: { codemode: false },
    execute: (input, context) =>
      run(subagents, context.sessionID, input).pipe(Effect.map((answer) => ({ output: answer, content: textOf(answer) }))),
  }
}
