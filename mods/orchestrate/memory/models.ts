// Models held in memory: OpenCode's models (opencode/models.ts) over a host
// whose every session runs on one model, offered at a fixed list of variants,
// beside any other models it offers.
import { Effect, Option } from "effect"
import * as OpenCodeModels from "../opencode/models.ts"
import type { ModelRef } from "../pace.ts"
import type { Offered } from "../service.ts"

/** One model for every agent, offered at `variants`, none when absent; `others` are offered too. */
export const layer = (model: ModelRef | undefined, variants: ReadonlyArray<string> = [], others: ReadonlyArray<Offered> = [], childModels: Readonly<Record<string, ModelRef>> = {}) =>
  OpenCodeModels.layer({
    session: (id) => {
      const current = Option.orElse(Option.fromUndefinedOr(childModels[id]), () => Option.fromUndefinedOr(model))
      return Effect.succeed(Option.match(current, {
        onSome: (model) => ({ directory: "memory", model }),
        onNone: () => ({ directory: "memory" }),
      }))
    },
    agentModel: () => Effect.succeed(undefined),
    defaultModel: () => Effect.succeed(undefined),
    // The sessions' model is offered too, unless `others` offers it already (a fast mode, say, with the model it asks).
    offered: () => Effect.succeed([...(model === undefined || others.some((each) => each.providerID === model.providerID && each.id === model.id) ? [] : [{
      ...model,
      ...Option.match(Option.liftPredicate(model, (ref) => ref.providerID === "anthropic" && ref.id.startsWith("claude-opus")), {
        onNone: () => ({}),
        onSome: () => ({ family: "claude-opus" }),
      }),
      variants: variants.map((id) => ({ id })),
    }]), ...others]),
  })
