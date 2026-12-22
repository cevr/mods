import { isStep } from "@dotfiles/opencode-orchestrate/described"
import { Option } from "effect"
import { SIM_MODEL, type CatalogModel } from "../../sim/world.ts"

/** The `step` a role's start needs, round 1 of `unit` in the repository's run; nothing for an agent that runs none. */
export const stepFor = (agent: string, unit: string) =>
  Option.match(Option.liftPredicate(agent, isStep), { onNone: () => ({}), onSome: () => ({ step: { run: "repository", unit, round: 1 } }) })

/** An Opus catalog record backed by the scripted model, not a network provider. */
export const SIM_OPUS: CatalogModel = {
  ...SIM_MODEL,
  providerID: "anthropic",
  id: "claude-opus-sim",
  modelID: "claude-opus-sim",
  family: "claude-opus",
  variants: [{ id: "medium" }],
}
