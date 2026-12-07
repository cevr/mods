// What the models tool shows of agy and how a name comes back to an agy id: a family is a model, the efforts agy
// offers it are its variants, and the one split of an id (step.ts agyIdSplit) is used both ways.
import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/schema/model"
import { Option, Schema } from "effect"
import * as Models from "./models.ts"
import { agyIdSplit, EFFORTS } from "../step.ts"

/** A generated list: families with different effort sets, a family with none, and models the host's catalogue lacks. */
const OFFERED = [
  "gemini-4-carbon-high",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-minimal",
  "gemini-4-neon-low",
  "gemini-4-hydrogen-xhigh",
  "gemini-4-hydrogen-high",
  "gemini-fake",
  "claude-opus-5-5",
]

/** The host's google Neon, as an installed provider would have it. */
const neon: Model.Info = Schema.decodeUnknownSync(Model.Info)({
  id: "gemini-4-neon",
  modelID: "gemini-4-neon",
  providerID: "google",
  name: "Gemini 4 Neon",
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1 },
  cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 1_000_000, output: 65_536 },
})

const priced: Models.Priced = (providerID, modelID) => Option.filter(Option.some(neon), () => providerID === "google" && modelID === "gemini-4-neon")

describe("agy's models as the host's catalogue", () => {
  test("grouping: each family appears once, with exactly the efforts agy offers for it, highest first", () => {
    const families = Models.familiesOf(OFFERED)
    const grouped = families.map((family) => [family.id, family.efforts, Option.match(family.byDefault, { onNone: () => "none", onSome: (effort) => effort })])
    expect(grouped).toEqual([
      ["gemini-4-carbon", ["high", "medium", "minimal"], "high"],
      ["gemini-4-neon", ["low"], "low"],
      ["gemini-4-hydrogen", ["xhigh", "high"], "xhigh"],
      ["gemini-fake", [], "none"],
      ["claude-opus-5-5", [], "none"],
    ])
    // The efforts known to the host, as variants of the family: the split is step.ts's own.
    const models = Models.providerOf(OFFERED, priced).models
    expect(models.map((model) => [String(model.id), model.variants.map((variant) => String(variant.id))])).toEqual([
      ["gemini-4-carbon", ["high", "medium", "minimal"]],
      ["gemini-4-neon", ["low"]],
      ["gemini-4-hydrogen", ["xhigh", "high"]],
      ["gemini-fake", []],
      ["claude-opus-5-5", []],
    ])
    expect(models.every((model) => model.providerID === "antigravity")).toBe(true)
    expect(agyIdSplit("gemini-4-hydrogen-xhigh")).toEqual({ family: "gemini-4-hydrogen", effort: Option.some("xhigh") })
  })

  test("the provider says the agent a start needs, and each model its catalogue name, context and prices", () => {
    const provider = Models.providerOf(OFFERED, priced)
    expect(provider.info).toMatchObject({ id: "antigravity", activation: "enabled" })
    expect(provider.info.name).toContain('agent "agy"')
    const neonModel = provider.models.find((model) => model.id === "gemini-4-neon")
    expect([neonModel?.name, neonModel?.limit.context, neonModel?.limit.output, neonModel?.cost]).toEqual(["Gemini 4 Neon (agy; no effort = low)", 1_048_576, 65_536, neon.cost])
    // A model the host's catalogue lacks: its own name and the host's default window, priced by nothing.
    const carbon = provider.models.find((model) => model.id === "gemini-4-carbon")
    expect([carbon?.name, carbon?.limit.context, carbon?.cost]).toEqual(["Gemini 4 Carbon (agy; no effort = high)", 1_048_576, []])
    const fake = provider.models.find((model) => model.id === "gemini-fake")
    expect([fake?.name, fake?.limit.context]).toEqual(["gemini-fake (agy)", 200_000])
  })

  test("round trip: every model#variant the tool lists names exactly one agy id, and every id agy lists is reachable", () => {
    const families = Models.familiesOf(OFFERED)
    const starts = families.flatMap((family) => {
      const efforts = Option.match(Option.liftPredicate(family.efforts, (all) => all.length > 0), {
        onNone: () => [Option.none<string>()],
        onSome: (all) => all.map((effort) => Option.some(effort)),
      })
      return efforts.map((effort) => ({ named: Option.match(effort, { onNone: () => family.id, onSome: (one) => `${family.id}#${one}` }) }))
    })
    const resolved = starts.map(({ named }) => Models.resolveNamed(named, OFFERED))
    expect(resolved.every((resolution) => resolution._tag === "Model")).toBe(true)
    const ids = resolved.flatMap((resolution) => {
      if (resolution._tag !== "Model") return []
      return [resolution.id]
    })
    expect(ids).toEqual(OFFERED)
    expect(new Set(ids).size).toBe(ids.length)
  })

  test("a family named with no effort runs the highest agy offers; a plain id agy lists runs itself", () => {
    const model = Models.Resolution.cases.Model
    expect(Models.resolveNamed("gemini-4-carbon", OFFERED)).toEqual(model.make({ id: "gemini-4-carbon-high" }))
    expect(Models.resolveNamed("gemini-4-neon", OFFERED)).toEqual(model.make({ id: "gemini-4-neon-low" }))
    expect(Models.resolveNamed("gemini-fake", OFFERED)).toEqual(model.make({ id: "gemini-fake" }))
    // The order is the host's efforts, not the order agy printed them.
    expect(EFFORTS.indexOf("xhigh")).toBeGreaterThan(EFFORTS.indexOf("high"))
  })

  test("the old forms keep working: an id agy lists whole, bare or under agy's prefixes", () => {
    const model = Models.Resolution.cases.Model
    expect(Models.resolveNamed("gemini-4-carbon-high", OFFERED)).toEqual(model.make({ id: "gemini-4-carbon-high" }))
    expect(Models.resolveNamed("antigravity/gemini-4-carbon-high", OFFERED)).toEqual(model.make({ id: "gemini-4-carbon-high" }))
  })

  test("a variant agy does not offer is refused with the efforts it does; an unknown model with agy's list", () => {
    const refused = Models.Resolution.cases.Refused
    expect(Models.resolveNamed("gemini-4-carbon#ultra", OFFERED)).toEqual(refused.make({ message: 'agy offers no "gemini-4-carbon#ultra". Its efforts: high, medium, minimal.' }))
    expect(Models.resolveNamed("gemini-fake#high", OFFERED)).toEqual(refused.make({ message: 'agy offers no "gemini-fake#high". Its efforts: none (agy lists the model with no effort).' }))
    expect(Models.resolveNamed("gemini-9-nope", OFFERED)).toEqual(refused.make({ message: `agy offers no model "gemini-9-nope". It offers: ${OFFERED.join(", ")}.` }))
  })
})
