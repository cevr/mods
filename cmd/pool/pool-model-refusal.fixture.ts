// The setup pool-model-refusal.sim.test.ts and pool-model-refusal-window.sim.test.ts share, split so each file keeps its CPU budget.
import { Effect, Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"

export const HOUR = 3_600_000
export const WORK = "/scratch/work"
export const RUN_LIMIT_MS = 120_000
export const POOL = "dotfiles-opencode.pool"
export const FAST = { providerID: "anthropic", id: "claude-opus-5-5-fast" }
export const OTHER = { providerID: "anthropic", id: "claude-opus-5-5" }
export const RETRY_AFTER_S = 300
export const SERVED = "Served on another model."
export const decodePace = Schema.decodeUnknownSync(Pace)

export const isTurn = (body: Provider.RequestInfo["body"]) => Array.isArray(body["tools"]) && body["tools"].length > 0

/** The fast model's turns are refused on every login: `scope` says whether the account's own window is spent. */
export const fastRefused = (scope: "model" | "account") => ({ body }: Provider.RequestInfo): Provider.Answer => {
  if (!isTurn(body)) return { kind: "ok", text: "Greeting" }
  if (body["model"] !== FAST.id) return { kind: "ok", text: SERVED }
  if (scope === "account") return { kind: "usage-429", claim: "five_hour", resetAt: World.START + 3 * HOUR }
  return { kind: "transient-429", retryAfterSeconds: RETRY_AFTER_S }
}

export const world = (seed: number, scope: "model" | "account") =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second", "third"])
    const made = World.make({
      seed,
      script: () => World.say(""),
      anthropic: { accounts, script: fastRefused(scope) },
      integrations: {
        anthropic: Object.entries(accounts).map(([name, account], index) => ({
          id: `cred_${name}`, label: `Anthropic ${index + 1}`, ...account, expires: World.START + 8 * HOUR,
        })),
      },
    })
    yield* made.load(Plugins.anthropicAuth(made.provider()), { directory: WORK })
    yield* made.load(Plugins.pool(), { directory: WORK, options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json" } })
    return made
  })

/** One turn of a new session on `model`, to its rest: its transcript. */
export const turn = (made: World.World, model: typeof FAST) =>
  Effect.gen(function* () {
    const session = yield* made.session(WORK, { model })
    yield* made.prompt(session, "say hello")
    yield* made.until(() => made.sessions.get(session)?.running === false, RUN_LIMIT_MS)
    return made.messages(session).map(line).join("\n")
  })

export const paceOf = (made: World.World, model: typeof FAST) =>
  Effect.map(made.rpc(POOL, "pace", { providerID: model.providerID, model: model.id, dispatch: true }), decodePace)

export const fastTurns = (made: World.World) =>
  made.provider().received().filter((request) => request.path === "/v1/messages" && request.tools > 0 && request.model === FAST.id)
