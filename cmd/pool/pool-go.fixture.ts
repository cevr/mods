// The setup pool-go.sim.test.ts and pool-go-meters.sim.test.ts share, split so each file keeps its CPU budget.
import { Effect, Match, Option, Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"

export const decode = Schema.decodeUnknownSync(Pace)
/** When a held launch asks again; an admitted one never does. */
export const retryOf = (pace: typeof Pace.Type) => Match.value(pace).pipe(Match.when({ ok: false }, (held) => Option.some<number>(held.retryAt)), Match.orElse(() => Option.none<number>()))
export const DIRECTORY = "/scratch/go"
export const POOL = "dotfiles-opencode.pool"
export const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
export const KEY = "sim-go-key"
export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export const goWorld = (seed: number) => Effect.gen(function* () {
  const backend = Go.make()
  backend.accounts.set(KEY, {
    rolling: Go.meter(99, World.START + 20 * MINUTE),
    weekly: Go.meter(10, World.START + 4 * DAY),
    monthly: Go.meter(5, World.START + 25 * DAY),
  })
  const sent: Array<number> = []
  const refuse = { next: false }
  const world = World.make({
    seed, model: MODEL, latency: [1, 10], script: () => World.say("done"),
    provider: { id: "opencode-go", baseURL: "http://127.0.0.1:11", handle: () => Effect.sync(() => {
      sent.push(world.now())
      if (refuse.next) return Response.json({ type: "error", error: { type: "rate_limit_error", message: "Go limit reached" } }, { status: 429, headers: { "retry-after": "600" } })
      return new Response("data: {\"type\":\"message_stop\"}\n\n")
    }) },
    integrations: { "opencode-go": [{ id: "cred_go", label: "Go", access: KEY, refresh: "", expires: World.START + 30 * DAY, method: "key" }] },
  })
  const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
  yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
    directory: DIRECTORY,
    options: { providers: {}, paced: { "opencode-go": "opencode-go" }, sweepMinutes: 0, resets: false,
      usageURLs: { "opencode-go": Go.USAGE_URL }, limitsFile: "/nonexistent/sim/limits.json",
      // A Flash agent's start counted at a twentieth of a point of the week: the swarm's own cost, not the default's.
      fleet: { startCost: 0.0005 } },
  })
  const parent = yield* world.session(DIRECTORY, { title: "orchestrator" })
  let launches = 0
  const launch = () => world.rpc(POOL, "reserveLaunch", { ...MODEL, model: MODEL.id, sessionID: parent, launchID: `launch-${(launches += 1)}` }).pipe(Effect.map(decode))
  /** A start's own pace, as orchestrate asks it before it reserves the launch: the model named, not a dispatch. */
  const startPace = () => world.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id, sessionID: parent }).pipe(Effect.map(decode))
  return { backend, world, launch, startPace, sent, refuse, parent }
})
