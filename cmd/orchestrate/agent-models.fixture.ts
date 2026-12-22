// A simulated host whose agents the owner's config runs on models by full id or family, over a catalog of Opus models:
// what the family law (orchestrate-family.sim.test.ts) and the effort law (orchestrate-effort.sim.test.ts) start on.
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import { Plugin } from "@opencode/plugin/effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Array as Arr, Effect, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"
import { stepFor } from "./models.fixture.ts"

const WORK = "/scratch/project"
/** The orchestrate plugin's fixed clock: a Wednesday afternoon, so nothing holds a start. */
const PIN = "2026-11-04T15:00:00Z"
export const ROLES = ["planner", "implementor", "verifier", "worker"]
export const FAMILY = "claude-opus"

/** A catalog entry with the status the real catalog gives one, which the world passes on as it is. */
export interface Entry extends World.CatalogModel {
  readonly status?: string
}

export const offered = (id: string, fields: Partial<Entry> = {}): Entry => ({
  providerID: "anthropic",
  id,
  modelID: id,
  limit: { context: 128_000 },
  cost: [],
  variants: [{ id: "medium" }, { id: "high" }],
  ...fields,
})
const opus = (id: string, released: string, fields: Partial<Entry> = {}) =>
  offered(id, { family: FAMILY, time: { released: Date.parse(released) }, ...fields })

/** The root's model: of another provider and family, so a start on it would show. */
export const ROOT = offered("root-model", { providerID: "simulation", family: "sim" })
export const A = opus("claude-opus-5-5", "2026-10-01")
export const B = opus("claude-opus-5-6", "2026-10-20")
export const B_FAST = opus("claude-opus-5-6-fast", "2026-10-25", { modelID: B.id })
export const C = opus("claude-opus-5-9", "2026-10-30", { status: "deprecated" })
export const SONNET = opus("claude-sonnet-6", "2026-11-01", { family: "claude-sonnet" })
export const CATALOG = [ROOT, A, B, B_FAST, C, SONNET]

/** Opus D, newer than every other, which the catalog has as a model of no family until `release`. */
export const unreleased = () => {
  let family = "unreleased"
  return {
    model: {
      ...opus("claude-opus-6", "2026-11-03"),
      get family() {
        return family
      },
    },
    release: () => {
      family = FAMILY
    },
  }
}

/** The owner's config: each agent's model, a full id or a family, at a variant or none. */
const configured = (models: Readonly<Record<string, World.ModelRef>>) =>
  Plugin.define({
    id: "fixture.agent-models",
    effect: (ctx) =>
      ctx.agent.transform((editor) => {
        for (const [id, ref] of Object.entries(models))
          editor.update(id, (agent) => {
            agent.mode = "subagent"
            const named = { providerID: Provider.ID.make(ref.providerID), id: Model.ID.make(ref.id) }
            agent.model = Option.match(Option.fromUndefinedOr(ref.variant), {
              onNone: () => named,
              onSome: (variant) => ({ ...named, variant: Model.VariantID.make(variant) }),
            })
          })
      }),
  })

export const everyRole = (ref: World.ModelRef) => Object.fromEntries(ROLES.map((role) => [role, ref]))

/** A world whose agents run on `models`; `start` makes one subagent call from its root and runs it to rest. */
export const boot = (seed: number, catalog: ReadonlyArray<World.CatalogModel>, models: Readonly<Record<string, World.ModelRef>>) =>
  Effect.gen(function* () {
    const seen: Array<{ readonly text: string; readonly model: World.ModelRef }> = []
    const lines: Array<CallLine> = []
    const world = World.make({
      seed,
      start: Date.parse(PIN),
      script: (request) => {
        if (request.kind !== "title") seen.push({ text: request.text, model: request.model })
        return World.say("Done.")
      },
      models: catalog,
      model: { providerID: ROOT.providerID, id: ROOT.id },
      subagentDepth: 2,
    })
    yield* world.load(Plugins.orchestrate({ lines }), { directory: WORK, options: { now: PIN } })
    yield* world.load(configured(models), { directory: WORK })
    const root = yield* world.session(WORK)
    let calls = 0
    const start = (agent: string, input: { readonly model?: string; readonly sessionID?: string; readonly description?: string; readonly mechanical?: boolean } = {}) =>
      Effect.gen(function* () {
        calls += 1
        const brief = `Brief number ${calls}.`
        const answer = yield* world.tool(root, "subagent", { agent, ...stepFor(agent, "export"), description: "Fix the export", prompt: brief, ...input })
        yield* world.advance(60_000)
        // The latest request that carries this brief: its child's.
        const ran = Option.map(Arr.findLast(seen, (each) => each.text.includes(brief)), (each) => each.model)
        const child = [...world.sessions.values()].filter((session) => Option.contains(session.parentID, root)).at(-1)?.id ?? ""
        return { answer, ran, child }
      })
    return { start, lines }
  })

export const at = (model: World.CatalogModel, variant: string) => Option.some({ providerID: model.providerID, id: model.id, variant })
