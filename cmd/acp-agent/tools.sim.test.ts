// An Antigravity worker starts one way: the host's subagent tool on agent "agy", a child session like any other's.
// With the acp-agent plugin loaded (beside orchestrate, whose agents are the kinds a session runs as), a session of
// every agent kind the location knows is offered no tool of the plugin's own: the retired `acp_agent` is gone.
import { Array as Arr, Effect, Layer, Option, Path } from "effect"
import { layer as doubles, makeSeen } from "@dotfiles/opencode-acp-agent/memory/doubles"
import * as Offers from "@dotfiles/opencode-acp-agent/offers"
import { Spool } from "@dotfiles/opencode-acp-agent/service"
import * as Plugins from "../../sim/plugins.ts"
import { simulationTest } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { make } from "./server.ts"

const WORK = "/scratch/work"
/** The plugin's contracts outside OpenCode, its memory doubles: no agy runs, and no spool is served. */
const externals = () =>
  Layer.unwrap(
    Effect.map(makeSeen, (seen) => {
      const base = doubles(seen, [])
      return Layer.mergeAll(base, Layer.succeed(Spool, Spool.of({ serve: () => Effect.void })), Offers.layer().pipe(Layer.provide(base)))
    }),
  )

/**
 * The world's context as a host without the external agent seam (`ctx.agent.external`) gives it: the world models no
 * seam, and the plugin registers agent "agy" only where one is.
 */
const seamless = <C extends { readonly agent: object }>(ctx: C): C => ({ ...ctx, agent: { ...ctx.agent } })

simulationTest(
  "no agent kind is offered an acp_agent tool: an agy worker starts through the subagent tool alone",
  Effect.gen(function* () {
    const offered = new Map<string, ReadonlyArray<string>>()
    const world = World.make({
      seed: 1,
      script: (request) => {
        if (request.kind === "primary") offered.set(request.agent, request.tools)
        return World.say("ok")
      },
    })
    yield* world.load(Plugins.orchestrate(), { directory: WORK })
    // The plugin finds its bridge with the platform's Path; the world's host gives plugins none, so it is the pure one.
    const plugin = make(externals)
    yield* world.load({ ...plugin, effect: (ctx) => plugin.effect(seamless(ctx)).pipe(Effect.provide(Path.layer)) }, { directory: WORK, options: { dir: "/scratch/acp", logins: "/scratch/logins" } })
    const kinds = world.agents(WORK).map((agent) => agent.id)
    yield* Effect.forEach(kinds, (agent) => Effect.flatMap(world.session(WORK, { agent }), (id) => world.prompt(id, "hello")), { discard: true })
    yield* world.advance(60_000)
    // Orchestrate's kinds all run (its orchestrator is the default; `build` it leaves unused).
    const missing = ["orchestrator", "implementor", "verifier", "worker"].filter((agent) => !offered.has(agent))
    if (missing.length > 0) return yield* Effect.die(`no request from ${missing.join(", ")} (of ${kinds.join(", ")})`)
    const withTool = [...offered].flatMap(([agent, tools]) => Arr.filter([agent], () => tools.includes("acp_agent")))
    if (withTool.length > 0) return yield* Effect.die(`acp_agent is offered to: ${withTool.join(", ")}`)
    if (!Option.exists(Option.fromUndefinedOr(offered.get("orchestrator")), (tools) => tools.includes("subagent"))) return yield* Effect.die("the orchestrator is not offered the subagent tool")
  }),
)
