// The step a `subagent` call starts: which unit of which run it works on, in which round, and as which role. The call
// says it in its `step` field; nothing reads it from the description, which is for people. A step agent (implementor,
// verifier) needs one and runs as itself; an agy worker, which may run either, names the role in it; no other agent
// runs a step.
import { Option, Schema } from "effect"
import { AGY, isStep, STEPS, type Step } from "./described.ts"
import { RUN_NAME, UNIT_NAME } from "./tools.ts"

/** The call's `step` field, as the model writes it. */
export const StepInput = Schema.Struct({
  run: Schema.String.annotate({ description: "The run that holds the unit, as the lane or verify answer names it." }),
  unit: Schema.String.annotate({ description: "The unit's name (its lane's), or a verify's batch." }),
  round: Schema.Int.annotate({ description: "The unit's round, from 1." }),
  role: Schema.optionalKey(Schema.Literals(STEPS)).annotate({ description: "Only when `agent` is not itself the role: an agy worker's." }),
})
export type StepInput = typeof StepInput.Type

/** A start's step, with the role it runs as: what the call's events, its log line, its latch and its records carry. */
export const UnitStep = Schema.Struct({ role: Schema.Literals(STEPS), run: Schema.String, unit: Schema.String, round: Schema.Number })
export type UnitStep = typeof UnitStep.Type

/** A start whose `step` is missing, malformed, or not one its agent runs. */
export class StepRefused extends Schema.TaggedError<StepRefused>()("StepRefused", {
  agent: Schema.String,
  why: Schema.String,
}) {}

/** The field as a call writes it. */
export const STEP_FORM = 'step: { run: "<run>", unit: "<unit>", round: <n> }'

const decodeStep = Schema.decodeUnknownOption(StepInput)
/** A call's `step` field as it was sent, not read yet: none when the call has none. */
export type Given = Option.Option<unknown>
/** The call's step when it reads; none when it has none, or one of another shape or name (`stepOf` refuses that). */
const readStep = (given: Given) => Option.filter(Option.flatMap(given, (step) => decodeStep(step)), ({ run, unit, round }) => RUN_NAME.test(run) && UNIT_NAME.test(unit) && round > 0)

/** The role a call's step names, which a start of no particular agent runs as (role.ts `route`). */
export const roleOf = (given: Given): Option.Option<Step> => Option.flatMap(readStep(given), (read) => Option.fromUndefinedOr(read.role))

/** The step `agent` starts with the call's `step` field: none for an agent that runs no step and was given none. */
export const stepOf = (agent: string, given: Given): Option.Option<UnitStep> | StepRefused => {
  const refused = (why: string) => new StepRefused({ agent, why })
  if (Option.isNone(given)) {
    if (!isStep(agent)) return Option.none()
    return refused(`the ${agent} needs \`step\`, the unit it works on: ${STEP_FORM}. The description is only for people`)
  }
  const read = readStep(given)
  if (Option.isNone(read)) return refused(`this \`step\` does not read: send ${STEP_FORM}, the names one word each and the round a whole number from 1`)
  const { run, unit, round } = read.value
  const role = Option.fromUndefinedOr(read.value.role)
  if (isStep(agent)) {
    if (Option.isSome(role) && role.value !== agent) return refused(`the ${agent} was started with the step of the ${role.value}: start the ${role.value}, or leave \`role\` out`)
    return Option.some({ role: agent, run, unit, round })
  }
  if (agent !== AGY) return refused(`the ${agent} runs no step of a unit: leave \`step\` out, or start the ${STEPS.join(" or the ")}`)
  if (Option.isNone(role)) return refused(`an agy worker's \`step\` names its \`role\` too: ${STEPS.join(" or ")}`)
  return Option.some({ role: role.value, run, unit, round })
}

/** A `step` field for an object that has one only when there is one. */
export const stepField = (step: Option.Option<UnitStep>) => Option.match(step, { onNone: () => ({}), onSome: (each) => ({ step: each }) })
