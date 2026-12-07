// What agy offers, as the host's catalogue writes models: the provider "antigravity" the acp-agent
// plugin contributes, its models and their variants (`antigravity/gemini-4-carbon#high`), and the way
// back from a name a caller wrote to the one agy id it runs. The split of an agy id into family and
// effort is step.ts `agyIdSplit`, the same one a step's model is read with.
import type { Model } from "@opencode/schema/model"
import type { Provider } from "@opencode/schema/provider"
import { Option, Schema } from "effect"
import { agyIdSplit, AGY_PROVIDER, catalogued, EFFORTS } from "../step.ts"
import { START_SETTING } from "./session-package.ts"

// At run time a plugin reaches only `effect` and `@opencode/plugin`; the host's ids are branded here as the host
// brands them (mods/model-next/opencode/sessions.ts does the same).
const ProviderID = Schema.String.pipe(Schema.brand("Provider.ID"))
const ModelID = Schema.String.pipe(Schema.brand("Model.ID"))
const VariantID = Schema.String.pipe(Schema.brand("Model.VariantID"))

/** What the plugin tells the models tool of agy: the provider's name names the agent a start needs. */
export const AGY_PROVIDER_NAME = 'Antigravity — subagent agent "agy"'

/**
 * The package agy's models carry: session-package.ts, on disk beside the plugin, by its file URL. A provider entry's
 * package is what the host loads a model from, and one it cannot find on disk it installs from npm under that name
 * (the public package "antigravity" is someone else's), so the entry names this file: a session on an agy model loads
 * it, and it refuses with the call that runs the model.
 */
export const AGY_PACKAGE = new URL("./session-package.ts", import.meta.url).href

/** One family agy offers: its model id, the efforts agy lists for it, and the effort a start naming none runs. */
export interface Family {
  readonly id: string
  /** The efforts agy offers for this family, highest first; empty when agy lists the family with none. */
  readonly efforts: ReadonlyArray<string>
  /** The effort a start naming no variant runs: none when agy lists the family's plain id (which it runs). */
  readonly byDefault: Option.Option<string>
  /** The agy ids of this family, as agy lists them. */
  readonly ids: ReadonlyArray<string>
}

/** The strongest effort of those given: the default a start naming none runs. */
const strongest = (efforts: ReadonlyArray<string>): Option.Option<string> => {
  const known = EFFORTS.filter((effort) => efforts.includes(effort))
  return Option.fromUndefinedOr(known[known.length - 1])
}

/** The efforts of one family, as agy lists them; highest first. */
const effortsAmong = (family: string, offered: ReadonlyArray<string>): ReadonlyArray<string> => {
  const efforts = offered.filter((id) => agyIdSplit(id).family === family).flatMap((id) => Option.toArray(agyIdSplit(id).effort))
  return [...new Set(efforts)].sort((left, right) => EFFORTS.indexOf(right) - EFFORTS.indexOf(left))
}

/** agy's ids as families: a family is an id without its effort suffix, its efforts are the suffixes agy lists for it. */
export const familiesOf = (offered: ReadonlyArray<string>): ReadonlyArray<Family> => {
  const familyIds = [...new Set(offered.map((id) => agyIdSplit(id).family))]
  return familyIds.map((family) => {
    const ids = offered.filter((id) => agyIdSplit(id).family === family)
    const efforts = effortsAmong(family, offered)
    // An id agy lists with no effort is one it runs as it is: a start naming none runs that id, not an effort of it.
    const plain = ids.some((id) => Option.isNone(agyIdSplit(id).effort))
    return { id: family, efforts, ids, byDefault: Option.filter(strongest(efforts), () => !plain) }
  })
}

/** The model name the tool shows: its catalogue name when the host has one, and the agent and default it needs. */
export const nameOf = (family: Family): string => {
  const base = Option.match(catalogued(family.id), { onNone: () => family.id, onSome: (entry) => entry.name })
  if (family.efforts.length === 0) return `${base} (agy)`
  const efforts = Option.match(family.byDefault, { onNone: () => "; pick an effort", onSome: (effort) => `; no effort = ${effort}` })
  return `${base} (agy${efforts})`
}

/** An agy model as a caller may write it: bare, or under the agent's or the provider's prefix (`agy/…`, `external/agy/…`, `antigravity/…`). */
export const agyModelOf = (named: string): string => named.trim().replace(/^(?:external\/)?agy\//, "").replace(/^antigravity\//, "")

/** What a named model resolves to: the agy id agy runs, or the words a start is refused with. */
export const Resolution = Schema.TaggedUnion({
  Model: { id: Schema.String },
  Refused: { message: Schema.String },
})
export type Resolution = typeof Resolution.Type

const ran = (id: string): Resolution => Resolution.cases.Model.make({ id })

const refusedList = (named: string, offered: ReadonlyArray<string>): Resolution =>
  Resolution.cases.Refused.make({ message: `agy offers no model "${named}". It offers: ${offered.join(", ")}.` })

/** The efforts a refusal names: the ones agy offers, or the fact that it lists the family with none. */
const effortsWords = (efforts: ReadonlyArray<string>): string =>
  Option.match(Option.liftPredicate(efforts, (all) => all.length > 0), { onNone: () => "none (agy lists the model with no effort)", onSome: (all) => all.join(", ") })

/** One family, as a caller's name may give it: the family's own id, and the effort it asked for when it named one. */
const resolveFamily = (family: string, effort: Option.Option<string>, offered: ReadonlyArray<string>): Resolution => {
  const ids = offered.filter((id) => agyIdSplit(id).family === family)
  if (ids.length === 0) return refusedList(family, offered)
  return Option.match(effort, {
    onSome: (wanted) =>
      Option.match(
        Option.fromUndefinedOr(ids.find((id) => Option.contains(agyIdSplit(id).effort, wanted))),
        { onNone: () => Resolution.cases.Refused.make({ message: `agy offers no "${family}#${wanted}". Its efforts: ${effortsWords(effortsAmong(family, offered))}.` }), onSome: (id) => ran(id) },
      ),
    onNone: () =>
      Option.match(Option.fromUndefinedOr(ids.find((id) => Option.isNone(agyIdSplit(id).effort))), {
        onSome: (id) => ran(id),
        // No plain id: a start naming none runs the highest effort agy offers for the family.
        onNone: () =>
          Option.match(strongest(effortsAmong(family, offered)), {
            onNone: () => refusedList(family, offered),
            onSome: (best) => Option.match(Option.fromUndefinedOr(ids.find((id) => Option.contains(agyIdSplit(id).effort, best))), { onNone: () => refusedList(family, offered), onSome: (id) => ran(id) }),
          }),
      }),
  })
}

/**
 * The agy id a caller's model names: `family` (`gemini-4-carbon`, its default effort), `family#effort`
 * (`gemini-4-carbon#high`) or an id agy lists whole (`gemini-4-carbon-high`). A family with no variant runs the
 * highest effort agy offers (or the plain id when agy lists one); a variant the family does not offer is refused with
 * the efforts it does.
 */
export const resolveNamed = (named: string, offered: ReadonlyArray<string>): Resolution => {
  if (offered.includes(named)) return ran(named)
  const bare = agyModelOf(named)
  if (bare !== named) return resolveNamed(bare, offered)
  const hash = named.indexOf("#")
  if (hash === -1) return resolveFamily(named, Option.none(), offered)
  return resolveFamily(named.slice(0, hash), Option.fromUndefinedOr(named.slice(hash + 1)), offered)
}

/** A model's prices and limits as the host's catalogue has the model it is priced as; none when that model is not here. */
export type Priced = (providerID: string, modelID: string) => Option.Option<Model.Info>

/** agy's models as the host's catalogue takes them: one model per family, its efforts as the model's variants. */
export const modelsOf = (families: ReadonlyArray<Family>, priced: Priced): ReadonlyArray<Model.Info> =>
  families.map((family): Model.Info => {
    const catalogue = catalogued(family.id)
    const as = Option.flatMap(catalogue, (entry) => priced(entry.pricedAs.providerID, entry.pricedAs.modelID))
    const context = Option.getOrElse(Option.map(catalogue, (entry) => entry.contextLimit), () => Option.getOrElse(Option.map(as, (model) => model.limit.context), () => 200_000))
    return {
      id: ModelID.make(family.id),
      modelID: ModelID.make(family.id),
      providerID: ProviderID.make(AGY_PROVIDER),
      name: nameOf(family),
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      // Each carries the start the session package's refusal names: the family, or the family and its effort.
      settings: { [START_SETTING]: `${AGY_PROVIDER}/${family.id}` },
      variants: family.efforts.map((effort) => ({ id: VariantID.make(effort), settings: { [START_SETTING]: `${AGY_PROVIDER}/${family.id}#${effort}` } })),
      time: { released: 0 },
      cost: Option.getOrElse(Option.map(as, (model) => model.cost), () => []),
      status: "active",
      enabled: true,
      limit: { context, output: Option.getOrElse(Option.map(as, (model) => model.limit.output), () => 32_000) },
    }
  })

/** The provider the plugin contributes: its models are the ones agy lists now. */
export const providerOf = (offered: ReadonlyArray<string>, priced: Priced) => ({
  info: {
    id: ProviderID.make(AGY_PROVIDER),
    name: AGY_PROVIDER_NAME,
    activation: "enabled",
    package: AGY_PACKAGE,
  } satisfies Provider.Info,
  models: modelsOf(familiesOf(offered), priced),
})
