// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A held OpenCode Go start whose hold ends opens within one opener interval although the opener's first answers are slow
// or lost. The Go pool holds the start on its unreadable usage meter; when the hold ends the opener's own start of the
// child takes longer than the wake's 60 s opener timeout, so the first answers are lost to the wake. The opener decides
// once, not once per retry, and the wakes ask again five seconds later and see the child already started.
import { Effect, Option } from "effect"
import { Plugin } from "@opencode/plugin/effect"
import type { CallLine } from "../../mods/orchestrate/call-line.ts"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-go-held-open.sim.test.ts")

const WORK = "/scratch/go-held-open"
const KEY = "sim-go-key"
const GO_MODEL = "opencode-go/deepseek-v4.1-flash"
const ASK = "Start the Go worker."
const BRIEF = "Go brief"
const DAY = 24 * 60 * 60_000
/** Longer than the wake's opener timeout (60 s), so the wake loses the opener's first answer. */
const SLOW_START_MS = 60_000
/** The wake asks a lost opener again after OPEN_RETRY_MS (5 s), which sees the child already started. */
const SETTLE_MS = 10_000

/** A plugin that makes the subagent tool's own execute slow, as a busy host's does; loaded before orchestrate so a latch opens through it. */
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

seeded("a held Go start whose hold ends opens within one opener interval although the opener's first answers are slow or lost", ({ seed, expect }) =>
  Effect.gen(function* () {
    const backend = Go.make()
    backend.accounts.set(KEY, {
      rolling: Go.meter(0, World.START + 5 * 60_000),
      weekly: Go.meter(15, World.START + 4 * DAY),
      monthly: Go.meter(5, World.START + 25 * DAY),
    })
    // The meter cannot be read at first, so the Go start is held; it reads well by the time the hold ends.
    backend.meter.mode = "500"
    const calls: Array<CallLine> = []
    let asked = false
    const script: World.Script = (request) => {
      if (request.kind === "title") return World.say("go work")
      if (request.model.providerID === "opencode-go") return World.say("done")
      if (!asked && request.text.includes(ASK)) {
        asked = true
        return World.call("call_go", "subagent", { agent: "worker", description: "Go worker", prompt: BRIEF, model: GO_MODEL })
      }
      return World.say("ok")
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
    yield* world.load(slowSubagent(SLOW_START_MS), { directory: WORK })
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
    const root = yield* world.session(WORK, { title: "orchestrator" })
    const latches = () => calls.filter((line): line is Extract<CallLine, { readonly kind: "latched" }> => line.kind === "latched")
    yield* world.prompt(root, ASK)
    yield* world.until(() => latches().length === 1, 30_000)
    const latch = latches()[0]!
    const child = latch.child!
    const due = Date.parse(latch.opens!)
    expect(due).toBeGreaterThan(world.now())
    backend.meter.mode = "ok"
    yield* world.advance(due - world.now())
    // The slow first answer is lost to the wake at 60 s; the opener finishes the one start it began just after, and the
    // wake's next ask (5 s after the lost one) sees the child started and opens the latch.
    const openedIn = yield* world.until(
      () => world.messages(child).some((message) => message.type === "user" && message.text.includes(BRIEF)),
      SLOW_START_MS + 1_000,
    )
    expect(openedIn).toBeLessThanOrEqual(SLOW_START_MS + 1_000)
    const settledIn = yield* world.until(
      () => Option.match(Option.fromUndefinedOr(world.sessions.get(child)), { onNone: () => true, onSome: (session) => !("latch" in session.metadata) }),
      SETTLE_MS,
    )
    expect(settledIn).toBeLessThanOrEqual(SETTLE_MS)
  }),
)
