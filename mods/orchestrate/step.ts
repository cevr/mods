// The step an agent runs as: a step agent (implementor, verifier) its own,
// and an agy worker, which may run any step, the one its description (or its
// hand-back line) names in the skill's form (described.ts).
import { Option } from "effect"
import { AGY, described, isStep, type Step } from "./described.ts"

/** The step `agent` runs as, from its description; none for an agent that runs no step (a planner among them). */
export const stepOf = (agent: string, description: Option.Option<string>): Option.Option<Step> => {
  if (isStep(agent)) return Option.some(agent)
  if (agent !== AGY) return Option.none()
  return Option.map(Option.fromUndefinedOr(described(Option.getOrElse(description, () => ""))), (said) => said.role)
}
