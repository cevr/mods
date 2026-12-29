// Whether a session has the job tool, over the host (registry.ts `Config.job`): the tool is registered, and the rules of
// the session's agent, then its own, leave it reachable, as the host decides which tools a request offers.
import type { Agent, Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Option } from "effect"
import { NAMES } from "../tools.ts"
import { SessionID } from "./fate.ts"

export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: string
}

/** A session as this reads it: the agent it names, and its own rules. */
export interface Named<ID> {
  readonly agent: Option.Option<ID>
  readonly directory: string
  readonly rules: ReadonlyArray<Rule>
}

/** The host's reads. */
export interface Host<ID> {
  /** The ids of the tools registered. */
  readonly tools: Effect.Effect<ReadonlyArray<string>, unknown>
  readonly session: (session: string) => Effect.Effect<Named<ID>, unknown>
  /** The rules of the agent `agent`, or of the default one. */
  readonly agentRules: (agent: Option.Option<ID>, directory: string) => Effect.Effect<ReadonlyArray<Rule>, unknown>
}

/** `denied`: whether rules deny every use of an action (mods/kernel/tools.ts `actionDenied`). A session that cannot be read has no job tool. */
export const make = <ID>(host: Host<ID>, denied: (action: string, rules: ReadonlyArray<Rule>) => boolean) => (session: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (!(yield* host.tools).includes(NAMES.job)) return false
    const { agent, directory, rules } = yield* host.session(session)
    return !denied(NAMES.job, [...(yield* host.agentRules(agent, directory)), ...rules])
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("wake: whether a session has the job tool could not be read", { session, cause }).pipe(Effect.andThen(Effect.succeed(false)))))

/** The host's reads through the plugin context. */
export const fromContext = (ctx: Plugin.Context): Host<Agent.ID> => ({
  tools: Effect.suspend(() => ctx.tool.list()).pipe(Effect.map((tools) => tools.map(({ id }) => id))),
  session: (session) =>
    ctx.session.get({ sessionID: SessionID.make(session) }).pipe(
      Effect.map((info) => ({ agent: Option.fromUndefinedOr(info.agent), directory: info.location.directory, rules: Option.getOrElse(Option.fromUndefinedOr(info.permissions), (): ReadonlyArray<Rule> => []) })),
    ),
  agentRules: (agent, directory) =>
    Option.match(agent, {
      // The host lists the default agent first.
      onNone: () => ctx.agent.list({ location: { directory } }).pipe(Effect.flatMap(({ data }) => Effect.fromOption(Arr.head(data)))),
      onSome: (agentID) => ctx.agent.get({ agentID, location: { directory } }).pipe(Effect.map(({ data }) => data)),
    }).pipe(Effect.map(({ permissions }) => permissions)),
})
