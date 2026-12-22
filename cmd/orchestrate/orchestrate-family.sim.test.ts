// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A role configured by a model family runs on the family's newest model, on the simulated host (sim/world.ts), each
// test at 20 seeds. The owner (2026-12-21), after a new Opus had three hosts' configs edited by hand: "we already
// made it so that opus always uses the latest, right, in our pool configuration." The owner's config is a plugin that
// sets each agent's model, as the fork's config does; the catalog is the world's, whose entries a test may release.
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import { Plugin } from "@opencode/plugin/effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Array as Arr, Effect, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { below, generator } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orchestrate-family.sim.test.ts")

const WORK = "/scratch/project"
/** The orchestrate plugin's fixed clock: a Wednesday afternoon, so nothing holds a start. */
const PIN = "2026-11-04T15:00:00Z"
const ROLES = ["planner", "implementor", "verifier", "worker"]
const FAMILY = "claude-opus"

/** A catalog entry with the status the real catalog gives one, which the world passes on as it is. */
interface Entry extends World.CatalogModel {
  readonly status?: string
}

const offered = (id: string, fields: Partial<Entry> = {}): Entry => ({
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
const ROOT = offered("root-model", { providerID: "simulation", family: "sim" })
const A = opus("claude-opus-5-5", "2026-10-01")
const B = opus("claude-opus-5-6", "2026-10-20")
const B_FAST = opus("claude-opus-5-6-fast", "2026-10-25", { modelID: B.id })
const C = opus("claude-opus-5-9", "2026-10-30", { status: "deprecated" })
const SONNET = opus("claude-sonnet-6", "2026-11-01", { family: "claude-sonnet" })
const CATALOG = [ROOT, A, B, B_FAST, C, SONNET]

/** Opus D, newer than every other, which the catalog has as a model of no family until `release`. */
const unreleased = () => {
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

const everyRole = (ref: World.ModelRef) => Object.fromEntries(ROLES.map((role) => [role, ref]))

/** A world whose agents run on `models`; `start` makes one subagent call from its root and runs it to rest. */
const boot = (seed: number, catalog: ReadonlyArray<World.CatalogModel>, models: Readonly<Record<string, World.ModelRef>>) =>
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
    return { start, lines }
  })

const at = (model: World.CatalogModel, variant: string) => Option.some({ providerID: model.providerID, id: model.id, variant })

seeded("a role configured by family starts on its newest at the configured effort; a session it started stays on its model", ({ seed, expect }) =>
  Effect.gen(function* () {
    for (const role of ROLES) {
      const next = unreleased()
      const { start } = yield* boot(seed, [...CATALOG, next.model], everyRole({ providerID: "anthropic", id: FAMILY, variant: "high" }))
      const first = yield* start(role)
      expect([role, first.ran]).toEqual([role, at(B, "high")])
      next.release()
      const second = yield* start(role)
      expect([role, second.ran]).toEqual([role, at(next.model, "high")])
      const round = yield* start(role, { sessionID: first.child })
      expect([role, round.ran]).toEqual([role, at(B, "high")])
    }
  }),
)

seeded("a family configured with no effort runs a role at the role's own", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { start } = yield* boot(seed, CATALOG, everyRole({ providerID: "anthropic", id: FAMILY }))
    for (const role of ["implementor", "verifier"]) expect([role, (yield* start(role)).ran]).toEqual([role, at(B, "medium")])
    for (const role of ["planner", "worker"]) expect([role, (yield* start(role)).ran]).toMatchObject([role, Option.some({ id: B.id })])
  }),
)

seeded("a session continued as another agent configured by family stays on its model", ({ seed, expect }) =>
  Effect.gen(function* () {
    const next = unreleased()
    const { start } = yield* boot(seed, [...CATALOG, next.model], everyRole({ providerID: "anthropic", id: FAMILY }))
    for (const [from, to] of [["planner", "implementor"], ["implementor", "planner"]] as const) {
      const first = yield* start(from, { model: `anthropic/${A.id}` })
      const round = yield* start(to, { sessionID: first.child })
      expect([to, round.answer.error, round.ran]).toMatchObject([to, false, Option.some({ id: A.id })])
    }
  }),
)

seeded("a role configured with a full id runs on that id whatever is newer, and an explicit model on the call wins", ({ seed, expect }) =>
  Effect.gen(function* () {
    const full = yield* boot(seed, CATALOG, everyRole({ providerID: "anthropic", id: A.id }))
    const family = yield* boot(seed, CATALOG, everyRole({ providerID: "anthropic", id: FAMILY }))
    for (const role of ROLES) {
      expect([role, (yield* full.start(role)).ran]).toMatchObject([role, Option.some({ providerID: "anthropic", id: A.id })])
      expect([role, (yield* full.start(role, { model: `anthropic/${B.id}#high` })).ran]).toEqual([role, at(B, "high")])
      expect([role, (yield* family.start(role, { model: `anthropic/${A.id}#high` })).ran]).toEqual([role, at(A, "high")])
    }
  }),
)

seeded("a family with nothing offered refuses the start, naming the family and the provider, and starts no child", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { start, lines } = yield* boot(seed, [ROOT, SONNET, C, B_FAST], everyRole({ providerID: "anthropic", id: FAMILY }))
    for (const role of ROLES) {
      const { answer, ran, child } = yield* start(role)
      expect([role, answer.error, ran, child]).toEqual([role, true, Option.none(), ""])
      expect(answer.output).toContain(`the ${role} is configured to run on the newest claude-opus model of provider anthropic`)
    }
    expect(lines.map((line) => line.kind)).toEqual(ROLES.map(() => "denied"))
  }),
)

/** Up to 8 models of two families, their releases (some equal, some missing), deprecated and mode flags drawn at random. */
const catalogOf = (random: ReturnType<typeof generator>): ReadonlyArray<Entry> =>
  Array.from({ length: below(random, 9) }, (_, index) => {
    const family = [FAMILY, "claude-sonnet"][below(random, 2)] ?? FAMILY
    const id = `${family}-${index}`
    const entry = offered(id, {
      family,
      status: Arr.getUnsafe(["deprecated", "active", "active", "active"], below(random, 4)),
      modelID: Arr.getUnsafe([`${family}-base`, id, id, id], below(random, 4)),
    })
    return Option.match(Option.liftPredicate(below(random, 6), (day) => day > 0), {
      onNone: () => entry,
      onSome: (day) => ({ ...entry, time: { released: Date.parse(`2026-10-0${day}`) } }),
    })
  })

/** The rule stated apart from the code: of the models that qualify, the one no other beats. */
const newestIn = (catalog: ReadonlyArray<Entry>) => {
  const fit = catalog.filter((each) => each.family === FAMILY && each.status !== "deprecated" && each.modelID === each.id)
  const releasedOf = (each: World.CatalogModel) => each.time?.released ?? 0
  return Arr.findFirst(fit, (each) => fit.every((other) => releasedOf(other) < releasedOf(each) || (releasedOf(other) === releasedOf(each) && other.id <= each.id)))
}

seeded("over generated catalogs a start runs on exactly the family's newest, or is refused when there is none", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(`family:${seed}`)
    for (let round = 0; round < 6; round += 1) {
      const catalog = catalogOf(random)
      const role = ROLES[below(random, ROLES.length)] ?? "worker"
      const { start } = yield* boot(seed, [ROOT, ...catalog], everyRole({ providerID: "anthropic", id: FAMILY }))
      const { answer, ran } = yield* start(role)
      const wanted = Option.map(newestIn(catalog), (each) => each.id)
      expect([catalog, role, Option.map(ran, (each) => each.id)]).toEqual([catalog, role, wanted])
      expect(answer.error).toBe(Option.isNone(wanted))
    }
  }),
)
