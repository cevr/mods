// The forced-start law at the subagent tool: an orchestrator's start may ask `force` (owner, 2026-12-16: "the
// orchestrator can be the one that decides whether to hold the line or not"), on OpenCode Go's two keys past their month
// lines (pool-law-forced.fixture.ts). A root's forced start runs where its unforced one latches, and its child's turn
// runs; so does the orchestrator agent's below a root. A worker's force is ignored: its start latches as any other, and
// its line and answer say why. Over the Sabbath a forced start rests as any other.
import { Array as Arr, Effect, Option } from "effect"
import type { CallLine } from "../../mods/orchestrate/call-line.ts"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { DAY, FORCE_IGNORED, FORCED, FORCED_MONTH, KEYS, pastMonth } from "./pool-law-forced.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-start.sim.test.ts")

const WORK = "/scratch/go-forced-start"
const GO_MODEL = "opencode-go/deepseek-v4.1-flash"
/** A Saturday noon at Knowlton: the Sabbath (orchestrate's pinned clock). */
const SABBATH = "2026-11-07T17:00:00Z"

/** What each session's turn asks: a start on Go, forced or not, by the words its prompt carries. */
const STARTS = {
  "Start the forced Go worker.": { description: "forced go", force: true },
  "Start the plain Go worker.": { description: "plain go", force: false },
  "Worker: start a forced Go helper.": { description: "worker forced go", force: true },
  "Orchestrator: start a forced Go worker.": { description: "orchestrator forced go", force: true },
}

const forcedWorld = (seed: number, now: Option.Option<string> = Option.none()) => Effect.gen(function* () {
  const backend = Go.make()
  pastMonth(backend)
  const calls: Array<CallLine> = []
  const asked = new Set<string>()
  const script: World.Script = (request) => {
    if (request.kind === "title") return World.say("go work")
    return Option.match(Arr.findFirst(Object.entries(STARTS), ([text]) => request.text.includes(text) && !asked.has(text)), {
      onNone: () => World.say("ok"),
      onSome: ([text, start]) => {
        asked.add(text)
        const force = Option.match(Option.liftPredicate(start.force, Boolean), { onNone: () => ({}), onSome: () => ({ force: true }) })
        return World.call(`call_${asked.size}`, "subagent", { agent: "worker", description: start.description, prompt: "Go brief", model: GO_MODEL, ...force })
      },
    })
  }
  const world = World.make({
    seed,
    script,
    models: [
      { providerID: "sim", id: "sim-model", modelID: "sim-model", limit: { context: 128_000 }, cost: [] },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", modelID: "deepseek-v4.1-flash", limit: { context: 128_000 }, cost: [] },
    ],
    provider: { id: "opencode-go", baseURL: "http://127.0.0.1:11", handle: () => Effect.succeed(new Response("data: {\"type\":\"message_stop\"}\n\n")) },
    integrations: { "opencode-go": [
      { id: "cred_go_a", label: "Go A", access: KEYS.a, refresh: "", expires: World.START + 30 * DAY, method: "key" },
      { id: "cred_go_b", label: "Go B", access: KEYS.b, refresh: "", expires: World.START + 30 * DAY, method: "key" },
    ] },
  })
  const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
  yield* world.load(Plugins.orchestrate({ lines: calls }), { directory: WORK, ...Option.match(now, { onNone: () => ({}), onSome: (at) => ({ options: { now: at } }) }) })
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
  /** A started child's turn on Go (its child as the call's done line names it): it ran when its answer came back and nothing held it. */
  const ran = (started: { readonly sessionID: string; readonly callID: string }) => Effect.gen(function* () {
    const done = (line: CallLine): line is Extract<CallLine, { readonly kind: "done" }> =>
      line.kind === "done" && line.callID === started.callID && line.sessionID === started.sessionID
    const childOf = () => Option.flatMap(Arr.findFirst(calls, done), (line) => Option.fromUndefinedOr(line.child))
    yield* world.until(() => Option.isSome(childOf()), 60_000)
    const child = Option.getOrThrow(childOf())
    yield* world.until(() => world.messages(child).some((message) => message.type === "assistant" || message.type === "error"), 60_000)
    return world.messages(child).every((message) => message.type !== "error")
  })
  return { world, root, lineOf, ran }
})

seeded("an orchestrator's forced start runs past the month line where its unforced one latches; a worker's force is ignored", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, lineOf, ran } = yield* forcedWorld(seed)
    // A root's forced start: started, its line saying the force and the line it passed; its child's turn runs.
    yield* world.prompt(root, "Start the forced Go worker.")
    const forced = yield* lineOf("forced go")
    expect(forced.kind).toBe("call")
    expect(forced.force).toBe(FORCED)
    expect(forced.pace).toMatchObject({ ok: true })
    expect(forced.pace).toMatchObject({ reason: expect.stringContaining(FORCED_MONTH) })
    expect(yield* ran(forced)).toBe(true)
    // The same start unforced latches on the month line, as before.
    yield* world.prompt(root, "Start the plain Go worker.")
    const plain = yield* lineOf("plain go")
    expect(plain.kind).toBe("latched")
    expect(plain).not.toHaveProperty("force")
    // A worker's force is ignored: its start latches, and its line says why.
    const worker = yield* world.session(WORK, { parentID: root, agent: "worker", title: "a worker" })
    yield* world.prompt(worker, "Worker: start a forced Go helper.")
    const ignored = yield* lineOf("worker forced go")
    expect([ignored.kind, ignored.force]).toEqual(["latched", FORCE_IGNORED])
    // The orchestrator agent below a root may force: its start runs.
    const orchestrator = yield* world.session(WORK, { parentID: root, agent: "orchestrator", title: "an orchestrator" })
    yield* world.prompt(orchestrator, "Orchestrator: start a forced Go worker.")
    const nested = yield* lineOf("orchestrator forced go")
    expect([nested.kind, nested.force]).toEqual(["call", FORCED])
  }))

seeded("over the Sabbath a forced start rests as any other: the force passes no latch but the pool's even lines", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, lineOf } = yield* forcedWorld(seed, Option.some(SABBATH))
    yield* world.prompt(root, "Start the forced Go worker.")
    const resting = yield* lineOf("forced go")
    expect(resting.kind).toBe("latched")
    expect(resting).toMatchObject({ hold: "sabbath" })
  }))
