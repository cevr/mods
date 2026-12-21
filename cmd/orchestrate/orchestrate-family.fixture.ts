// The simulated host the family laws share (orchestrate-family.sim.test.ts, orchestrate-family-automation.sim.test.ts):
// a catalog with several models of the Opus family, a config that sets each agent's model as the fork's does, and the
// two ways a child starts, a subagent call and an automation's prompt.
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import { Plugin } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Array as Arr, Effect, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"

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
    const contexts: Array<Plugin.Context> = []
    yield* world.load(Plugin.define({ id: "fixture.automations", effect: (ctx) => Effect.sync(() => void contexts.push(ctx)) }), { directory: WORK })
    const root = yield* world.session(WORK)
    let calls = 0
    const start = (agent: string, input: { readonly model?: string; readonly sessionID?: string } = {}) =>
      Effect.gen(function* () {
        calls += 1
        const brief = `Brief number ${calls}.`
        const answer = yield* world.tool(root, "subagent", { agent, description: "Fix the export", prompt: brief, ...input })
        yield* world.advance(60_000)
        // The latest request that carries this brief: its child's.
        const ran = Option.map(Arr.findLast(seen, (each) => each.text.includes(brief)), (each) => each.model)
        const child = [...world.sessions.values()].filter((session) => Option.contains(session.parentID, root)).at(-1)?.id ?? ""
        return { answer, ran, child }
      })
    /**
     * What the fork's automation does for a prompt to a subagent (core automation.ts `promptTarget`): it creates the
     * child on the agent's configured model and prompts it, with no subagent tool call for a hook to read. With `child`,
     * a later prompt of that session.
     */
    const automate = (agent: string, child: Option.Option<string> = Option.none()) =>
      Effect.gen(function* () {
        calls += 1
        const brief = `Brief number ${calls}.`
        const ctx = Arr.getUnsafe(contexts, 0)
        const created = Effect.gen(function* () {
          const { data } = yield* ctx.agent.get({ agentID: Agent.ID.make(agent), location: { directory: AbsolutePath.make(WORK) } })
          const model = Option.match(Option.fromUndefinedOr(data.model), { onNone: () => ({}), onSome: (ref) => ({ model: ref }) })
          return yield* ctx.session.create({ parentID: Session.ID.make(root), agent: data.id, title: "A timed run", ...model })
        }).pipe(Effect.map((session) => session.id))
        const sessionID = yield* Option.match(child, { onNone: () => created, onSome: (id) => Effect.succeed(Session.ID.make(id)) }).pipe(Effect.orDie)
        yield* ctx.session.prompt({ sessionID, text: brief }).pipe(Effect.orDie)
        yield* world.advance(60_000)
        const ran = Option.map(Arr.findLast(seen, (each) => each.text.includes(brief)), (each) => each.model)
        const messages = Option.toArray(Option.fromUndefinedOr(world.sessions.get(sessionID))).flatMap((session) => session.messages)
        const errors = messages.filter((message) => message.type === "error").map((message) => message.message)
        return { ran, child: sessionID, errors }
      })
    return { start, automate, lines }
  })

export const at = (model: World.CatalogModel, variant: string) => Option.some({ providerID: model.providerID, id: model.id, variant })
