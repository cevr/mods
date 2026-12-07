// What agy's step ran on and used, in the shapes the host's external agent turn takes (ExternalAgentModel and
// ExternalAgentUsage, the fork's "Model and usage of a step"): the child's messages then carry agy's own model, its
// variant and its cache figures as a regular session's do, and the host prices the step from the catalogue entry
// named here (an API-price equivalent: agy's quota is not billed per token).
import { Option } from "effect"
import type { Tokens } from "./turn.ts"

/** The provider agy's models show under: none of the host's own, so the step is never routed or billed by the pool. */
export const AGY_PROVIDER = "antigravity"

/** A step's model, as the host's turn takes it. */
export interface StepModel {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
  readonly name?: string
  readonly contextLimit?: number
  readonly pricedAs?: { readonly providerID: string; readonly modelID: string }
}

/** A step's usage, as the host's turn takes it. */
export interface StepUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly cost?: number
}

/**
 * agy's models, by their id without the effort suffix: the name and context window the host shows, and the catalogue
 * (models.dev) entry whose prices cost the step. A model not listed shows by its ids and is priced by none.
 */
const CATALOGUE = new Map([
  ["gemini-4-neon", { name: "Gemini 4 Neon", contextLimit: 1_048_576, pricedAs: { providerID: "google", modelID: "gemini-4-neon" } }],
  ["gemini-4-hydrogen", { name: "Gemini 4 Hydrogen", contextLimit: 1_048_576, pricedAs: { providerID: "google", modelID: "gemini-4-hydrogen" } }],
  ["gemini-4-carbon", { name: "Gemini 4 Carbon", contextLimit: 1_048_576, pricedAs: { providerID: "google", modelID: "gemini-4-carbon" } }],
  ["gemini-4-argon", { name: "Gemini 4 Argon", contextLimit: 1_048_576, pricedAs: { providerID: "google", modelID: "gemini-4-argon" } }],
])

/** One family's catalogue entry: the name the host shows, its context window and the model whose prices cost its steps. */
export interface CatalogueEntry {
  readonly name: string
  readonly contextLimit: number
  readonly pricedAs: { readonly providerID: string; readonly modelID: string }
}

/** The catalogue (models.dev) entry of a family, when the host has one. */
export const catalogued = (family: string): Option.Option<CatalogueEntry> => Option.fromUndefinedOr(CATALOGUE.get(family))

/** The effort a model id ends in (`gemini-4-neon-high`): the host's variant. */
const EFFORT = /^(.+)-(minimal|low|medium|high|xhigh|max)$/

/** The efforts agy's ids end in, weakest first: a family's variants are listed in this order. */
export const EFFORTS: ReadonlyArray<string> = ["minimal", "low", "medium", "high", "xhigh", "max"]

/** An agy model id as its family and the effort it ends in: `gemini-4-neon-high` is gemini-4-neon, high. */
export interface IdSplit {
  readonly family: string
  /** The effort agy offers this id at; none when the id carries none. */
  readonly effort: Option.Option<string>
}

/** The one split of an agy model id, used both ways: a listed id into a model and its variant, a variant back to the id. */
export const agyIdSplit = (agyModel: string): IdSplit => {
  const effort = Option.fromNullishOr(EFFORT.exec(agyModel))
  return {
    family: Option.getOrElse(Option.flatMap(effort, (match) => Option.fromUndefinedOr(match[1])), () => agyModel),
    effort: Option.flatMap(effort, (match) => Option.fromUndefinedOr(match[2])),
  }
}

/** The step's model for the id agy reports it runs on: `gemini-4-neon-high` is gemini-4-neon, variant high. */
export const stepModelOf = (agyModel: string): StepModel => {
  const split = agyIdSplit(agyModel)
  return {
    providerID: AGY_PROVIDER,
    id: split.family,
    ...Option.match(split.effort, { onNone: () => ({}), onSome: (effort) => ({ variant: effort }) }),
    ...Option.match(catalogued(split.family), { onNone: () => ({}), onSome: (entry) => ({ name: entry.name, contextLimit: entry.contextLimit, pricedAs: entry.pricedAs }) }),
  }
}

/**
 * The step's usage from the tokens agy reported. agy's input counts the prompt whole, its cached part included (as
 * Gemini's prompt count does); the host's input is the part not read from or written to the cache. A cost only when
 * agy gave one; else the host prices the step.
 */
export const stepUsageOf = (tokens: Tokens, cost: Option.Option<number>): StepUsage => ({
  inputTokens: Math.max(tokens.input - tokens.cacheRead - tokens.cacheWrite, 0),
  outputTokens: tokens.output,
  reasoningTokens: tokens.thought,
  cacheReadTokens: tokens.cacheRead,
  cacheWriteTokens: tokens.cacheWrite,
  ...Option.match(cost, { onNone: () => ({}), onSome: (spent) => ({ cost: spent }) }),
})
