// What tests/primaries/run.ts and tests/primaries.test.ts share: the run's result.
import { Schema } from "effect"

const ModelRef = Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optional(Schema.String) })

/** A session after its next prompt: the agent it shows and the model it is on. */
const Shown = Schema.Struct({ agent: Schema.optional(Schema.String), model: Schema.optional(ModelRef) })

/** What the run writes to `<base>/result.json`. */
export const Result = Schema.Struct({
  /** The primary agents the agent list offers (neither subagent nor hidden), before the plugin and with it. */
  offered: Schema.Struct({ before: Schema.Array(Schema.String), after: Schema.Array(Schema.String) }),
  /** Each session made before the plugin, by name: what it shows after its next prompt, with the plugin. */
  moved: Schema.Record(Schema.String, Shown),
  /** A role or general session made with the plugin: the agent it shows after its turn. */
  kept: Schema.Record(Schema.String, Schema.UndefinedOr(Schema.String)),
  /** How many model requests carried a plan-mode text anywhere, before the plugin and with it. */
  planMode: Schema.Struct({ before: Schema.Int, after: Schema.Int }),
  /** Each named session's requests with the plugin: whether each carried the orchestrator's section. */
  sectioned: Schema.Record(Schema.String, Schema.Array(Schema.Boolean)),
})
export type Result = typeof Result.Type

/** The model the owner picked for each session the run makes before the plugin: one no agent names. */
export const PICKED = { providerID: "sim", id: "sim-model", variant: "low" } as const
