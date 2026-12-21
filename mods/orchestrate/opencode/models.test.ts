// OpenCode's models over a stand-in for the host's session, agent and model
// lookups: the laws, the subagent tool's order (the agent's own model, else
// the session's, else the default), and a lookup that fails.
import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { modelsLaws } from "../laws.ts"
import type { ModelRef } from "../pace.ts"
import { Models } from "../service.ts"
import * as OpenCodeModels from "./models.ts"

modelsLaws("OpenCode's Models", (world) =>
  OpenCodeModels.layer({
    session: () => Effect.succeed({ directory: "/work", ...(world.model === undefined ? {} : { model: world.model }) }),
    agentModel: () => Effect.succeed(undefined),
    defaultModel: () => Effect.succeed(undefined),
    offered: () =>
      Effect.succeed([...(world.model === undefined ? [] : [{ ...world.model, variants: world.variants.map((id) => ({ id })) }]), ...(world.others ?? [])]),
  }),
)

const own = { providerID: "anthropic", id: "claude-opus" }
const session = { providerID: "openai", id: "gpt-5" }
const fallback = { providerID: "google", id: "gemini" }

const base = (port: Partial<OpenCodeModels.Port>) =>
  Models.use((models) => models.base("ses_a", "implementor")).pipe(
    Effect.provide(
      OpenCodeModels.layer({
        session: () => Effect.succeed({ directory: "/work", model: session }),
        agentModel: () => Effect.succeed<ModelRef | undefined>(own),
        defaultModel: () => Effect.succeed<ModelRef | undefined>(fallback),
        offered: () => Effect.succeed([{ ...own, variants: [] }]),
        ...port,
      }),
    ),
  )

it.effect("the agent's own model, else the session's, else the default", () =>
  Effect.gen(function* () {
    expect(yield* base({})).toEqual(own)
    expect(yield* base({ agentModel: () => Effect.fail("no agent") })).toEqual(session)
    expect(yield* base({ agentModel: () => Effect.succeed(undefined), session: () => Effect.succeed({ directory: "/work" }) })).toEqual(
      fallback,
    )
  }),
)

it.effect("the agent's own model given as a family is its newest at its variant; none offered is none, never the session's", () =>
  Effect.gen(function* () {
    const family = { ...own, variant: "high" }
    const opus = (id: string, released: number) => ({ providerID: "anthropic", id, family: "claude-opus", time: { released }, variants: [{ id: "high" }] })
    const agentModel = () => Effect.succeed(family)
    expect(yield* base({ agentModel, offered: () => Effect.succeed([opus("claude-opus-5-5", 1), opus("claude-opus-5-6", 2)]) })).toEqual({
      providerID: "anthropic",
      id: "claude-opus-5-6",
      variant: "high",
    })
    expect(yield* base({ agentModel, offered: () => Effect.succeed([]) })).toBeUndefined()
    // A model the catalog offers by that very name is that model, and an unread catalog tells no family from a model.
    expect(yield* base({ agentModel, offered: () => Effect.succeed([opus("claude-opus", 1), opus("claude-opus-5-6", 2)]) })).toEqual(family)
    expect(yield* base({ agentModel, offered: () => Effect.fail("no catalog") })).toEqual(family)
  }),
)

it.effect("a session the host cannot read is none", () =>
  Effect.gen(function* () {
    expect(yield* base({ session: () => Effect.fail("no session") })).toBeUndefined()
  }),
)
