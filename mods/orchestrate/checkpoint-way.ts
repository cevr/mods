// How an agent's compaction makes its checkpoint, decided once: the compaction hook writes it (cmd/orchestrate/server.ts)
// and the plugin's rpc answers it (`CHECKPOINT_WAY`), both through `wayFor`, so idle compaction prices the checkpoint
// the hook really writes: a derived one costs no model request (mods/idle-compact/price.ts billOf).
import { Boolean as Bool, Effect, Option, Schema } from "effect"
import { ORCHESTRATOR } from "./role.ts"

/** How an agent's compaction makes its checkpoint: the model's summary, or the view of the session's log. */
export type Way = "summary" | "derived"

/** The `checkpoint` option: the way each agent it names compacts. */
export type Named = Readonly<Record<string, Way>>

/**
 * How `agent` compacts: what the `checkpoint` option names for it; with none, the view of the log for the orchestrator
 * (the owner's word to try it) and the model's summary for every other agent, as before.
 */
export const checkpointWay = (option: Option.Option<Named>, agent: string, orchestrator: string): Way =>
  Option.getOrElse(Option.flatMap(option, (named) => Option.fromUndefinedOr(named[agent])), (): Way => Bool.match(agent === orchestrator, { onTrue: (): Way => "derived", onFalse: (): Way => "summary" }))

/** The one decision both the compaction hook and the rpc make: the option's way for an agent, the orchestrator's being `ORCHESTRATOR`. */
export const wayFor = (option: Option.Option<Named>) => (agent: string): Way => checkpointWay(option, agent, ORCHESTRATOR)

/** The rpc's question: the agent the session compacts under (its own agent, as the host's compaction runs it). */
export const WayQuery = Schema.Struct({ agent: Schema.String })
export type WayQuery = typeof WayQuery.Type

/** The rpc's answer. */
export const WayAnswer = Schema.Struct({ way: Schema.Literals(["summary", "derived"]) })
export type WayAnswer = typeof WayAnswer.Type

/** The orchestrate plugin's checkpoint rpc: how a session of `agent` compacts. */
export const CHECKPOINT_WAY = {
  id: "dotfiles-opencode.orchestrate.checkpoint",
  methods: {
    way: { input: Schema.toStandardSchemaV1(WayQuery), output: Schema.toStandardSchemaV1(WayAnswer) },
  },
  events: {},
} as const

/** The question for a session's derived checkpoint. */
export const ViewQuery = Schema.Struct({ sessionID: Schema.String })

/** Why a derived checkpoint may not replace a root's transcript at a cold resume: his words or his attachment are not whole, or the host's kept tail could not be known. */
export const OwnerFoldBlock = Schema.Literals(["owner-words-over-bound", "owner-attachment-over-bound", "kept-tail-unknown"])
export type OwnerFoldBlock = typeof OwnerFoldBlock.Type

/**
 * A session's derived checkpoint: its text, the turn the turns kept beside it start at (without one, the host picks
 * it), and why a root may not fold to it (ownerFoldBlock; a subagent folds as before).
 */
export const CheckpointView = Schema.Struct({
  summary: Schema.NonEmptyString,
  keepID: Schema.optionalKey(Schema.String),
  ownerFoldBlock: Schema.optionalKey(OwnerFoldBlock),
})
export type CheckpointView = typeof CheckpointView.Type

/**
 * A session's derived checkpoint, whatever way its agent compacts: idle compaction asks it for a session that resumes
 * after its cache expired, and leaves it as that session's compaction (mods/idle-compact/idle.ts `atResume`).
 */
export const CHECKPOINT_VIEW = {
  id: "dotfiles-opencode.orchestrate.checkpoint-view",
  methods: {
    view: { input: Schema.toStandardSchemaV1(ViewQuery), output: Schema.toStandardSchemaV1(CheckpointView) },
  },
  events: {},
} as const

/** A derived checkpoint as the compaction hook's result: no model request, and marked so (the recall note and the log's carry read the mark). */
export const resultOf = (view: CheckpointView) => {
  const { summary, ownerFoldBlock: _ownerFoldBlock, ...kept } = view
  return { summary, metadata: { checkpoint: "derived", ...kept } }
}

/** The rpc's answer to a query, over the option: `wayFor`'s way for the query's agent. */
export const answerOf = (option: Option.Option<Named>) => {
  const way = wayFor(option)
  return (query: WayQuery): WayAnswer => ({ way: way(query.agent) })
}

/** The rpc's handlers over the option: each answers `answerOf`. */
export const handlers = (option: Option.Option<Named>) => {
  const answer = answerOf(option)
  return { way: (query: WayQuery) => Effect.succeed(answer(query)) }
}
