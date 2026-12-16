// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Held starts open under stalls (the held-starts-open-under-stalls law 1). Forty Go starts from two roots latch behind
// the pool's hold (its usage meter cannot be read), then the meter reads well and every hold becomes due at once, on a
// server whose event loop stalls 5 s in every 30 s, whose pool answers its first launch reservations past the
// orchestrator's 25 s deadline, and whose opener's answers come late (past the wake's 60 s), are lost on the way back,
// or are cut off with the caller mid-decision. Every start opens within one opener interval (the wake's 60 s) plus the
// longest stall after the last hold it was given ends; none opens twice; none is asked without end; they open in the
// order they were first held.
import { Array as Arr, Effect, Match, Option } from "effect"
import { Plugin } from "@opencode/plugin/effect"
import type { CallLine } from "../../mods/orchestrate/call-line.ts"
import { OPENER } from "../../mods/wake/latch.ts"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

// Seed 1 and three others: forty starts on one world cost about a quarter of a second of CPU each seed.
const { seeded } = simulationRunner("cmd/pool/pool-held-starts-stalls.sim.test.ts", { seeds: [1, 7, 13, 19] })

const WORK = "/scratch/held-starts-stalls"
const KEY = "sim-go-key"
const GO_MODEL = "opencode-go/deepseek-v4.1-flash"
const ASK = "Start the Go workers."
const DAY = 24 * 60 * 60_000
/** Two roots of twenty: a session keeps at most twenty pending wakes (mods/wake MAX_PENDING). */
const ROOTS = 2
const EACH = 20
/** The wake's opener timeout: one opener interval. */
const OPENER_INTERVAL_MS = 60_000
/** The loop stalls this long, after every RUN_MS it runs. */
const STALL_MS = 5_000
const RUN_MS = 25_000
/** How long the run goes on after the holds become due. */
const HORIZON_MS = 12 * 60_000
const POOL = "dotfiles-opencode.pool"

/** A start of the subagent tool that takes a moment, as a busy host's does: a caller's timeout can cut it mid-decision. */
const slowSubagent = (ms: number) =>
  Plugin.define({
    id: "fixture.slow-subagent",
    effect: (ctx) =>
      ctx.tool.transform((editor) => {
        editor.update("subagent", (tool) => {
          const execute = tool.execute
          tool.execute = (input, context) => Effect.sleep(ms).pipe(Effect.andThen(execute(input, context)))
        })
      }),
  })

const briefOf = (root: number, index: number) => `Go brief r${root} w${index}`

seeded("forty held Go starts all open within one opener interval of their hold's end on a stalling server, once each and in order", ({ seed, expect }) =>
  Effect.gen(function* () {
    const backend = Go.make()
    backend.accounts.set(KEY, {
      rolling: Go.meter(0, World.START + 4 * 60 * 60_000),
      weekly: Go.meter(1, World.START + 4 * DAY),
      monthly: Go.meter(1, World.START + 25 * DAY),
    })
    backend.meter.mode = "500"
    const calls: Array<CallLine> = []
    const made = new Map<string, number>()
    const roots: Array<string> = []
    // Each root starts its twenty one call a turn, as a model's turn calls the subagent tool.
    const script: World.Script = (request) => {
      if (request.kind === "title") return World.say("go work")
      if (request.model.providerID === "opencode-go") return World.say("done")
      const root = roots.indexOf(request.sessionID)
      const index = made.get(request.sessionID) ?? 0
      if (root < 0 || index >= EACH || !request.text.includes(ASK)) return World.say("ok")
      made.set(request.sessionID, index + 1)
      return World.call(`call_r${root}_w${index}`, "subagent", { agent: "worker", description: `Go worker ${index}`, prompt: briefOf(root, index), model: GO_MODEL })
    }
    const world = World.make({
      seed,
      script,
      models: [
        { providerID: "sim", id: "sim-model", modelID: "sim-model", limit: { context: 128_000 }, cost: [] },
        { providerID: "opencode-go", id: "deepseek-v4.1-flash", modelID: "deepseek-v4.1-flash", limit: { context: 128_000 }, cost: [] },
      ],
      provider: { id: "opencode-go", baseURL: "http://127.0.0.1:11", handle: () => Effect.succeed(new Response("data: {\"type\":\"message_stop\"}\n\n")) },
      integrations: { "opencode-go": [{ id: "cred_go", label: "Go", access: KEY, refresh: "", expires: World.START + 30 * DAY, method: "key" }] },
    })
    const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
    yield* world.load(slowSubagent(2_000), { directory: WORK })
    yield* world.load(Plugins.orchestrate({ lines: calls }), { directory: WORK })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: WORK,
      options: {
        providers: {},
        paced: { "opencode-go": "opencode-go" },
        sweepMinutes: 0,
        resets: false,
        usageURLs: { "opencode-go": Go.USAGE_URL },
        limitsFile: "/nonexistent/sim/limits.json",
        fleet: { startCost: 0.0005 },
      },
    })
    for (let root = 0; root < ROOTS; root += 1) roots.push(yield* world.session(WORK, { title: `orchestrator ${root}` }))
    for (const root of roots) yield* world.prompt(root, ASK)
    const latched = () => calls.filter((line): line is Extract<CallLine, { readonly kind: "latched" }> => line.kind === "latched")
    const children = () => [...new Set(latched().flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.child))))]
    yield* world.until(() => children().length === ROOTS * EACH, 60_000)
    // The order they were first held in: each child's first latched line.
    const order = children()
    const firstDue = Math.max(...latched().map((line) => Date.parse(line.opens)))
    backend.meter.mode = "ok"
    yield* world.advance(Math.max(0, firstDue - world.now()))

    // From now on: the opener's answers are late (past the wake's timeout), lost, or come in time, by the call; the
    // pool's first launch reservations answer past the orchestrator's deadline; the loop stalls 5 s in every 30 s.
    let asks = 0
    yield* world.rpcFaultScript(OPENER.id, "open", (call) => {
      asks = call
      if (call % 5 === 0) return { late: OPENER_INTERVAL_MS + 10_000 }
      if (call % 3 === 0) return "lost"
      return "none"
    })
    yield* world.rpcFaultScript(POOL, "reserveLaunch", (call) => Match.value(call).pipe(Match.when(1, (): World.RpcFault => ({ late: 30_000 })), Match.orElse(() => "none" as const)))
    const opened = new Map<string, number>()
    const briefsOf = (child: string) => world.messages(child).filter((message) => message.type === "user" && message.text.includes("Go brief"))
    const briefs = (child: string) => briefsOf(child).length
    // When the child got its brief: its message's own time, whatever step the run takes.
    const seen = () => {
      for (const child of order) {
        if (opened.has(child)) continue
        for (const brief of briefsOf(child).slice(0, 1)) opened.set(child, brief.created)
      }
    }
    const started = world.now()
    while (world.now() - started < HORIZON_MS && opened.size < order.length) {
      yield* world.advance(RUN_MS)
      seen()
      yield* world.stall(STALL_MS)
      seen()
    }
    // Every start opened, each within one opener interval plus the longest stall of the end of the last hold it was given.
    const late = order.flatMap((child) => {
      const holds = latched().filter((line) => line.child === child)
      const ends = Math.max(...holds.map((line) => Date.parse(line.opens)))
      const why = holds.at(-1)?.why
      return Option.match(Option.fromUndefinedOr(opened.get(child)), {
        onNone: () => [`${child} never opened (its last hold ended ${(ends - started) / 1000}s in; ${why})`],
        onSome: (at) => Arr.filter([`${child} opened ${(at - ends) / 1000}s after its hold ended (${why})`], () => at - ends > OPENER_INTERVAL_MS + STALL_MS),
      })
    })
    expect(late).toEqual([])
    // None opened twice.
    expect(order.filter((child) => briefs(child) !== 1)).toEqual([])
    // None is asked without end: a bounded number of asks for all of them.
    expect(asks).toBeLessThanOrEqual(order.length * 6)
    // Earliest held first: when a start is admitted, every one held earlier and not yet admitted is held to a later time
    // by a hold of its own (the pace's launch slots move a start that missed its slot behind the others), never passed
    // over while due.
    const admitted = new Map(
      calls
        .filter((line): line is Extract<CallLine, { readonly kind: "call" }> => line.kind === "call")
        .flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.child)).map((child) => [child, Date.parse(line.at)] as const)),
    )
    const passedOver = order.flatMap((child, index) => {
      const at = admitted.get(child) ?? Number.POSITIVE_INFINITY
      return order.slice(0, index).flatMap((earlier) => {
        if ((admitted.get(earlier) ?? Number.POSITIVE_INFINITY) <= at) return []
        const holds = latched().filter((line) => line.child === earlier && Date.parse(line.at) <= at)
        const ends = Math.max(...holds.map((line) => Date.parse(line.opens)))
        return Arr.filter([`${child} admitted ${(at - started) / 1000}s in, past ${earlier}, due since ${(ends - started) / 1000}s`], () => ends < at)
      })
    })
    expect(passedOver).toEqual([])
  }),
)
