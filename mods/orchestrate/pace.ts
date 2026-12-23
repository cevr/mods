// Pace: whether an account has room for one more agent now. The pool's
// `pace` answer and the Codex admission script's both read as one; a
// subagent start the pace holds, new or continued, latches, and is refused
// with PaceHeld only when the latch cannot be kept, saying why.
import { Option, Schema } from "effect"

/** One answer about one new agent: admitted, or held with why and when it may open. */
export const Pace = Schema.Struct({
  ok: Schema.Boolean,
  measured: Schema.Boolean,
  reason: Schema.String,
  retryAt: Schema.optional(Schema.Number),
  /** A hold of the pool's spend-evenly target only: its accounts still have quota. */
  soft: Schema.optional(Schema.Boolean),
  /** The pool's hold reason (its `HoldReason`), when held: kept with the latch, and read here only for `NeverOpens`. */
  reasonCode: Schema.optional(Schema.String),
})
export interface Pace extends Schema.Schema.Type<typeof Pace> {}

/** A pace's reply to one ask: its answer, or why it gave none (no pool, a timeout, a failure, an undecodable answer). */
export const Answered = Schema.TaggedStruct("Answered", { pace: Pace })
export const FailedOpen = Schema.TaggedStruct("FailedOpen", { why: Schema.String })
export const PaceReply = Schema.Union([Answered, FailedOpen])
export type PaceReply = typeof PaceReply.Type

/** The pace a reply gives; one that failed open gives none, and the agent starts. */
export const paceOfReply = (reply: PaceReply): Pace | undefined => (reply._tag === "Answered" ? reply.pace : undefined)

/** Whose pace answered: the account pool's, or the Codex account's. */
export const Whose = Schema.Literals(["pool", "codex"])
export type Whose = typeof Whose.Type

/**
 * The pool's one hold that no wait opens (its `HoldReason` "model-unavailable"): the provider refuses the model from
 * this host's region. A start on it is refused at once, never latched.
 */
export const NeverOpens = Schema.Literal("model-unavailable")
export const neverOpens = (pace: Pick<Pace, "reasonCode">): boolean => Schema.is(NeverOpens)(pace.reasonCode)

/** A held pace's code as a hold, a latch and an open carry it: the field only when the pace has one. */
export const codeOf = (held: Pick<Pace, "reasonCode">): { readonly reasonCode?: string } =>
  Option.match(Option.fromUndefinedOr(held.reasonCode), { onNone: () => ({}), onSome: (reasonCode) => ({ reasonCode }) })

/** A pace that holds a new agent: whose it is, why, and when it may open; `never`: no wait opens it (`NeverOpens`). */
export const PaceHold = Schema.Struct({
  whose: Whose,
  reason: Schema.String,
  retryAt: Schema.optional(Schema.Number),
  /** The pool's own code of the hold, kept with the latch it makes. */
  reasonCode: Schema.optionalKey(Schema.String),
  never: Schema.optionalKey(Schema.Literal(true)),
})
export interface PaceHold extends Schema.Schema.Type<typeof PaceHold> {}

/** The pace holds a subagent start, new or continued, and no latch could be kept: whose pace, why, when it opens (epoch ms), and why no latch. */
export class PaceHeld extends Schema.TaggedError<PaceHeld>()("PaceHeld", {
  whose: Whose,
  reason: Schema.String,
  retryAt: Schema.Number,
  /** Why the start could not latch: the wakes' refusal, or a child that is not the caller's. */
  unlatched: Schema.String,
}) {}

/** A model as `provider/id`, with an optional `#variant`. */
export interface ModelRef {
  readonly providerID: string
  readonly id: string
  /** The variant the host runs it at, when it names one (a session's or an agent's model). */
  readonly variant?: string
}

/** A model as the subagent tool takes it: `provider/id`, with `#variant` when it names one. */
export const formatRef = (model: ModelRef) => `${model.providerID}/${model.id}${model.variant === undefined ? "" : `#${model.variant}`}`

/** A model string without its variant. */
export const bareOf = (model: string): string => model.split("#")[0] ?? model

/** The variant a model string names after its `#`; none for an empty one. */
export const variantOf = (model: string): Option.Option<string> => Option.filter(Option.fromUndefinedOr(model.split("#")[1]), (variant) => variant !== "")

/** The provider and model a `provider/id#variant` string names; undefined without a provider. */
export const parseModel = (model: unknown): ModelRef | undefined => {
  if (typeof model !== "string" || !model.includes("/")) return undefined
  const slash = model.indexOf("/")
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1).split("#")[0]! }
}

/**
 * Whether `model` names `ref` at any variant or none: `provider/id[#variant]`,
 * or the bare `id[#variant]` an orchestrator writes without its provider.
 */
export const namesModel = (model: string, ref: ModelRef): boolean => {
  const parsed = parseModel(model)
  return parsed === undefined ? model.split("#")[0] === ref.id : parsed.providerID === ref.providerID && parsed.id === ref.id
}

/**
 * The orchestrate skill's Codex admission, read from the script's exit code
 * and last line: `admit: …` with 0, `hold: …[; opens about <date> <hh:mm>Z]`
 * with 1. Anything else is no answer, and fails open, saying the exit code.
 */
export const parseAdmission = (code: number | null, out: string): PaceReply => {
  const line = out.trim().split("\n").pop() ?? ""
  if (code === 0 && line.startsWith("admit: ")) return Answered.make({ pace: { ok: true, measured: true, reason: line.slice(7) } })
  if (code !== 1 || !line.startsWith("hold: ")) return FailedOpen.make({ why: `no admission line (exit ${code ?? "by signal"})` })
  const opens = /; opens about (\d{4}-\d\d-\d\d) (\d\d:\d\d)Z$/.exec(line)
  const retryAt = opens ? Date.parse(`${opens[1]}T${opens[2]}:00Z`) : undefined
  return Answered.make({
    pace: {
      ok: false,
      measured: true,
      reason: opens ? line.slice(6, opens.index) : line.slice(6),
      ...(retryAt === undefined ? {} : { retryAt }),
    },
  })
}
