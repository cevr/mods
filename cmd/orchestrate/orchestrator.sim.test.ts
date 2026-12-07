// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The orchestrator agent on the simulated host (sim/world.ts): the real orchestrate plugin (sim/plugins.ts) defines
// it from build, hides build, makes it the default a new session opens with, moves a root session still on build to
// it at its next prompt, and puts its section after build's prompt in its own requests only. A later plugin's
// override of the agent still wins; the config's `default_agent` naming build no longer does (build is hidden).
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Option } from "effect"
import { WINDOW } from "@dotfiles/opencode-orchestrate/compaction"
import { definitions, ORCHESTRATOR, orchestrator, ROLES } from "@dotfiles/opencode-orchestrate/role"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orchestrator.sim.test.ts")

const WORK = "/scratch/project"
/** A Wednesday afternoon: no Sabbath rest holds a request. */
const PIN = "2026-11-04T15:00:00Z"
/** The skill's rule the section carries word for word. */
const RULE = "**Never block on the shell.**"
/** The root's rules the section carries in full: a unit's steps, the Done line, the spec unit. */
const RULES = ["## A unit", "**Done** = the law red before and green after", "**spec unit**", "**At most four lanes**", "**Reserved**"]
/** How many times a request's system carries the orchestrator's section: one, never two. */
const sections = (request: World.Request) => request.system.split(orchestrator.section).length - 1

/** A world with the orchestrate plugin loaded, recording each request the model gets. */
const boot = Effect.fn("Orchestrator.boot")(function* (
  seed: number,
  { checkpoint, ...host }: { readonly defaultAgent?: string; readonly checkpoint?: Readonly<Record<string, "summary" | "derived">> } = {},
  after: ReadonlyArray<Plugin.Plugin> = [],
) {
  const requests: Array<World.Request> = []
  const world = World.make({
    seed,
    start: Date.parse(PIN),
    ...host,
    script: (request) => {
      requests.push(request)
      return World.say("done")
    },
  })
  yield* world.load(Plugins.orchestrate(), { directory: WORK, options: { now: PIN, ...checkpoint && { checkpoint } } })
  for (const plugin of after) yield* world.load(plugin, { directory: WORK })
  const idle = (sessionID: string) => Option.exists(Option.fromNullishOr(world.sessions.get(sessionID)), (session) => !session.running && session.inbox.length === 0)
  /** One prompt to `sessionID`, answered: the requests it made (a child's report also wakes its parent, which is not it). */
  const turn = Effect.fn("Orchestrator.turn")(function* (sessionID: string) {
    const from = requests.length
    yield* world.prompt(sessionID, "hello")
    yield* world.until(() => idle(sessionID), 60_000)
    return requests.slice(from).filter((request) => request.sessionID === sessionID)
  })
  const agent = (id: string) => world.agents(WORK).find((candidate) => candidate.id === id)
  return { world, requests, turn, agent }
})

seeded("the orchestrator is a primary agent, the default, with build's permissions and the 400k window", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed)
    const agents = run.world.agents(WORK)
    const first = agents[0]
    expect(String(first?.id)).toBe(ORCHESTRATOR)
    expect(first?.mode).toBe("primary")
    expect(first?.hidden).toBe(false)
    expect(first?.description).toBe(orchestrator.description)
    expect(first?.request.settings["compactionWindow"]).toBe(WINDOW)
    expect(WINDOW).toBe(400_000)
    const build = yield* Effect.fromOption(Option.fromNullishOr(run.agent("build")))
    expect(first?.permissions).toEqual(build.permissions)
    expect(first?.system).toBe(build.system)
    // Build stays defined, hidden: the orchestrator is the only primary agent the picker and Tab offer.
    expect(build.hidden).toBe(true)
    expect(agents.filter((agent) => agent.mode !== "subagent" && !agent.hidden).map((agent) => String(agent.id))).toEqual([ORCHESTRATOR])
    // The roles stay as their definitions make them.
    for (const role of ROLES) {
      const defined = run.agent(role)
      expect([role, defined?.mode, defined?.description, defined?.system]).toEqual([role, "subagent", definitions[role].description, definitions[role].system])
    }
  }),
)

seeded("a new session runs as the orchestrator with its section after build's prompt, its summary request too when its checkpoint is named summary; a subagent and a build session get none", ({ seed, expect }) =>
  Effect.gen(function* () {
    // By default the orchestrator's compaction is the view of its log and asks the model nothing; named summary, it asks.
    const run = yield* boot(seed, { checkpoint: { [ORCHESTRATOR]: "summary" } })
    const root = yield* run.world.session(WORK)
    const asked = yield* run.turn(root)
    expect(asked.map((request) => [request.kind, request.agent])).toContainEqual(["primary", ORCHESTRATOR])
    for (const request of asked.filter((request) => request.kind === "primary")) {
      expect(sections(request)).toBe(1)
      expect(request.system).toContain(RULE)
    }
    // The summary request carries the same section, once, so it keeps the turn's cached prefix.
    const from = run.requests.length
    yield* run.world.compact(root)
    yield* run.world.until(() => run.requests.slice(from).some((request) => request.kind === "compaction"), 60_000)
    const summary = yield* Effect.fromOption(Option.fromNullishOr(run.requests.slice(from).find((request) => request.kind === "compaction")))
    expect([summary.agent, sections(summary)]).toEqual([ORCHESTRATOR, 1])
    // And so does each turn's request after the compaction.
    const after = (yield* run.turn(root)).filter((request) => request.kind === "primary")
    expect(after.length).toBeGreaterThan(0)
    for (const request of after) expect([request.agent, sections(request)]).toEqual([ORCHESTRATOR, 1])

    const child = yield* run.world.session(WORK, { parentID: root, agent: "implementor" })
    const childAsked = yield* run.turn(child)
    expect(childAsked.length).toBeGreaterThan(0)
    for (const request of childAsked) {
      expect(request.agent).toBe("implementor")
      expect(request.system).not.toContain(RULE)
    }
  }),
)

/** A model the session picked that no agent names: a move of agent must keep it. */
const PICKED = { providerID: "sim", id: "sim-model", variant: "low" }

seeded("a root session on build (one made before the orchestrator) answers its next prompt as the orchestrator, on its own model; a child on a role keeps it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed)
    const open = yield* run.world.session(WORK, { agent: "build", model: PICKED })
    const asked = yield* run.turn(open)
    const primary = asked.filter((request) => request.kind === "primary")
    expect(primary.length).toBeGreaterThan(0)
    for (const request of primary) {
      expect([request.agent, sections(request)]).toEqual([ORCHESTRATOR, 1])
      expect(request.model).toEqual(PICKED)
    }
    // The move is recorded: the session shows the orchestrator from then on, still on its model.
    const info = run.world.sessions.get(open)
    expect([info?.agent, info?.model]).toEqual([ORCHESTRATOR, Option.some(PICKED)])
    // A child is never moved, not even one on build.
    const child = yield* run.world.session(WORK, { parentID: open, agent: "build" })
    const childAsked = yield* run.turn(child)
    expect(childAsked.length).toBeGreaterThan(0)
    for (const request of childAsked) expect([request.agent, request.system.includes(RULE)]).toEqual(["build", false])
  }),
)

seeded("the config's default_agent naming build is not honoured: build is hidden, so a new session opens on the orchestrator", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, { defaultAgent: "build" })
    expect(String(run.world.agents(WORK)[0]?.id)).toBe(ORCHESTRATOR)
    const root = yield* run.world.session(WORK)
    const asked = yield* run.turn(root)
    expect(asked.length).toBeGreaterThan(0)
    for (const request of asked.filter((request) => request.kind === "primary")) expect([request.agent, sections(request)]).toEqual([ORCHESTRATOR, 1])
  }),
)

/** A later definition of the orchestrator, as an agent file in the owner's config makes one. */
const override = Plugin.define({
  id: "fixture.orchestrator-file",
  effect: (ctx) =>
    ctx.agent.transform((editor) =>
      editor.update(ORCHESTRATOR, (agent) => {
        agent.description = "the owner's orchestrator"
        agent.permissions.push({ action: "webfetch", resource: "*", effect: "deny" })
      }),
    ),
})

seeded("an agent defined after the plugin overrides the orchestrator's fields, and it stays the default", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, {}, [override])
    const first = run.world.agents(WORK)[0]
    expect(String(first?.id)).toBe(ORCHESTRATOR)
    expect(first?.description).toBe("the owner's orchestrator")
    expect(first?.permissions.at(-1)).toEqual({ action: "webfetch", resource: "*", effect: "deny" })
    const root = yield* run.world.session(WORK)
    const asked = yield* run.turn(root)
    expect(asked.some((request) => request.agent === ORCHESTRATOR && request.system.includes(RULE))).toBe(true)
  }),
)

seeded("the section is the root's rules whole: a unit's steps and its Done line, the no-block rule once, and no skill to load", ({ expect }) =>
  Effect.sync(() => {
    for (const rule of RULES) expect([rule, orchestrator.section.includes(rule)]).toEqual([rule, true])
    expect(orchestrator.section.split(RULE).length - 1).toBe(1)
    expect(orchestrator.section).not.toMatch(/load the `?orchestrate`? skill/i)
    expect(orchestrator.section).not.toContain("SKILL.md")
  }),
)

/** A model that does what its system prompt says first: it loads each skill the prompt tells it to load, then reads its run's status. */
const obedient = (calls: Array<string>): World.Script => (request) => {
  if (request.kind !== "primary") return World.say("done")
  const load = /Load the `([\w-]+)` skill/.exec(request.system)
  if (load && !request.text.includes("call_skill")) {
    calls.push("skill")
    return World.call("call_skill", "skill", { name: load[1]! })
  }
  if (!request.text.includes("call_status")) {
    calls.push("orchestrate")
    return World.call("call_status", "orchestrate", { action: "status" })
  }
  return World.say("done")
}

seeded("a new session on the orchestrator makes no skill call before its first orchestrate call", ({ seed, expect }) =>
  Effect.gen(function* () {
    const calls: Array<string> = []
    const world = World.make({ seed, start: Date.parse(PIN), script: obedient(calls) })
    yield* world.load(Plugins.orchestrate(), { directory: WORK, options: { now: PIN } })
    const root = yield* world.session(WORK)
    yield* world.prompt(root, "run the plan")
    yield* world.until(() => calls.includes("orchestrate"), 60_000)
    expect(calls.slice(0, calls.indexOf("orchestrate") + 1)).toEqual(["orchestrate"])
  }),
)
