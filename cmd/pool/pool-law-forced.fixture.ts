// The forced-start law's world (pool-law-forced*.sim.test.ts): OpenCode Go's two keys on the world's fake usage endpoint
// (sim/go.ts; nothing reaches opencode.ai), both past their month lines, and the pool's RPC as orchestrate asks it.
import { Effect, Match, Option, Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"

const DIRECTORY = "/scratch/go-forced"
const POOL = "dotfiles-opencode.pool"
export const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
export const KEYS = { a: "sim-go-forced-key-a", b: "sim-go-forced-key-b" } as const
export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const MONTH_RESET = World.START + 25 * DAY
/** When the unforced start opens, as the build before force held it (key b, 37% used, meets its month line). */
export const OPENS_AT = World.START + 4 * DAY
/** What a forced start's words say of the month's even line it passed (pace.ts `FORCED_MONTH`), as the law reads them. */
export const FORCED_MONTH = "past the month's even line by its orchestrator's force"
/** What a forced start's line says (call-line.ts `FORCED`) and a worker's ignored force (`FORCE_IGNORED`). */
export const FORCED = "forced by its orchestrator: this run passes the pool's spend-evenly lines (the month's and the week's) until it hands back or is stopped; every other hold still holds"
/** An orchestrator's forced start that latched on a hold force never passes (call-line.ts `FORCED_HELD`): its force is kept. */
export const FORCED_HELD =
  "forced by its orchestrator, and held now by a hold force never passes (below): once it opens, this run passes the pool's spend-evenly lines (the month's and the week's) until it hands back or is stopped"
export const FORCE_IGNORED = "force ignored: only an orchestrator (a root session or the orchestrator agent) may force a start, so this one is paced as any other"

const decodePace = Schema.decodeUnknownSync(Pace)
/** Where the pool stores a forced run (mods/pool/opencode/fleet.ts). */
const FORCED_KEY = "fleet/forced/"
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeText = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Boolean, text: Schema.String }))
const decodeForced = Schema.decodeUnknownSync(Schema.Struct({ pool: Schema.optionalKey(Schema.String) }))

/** Both keys past their own month lines (46% and 37% used, about a sixth of the month gone), every other window usable. */
export const pastMonth = (backend: ReturnType<typeof Go.make>, rolling: Go.Account["rolling"] = Go.meter(5, World.START + 4 * HOUR), start = World.START) => {
  backend.accounts.set(KEYS.a, { rolling, weekly: Go.meter(5, start + 4 * DAY), monthly: Go.meter(46, start + 25 * DAY) })
  backend.accounts.set(KEYS.b, { rolling, weekly: Go.meter(5, start + 4 * DAY), monthly: Go.meter(37, start + 25 * DAY) })
}

/** The provider's refusal with its retry-after (an hour): the logins it refused on hold until then. */
export const refusal = () =>
  new Response(json({ error: { type: "rate_limit_error", message: "rate limited" } }), { status: 429, headers: { "retry-after": "3600", "content-type": "application/json" } })

/** The provider's answer to a request: a message of 1200 input tokens, so a forced run's step counts its tokens. */
export const ANSWER = [
  `data: ${json({ type: "message_start", message: { id: "msg_sim", type: "message", role: "assistant", model: "deepseek-v4.1-flash", content: [], usage: { input_tokens: 1200, output_tokens: 1 } } })}`,
  `data: ${json({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}`,
  `data: ${json({ type: "message_stop" })}`,
  "",
].join("\n\n")

/** The provider's answer that calls `shell` in the background with `command`. */
export const shellAnswer = (id: string, command: string) => [
  `data: ${json({ type: "message_start", message: { id: "msg_sim", type: "message", role: "assistant", model: "deepseek-v4.1-flash", content: [], usage: { input_tokens: 1200, output_tokens: 1 } } })}`,
  `data: ${json({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "shell", input: {} } })}`,
  `data: ${json({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json({ command, background: true }) } })}`,
  `data: ${json({ type: "content_block_stop", index: 0 })}`,
  `data: ${json({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } })}`,
  `data: ${json({ type: "message_stop" })}`,
  "",
].join("\n\n")

/** `answer`: the provider's answer to each request (a plain one by default); `processes`: how long the shell's commands run. */
export const goWorld = (seed: number, options: { readonly answer?: () => string; readonly processes?: NonNullable<Parameters<typeof World.make>[0]["processes"]> } = {}) => Effect.gen(function* () {
  const backend = Go.make()
  pastMonth(backend)
  const refusing = { on: false }
  const answer = Option.getOrElse(Option.fromUndefinedOr(options.answer), () => () => ANSWER)
  const world = World.make({
    seed, model: MODEL, latency: [1, 10], script: () => World.say("done"),
    ...Option.match(Option.fromUndefinedOr(options.processes), { onNone: () => ({}), onSome: (processes) => ({ processes }) }),
    provider: { id: "opencode-go", baseURL: "http://127.0.0.1:11", handle: () => Effect.sync(() => {
      if (refusing.on) return refusal()
      return new Response(answer())
    }) },
    integrations: { "opencode-go": [
      { id: "cred_go_a", label: "Go A", access: KEYS.a, refresh: "", expires: World.START + 30 * DAY, method: "key" },
      { id: "cred_go_b", label: "Go B", access: KEYS.b, refresh: "", expires: World.START + 30 * DAY, method: "key" },
    ] },
  })
  const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
  yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
    directory: DIRECTORY,
    options: { providers: {}, paced: { "opencode-go": "opencode-go", "zen-other": "zen-other" }, sweepMinutes: 0, resets: false,
      usageURLs: { "opencode-go": Go.USAGE_URL }, limitsFile: "/nonexistent/sim/limits.json", fleet: { startCost: 0.0005 } },
  })
  const parent = yield* world.session(DIRECTORY, { title: "orchestrator" })
  /** The force field a start sends: only when forced, as orchestrate sends it. */
  const asked = (force: "forced" | "unforced") => Match.value(force).pipe(Match.when("forced", () => ({ force: true })), Match.orElse(() => ({})))
  /** A start's pace, as orchestrate asks it from the orchestrator's session: forced or not. */
  const startPace = (force: "forced" | "unforced" = "unforced") =>
    world.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id, sessionID: parent, ...asked(force) }).pipe(Effect.map(decodePace))
  let launches = 0
  const launch = (force: "forced" | "unforced", launchID = `forced-law-${(launches += 1)}`, model = MODEL.id) =>
    world.rpc(POOL, "reserveLaunch", { providerID: MODEL.providerID, model, sessionID: parent, launchID, ...asked(force) }).pipe(Effect.map(decodePace))
  const child = () => world.session(DIRECTORY, { parentID: parent, title: "a start", model: MODEL })
  const forceRun = (sessionID: string, providerID = MODEL.providerID) => world.rpc(POOL, "forceRun", { providerID, sessionID }).pipe(Effect.map(decodeForced))
  /**
   * One turn of `session` on Go: `ran` when its request went out and was answered, `held` when the pool held it
   * (the turn ends on the pool's words), else `failed` with the words it failed on.
   */
  const turn = (session: string) => Effect.gen(function* () {
    const before = world.messages(session).length
    yield* world.prompt(session, "work")
    yield* world.advance(2 * MINUTE)
    const after = world.messages(session).slice(before)
    if (after.some((message) => message.type === "error" && message.message.startsWith("dotfiles-opencode.pool: "))) return "held"
    const failures = after.flatMap((message) => Match.value(message).pipe(Match.when({ type: "error" }, (error) => [error.message]), Match.orElse(() => [])))
    if (failures.length > 0) return `failed: ${failures.join("; ")}`
    return "ran"
  })
  /**
   * After a turn the pool held: how the held turn went once its hold opened by itself (the pool's wake resumes it),
   * within `limit`: `ran`, `held` again, or `idle` when nothing resumed it.
   */
  const resumed = (session: string, limit: number) => Effect.gen(function* () {
    const before = world.messages(session).length
    const answered = () => world.messages(session).slice(before).some((message) => message.type === "assistant" || message.type === "error")
    yield* world.until(answered, limit, 5 * MINUTE).pipe(Effect.ignore)
    const after = world.messages(session).slice(before)
    if (!answered()) return "idle"
    if (after.some((message) => message.type === "error")) return "held"
    return "ran"
  })
  /** The sessions the pool keeps a forced run for (fleet.ts `ForcedRun`, stored under `fleet/forced/`). */
  const forcedRuns = () =>
    [...(world.storage.get(POOL)?.keys() ?? [])].flatMap((key) =>
      Option.toArray(Option.map(Option.liftPredicate(key, (stored) => stored.startsWith(FORCED_KEY)), (stored) => decodeURIComponent(stored.slice(FORCED_KEY.length)))))
  /** A new start of `sessionID` that did not ask force, as orchestrate tells the pool of it: its run is unforced. */
  const unforce = (sessionID: string) => world.rpc(POOL, "forceRun", { providerID: MODEL.providerID, sessionID, force: false }).pipe(Effect.map(decodeForced))
  const status = () => world.rpc(POOL, "push", { action: "status" }).pipe(Effect.map(decodeText))
  return { backend, world, refusing, parent, startPace, launch, child, forceRun, unforce, turn, resumed, forcedRuns, status }
})

export const verdict = (pace: typeof Pace.Type) => Match.value(pace).pipe(
  Match.when({ ok: false }, (held) => ({ ok: false, retryAt: held.retryAt, reasonCode: held.reasonCode })),
  Match.orElse(() => ({ ok: true, retryAt: 0, reasonCode: "" })),
)

