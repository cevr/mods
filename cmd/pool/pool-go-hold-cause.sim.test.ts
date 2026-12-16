// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// No hold exists without a recorded cause the row can show. The OpenCode Go pool's usage meter cannot be read, so the
// start is held; the hold records why the meter failed, the pool's pace says why it holds the login, and the rows the
// owner reads (the dock's held words and the lift listing) show that cause rather than a bare "rate limit".
import { Effect, Option, Schema } from "effect"
import type { CallLine } from "../../mods/orchestrate/call-line.ts"
import { heldWait } from "../../mods/subagents/subagent-row.ts"
import { heldWords } from "../../mods/prime/held.ts"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { rowText } from "./lift.ts"
import { goWorld } from "./pool-go.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-go-hold-cause.sim.test.ts")

const WORK = "/scratch/go-hold-cause"
const KEY = "sim-go-key"
const GO_MODEL = "opencode-go/deepseek-v4.1-flash"
const ASK = "Start the Go worker."
const DAY = 24 * 60 * 60_000
const HAND = "dotfiles-opencode.pool-hand"
const CAUSE = "the usage endpoint answered 500"
const Row = Schema.Struct({
  pool: Schema.String,
  account: Schema.String,
  model: Schema.optionalKey(Schema.String),
  kind: Schema.String,
  until: Schema.Number,
  learned: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.String),
  causeOnly: Schema.optionalKey(Schema.Boolean),
})
const Holds = Schema.decodeUnknownSync(Schema.Struct({ holds: Schema.Array(Row) }))
const Mark = Schema.Struct({ hold: Schema.String, reason: Schema.String, opensAt: Schema.Number, at: Schema.Number })

seeded("no hold exists without a recorded cause the row can show", ({ seed, expect }) =>
  Effect.gen(function* () {
    const backend = Go.make()
    backend.accounts.set(KEY, {
      rolling: Go.meter(0, World.START + 5 * 60_000),
      weekly: Go.meter(15, World.START + 4 * DAY),
      monthly: Go.meter(5, World.START + 25 * DAY),
    })
    backend.meter.mode = "500"
    const calls: Array<CallLine> = []
    let asked = false
    const script: World.Script = (request) => {
      if (request.kind === "title") return World.say("go work")
      if (request.model.providerID === "opencode-go") return World.say("done")
      if (!asked && request.text.includes(ASK)) {
        asked = true
        return World.call("call_go", "subagent", { agent: "worker", description: "Go worker", prompt: "Go brief", model: GO_MODEL })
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
    yield* world.advance(1_000)
    const latch = latches()[0]!
    const child = latch.child!
    // The pool's own hold record and listing row carry the meter's cause, and the lift row shows it.
    const holds = Holds(yield* world.rpc(HAND, "holds", {}))
    expect(holds.holds.length).toBeGreaterThan(0)
    expect(holds.holds.every((row) => Option.exists(Option.fromUndefinedOr(row.cause), (cause) => cause.includes(CAUSE)))).toBe(true)
    const row = holds.holds[0]!
    expect(row.cause).toContain(CAUSE)
    const rowWords = rowText(row)
    expect(rowWords).toContain(CAUSE)
    expect(rowWords).not.toContain("rate-limit")
    expect(rowWords).not.toContain("rate limit")
    // The latch keeps the cause, and the dock's held words show it rather than a bare "rate limit".
    const latchData = Option.flatMap(Option.fromUndefinedOr(world.sessions.get(child)), (session) => Option.fromUndefinedOr(session.metadata["latch"]))
    const mark = Option.getOrThrow(Schema.decodeUnknownOption(Mark)(Option.getOrUndefined(latchData)))
    expect(mark.reason).toContain(CAUSE)
    const words = heldWords(heldWait(mark), world.now())
    expect(words).toContain(CAUSE)
    expect(words).not.toContain("rate limit")
    expect(latch.why).toContain(CAUSE)
  }),
)

seeded("a hold made by a provider 429 still shows its kind and recorded cause in the listing row", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { backend, world, refuse, parent } = yield* goWorld(seed)
    backend.accounts.set(KEY, {
      rolling: Go.meter(0, World.START + 5 * 60_000),
      weekly: Go.meter(15, World.START + 4 * DAY),
      monthly: Go.meter(5, World.START + 25 * DAY),
    })
    refuse.next = true
    yield* world.prompt(parent, "work")
    yield* world.advance(100)
    refuse.next = false
    const holds = Holds(yield* world.rpc(HAND, "holds", {}))
    const row = holds.holds.find((each) => each.kind === "rate-limit")
    expect(row).toBeDefined()
    const cause = row?.cause
    expect(cause).toBeDefined()
    const text = rowText(row!)
    expect(text).toContain("rate-limit")
    expect(text).toContain(cause!)
  }),
)
