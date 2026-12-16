// The forced-start law's world at the subagent tool (pool-law-forced-start*.sim.test.ts): orchestrate, the wakes and
// the pool on OpenCode Go's two keys past their month lines (pool-law-forced.fixture.ts; nothing reaches opencode.ai).
import { Array as Arr, Effect, Option } from "effect"
import type { CallLine } from "../../mods/orchestrate/call-line.ts"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"
import { DAY, HOUR, KEYS, MINUTE, pastMonth, refusal } from "./pool-law-forced.fixture.ts"

export const WORK = "/scratch/go-forced-start"
const GO_MODEL = "opencode-go/deepseek-v4.1-flash"

/** What each session's turn asks: a start on Go, forced or not, by the words its prompt carries. */
const STARTS = {
  "Start the forced Go worker.": { description: "forced go", force: true, follow: false },
  "Follow up the forced Go worker without force.": { description: "follow up go", force: false, follow: true },
  "Start the plain Go worker.": { description: "plain go", force: false, follow: false },
  "Worker: start a forced Go helper.": { description: "worker forced go", force: true, follow: false },
  "Orchestrator: start a forced Go worker.": { description: "orchestrator forced go", force: true, follow: false },
}

/**
 * Orchestrate, the wakes and the pool on OpenCode Go's two keys past their month lines: `now` pins orchestrate's Sabbath
 * clock, `start` is the world's first instant (World.START by default), `refusing.on` has the provider refuse with its
 * retry-after, and `follow.child` is the child a follow-up start names.
 */
export const forcedWorld = (seed: number, options: { readonly now?: string; readonly start?: number } = {}) => Effect.gen(function* () {
  const start = options.start ?? World.START
  const backend = Go.make()
  pastMonth(backend, Go.meter(5, start + 4 * HOUR), start)
  const refusing = { on: false }
  const follow = { child: "" }
  const calls: Array<CallLine> = []
  const asked = new Set<string>()
  const script: World.Script = (request) => {
    if (request.kind === "title") return World.say("go work")
    return Option.match(Arr.findFirst(Object.entries(STARTS), ([text]) => request.text.includes(text) && !asked.has(text)), {
      onNone: () => World.say("ok"),
      onSome: ([text, start]) => {
        asked.add(text)
        const force = Option.match(Option.liftPredicate(start.force, Boolean), { onNone: () => ({}), onSome: () => ({ force: true }) })
        const named = Option.match(Option.liftPredicate(start.follow === true, Boolean), { onNone: () => ({}), onSome: () => ({ sessionID: follow.child }) })
        return World.call(`call_${asked.size}`, "subagent", { agent: "worker", description: start.description, prompt: "Go brief", model: GO_MODEL, ...force, ...named })
      },
    })
  }
  const world = World.make({
    seed,
    start,
    script,
    models: [
      { providerID: "sim", id: "sim-model", modelID: "sim-model", limit: { context: 128_000 }, cost: [] },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", modelID: "deepseek-v4.1-flash", limit: { context: 128_000 }, cost: [] },
    ],
    provider: { id: "opencode-go", baseURL: "http://127.0.0.1:11", handle: () => Effect.sync(() => Option.match(Option.liftPredicate(refusing.on, Boolean), { onNone: () => new Response("data: {\"type\":\"message_stop\"}\n\n"), onSome: refusal })) },
    integrations: { "opencode-go": [
      { id: "cred_go_a", label: "Go A", access: KEYS.a, refresh: "", expires: start + 30 * DAY, method: "key" },
      { id: "cred_go_b", label: "Go B", access: KEYS.b, refresh: "", expires: start + 30 * DAY, method: "key" },
    ] },
  })
  const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
  yield* world.load(Plugins.orchestrate({ lines: calls }), { directory: WORK, ...Option.match(Option.fromUndefinedOr(options.now), { onNone: () => ({}), onSome: (at) => ({ options: { now: at } }) }) })
  yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
  yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
    directory: WORK,
    options: { providers: {}, paced: { "opencode-go": "opencode-go" }, sweepMinutes: 0, resets: false,
      usageURLs: { "opencode-go": Go.USAGE_URL }, limitsFile: "/nonexistent/sim/limits.json", fleet: { startCost: 0.0005 } },
  })
  const root = yield* world.session(WORK, { title: "orchestrator" })
  /** The call line of the start `description` names, once it is logged. */
  const lineOf = (description: string) => Effect.gen(function* () {
    yield* world.until(() => calls.some((line) => (line.kind === "call" || line.kind === "latched") && line.description === description), 60_000)
    return calls.find((line): line is Extract<CallLine, { readonly kind: "call" | "latched" }> => (line.kind === "call" || line.kind === "latched") && line.description === description)!
  })
  /** The child a start ran as, once the call's done line names it. */
  const childOf = (started: { readonly sessionID: string; readonly callID: string }) => Effect.gen(function* () {
    const done = (line: CallLine): line is Extract<CallLine, { readonly kind: "done" }> =>
      line.kind === "done" && line.callID === started.callID && line.sessionID === started.sessionID
    const named = () => Option.flatMap(Arr.findFirst(calls, done), (line) => Option.fromUndefinedOr(line.child))
    yield* world.until(() => Option.isSome(named()), 60_000)
    return Option.getOrThrow(named())
  })
  /** A started child's turn on Go: it ran when its answer came back and nothing held it. */
  const ran = (started: { readonly sessionID: string; readonly callID: string }) => Effect.gen(function* () {
    const child = yield* childOf(started)
    yield* world.until(() => world.messages(child).some((message) => message.type === "assistant" || message.type === "error"), 60_000)
    return world.messages(child).every((message) => message.type !== "error")
  })
  /**
   * A child's newest turn after `before` of its messages, within `limit`: `ran` when an answer came back with nothing
   * held, `held` when its turn ended on a hold, `idle` when nothing answered it.
   */
  const afterHold = (child: string, before: number, limit: number, step = 5 * MINUTE) => Effect.gen(function* () {
    const answered = () => world.messages(child).slice(before).some((message) => message.type === "assistant" || message.type === "error")
    yield* world.until(answered, limit, step).pipe(Effect.ignore)
    if (!answered()) return "idle"
    if (world.messages(child).slice(before).some((message) => message.type === "error")) return "held"
    return "ran"
  })
  /** The subagent tool's answer in `session` to the start `description` names, once it is given. */
  const answerOf = (session: string, description: string) => Effect.gen(function* () {
    const line = yield* lineOf(description)
    const answer = () => Arr.findFirst(world.messages(session), (message): message is Extract<World.Message, { readonly type: "tool" }> =>
      message.type === "tool" && message.callID === line.callID)
    yield* world.until(() => Option.isSome(answer()), 60_000)
    return Option.getOrThrow(answer()).output
  })
  return { world, root, calls, lineOf, ran, childOf, afterHold, answerOf, refusing, follow, backend }
})


/** A root's forced start whose child's first request the provider refuses with its retry-after: the child, held. */
export const heldForced = (forced: Effect.Success<ReturnType<typeof forcedWorld>>) => Effect.gen(function* () {
  forced.refusing.on = true
  yield* forced.world.prompt(forced.root, "Start the forced Go worker.")
  const child = yield* forced.childOf(yield* forced.lineOf("forced go"))
  yield* forced.world.until(() => forced.world.messages(child).some((message) => message.type === "error"), 60_000)
  forced.refusing.on = false
  return { child, before: forced.world.messages(child).length }
})
