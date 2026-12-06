// OpenCode Go with multiple API keys on the simulated world (sim/go.ts; nothing reaches opencode.ai): a second Go key
// added at runtime with no restart is used without activating it, requests spread across keys by the pool's placement
// rule (most room / even pace, then live load), each key is metered and paced as its own account, a 429 on one fails
// over to the other, and no key or label appears in any log or status line.
import { Array as Arr, Effect, Option, Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-go-keys.sim.test.ts")
const decodePace = Schema.decodeUnknownSync(Pace)
const decodeText = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }))
const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const DIRECTORY = "/scratch/go-keys"
const POOL = "dotfiles-opencode.pool"
const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const KEY_A = "sim-go-key-alpha-1111"
const KEY_B = "sim-go-key-beta-2222"
const LABEL_A = "owner-go-label-alpha-9e1a"
const LABEL_B = "owner-go-label-beta-8d2b"
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const bearerOf = (request: Request): string =>
  Option.getOrElse(Option.fromNullishOr(request.headers.get("authorization")), () => "").replace(/^Bearer\s+/iu, "")

const keysWorld = (seed: number, accounts: { readonly a: Go.Account; readonly b?: Go.Account }, refuseKey?: string) =>
  Effect.gen(function* () {
    const backend = Go.make()
    backend.accounts.set(KEY_A, accounts.a)
    const accountB = Option.fromUndefinedOr(accounts.b)
    const refused = Option.fromUndefinedOr(refuseKey)
    for (const b of Option.toArray(accountB)) backend.accounts.set(KEY_B, b)
    const sent: Array<{ readonly key: string; readonly leakedHeader: boolean }> = []
    const world = World.make({
      seed,
      model: MODEL,
      latency: [1, 10],
      script: () => World.say("done"),
      provider: {
        id: "opencode-go",
        baseURL: "http://127.0.0.1:11",
        handle: (request) =>
          Effect.sync(() => {
            const key = bearerOf(request)
            sent.push({ key, leakedHeader: request.headers.has("x-opencode-credential-id") })
            if (Option.contains(refused, key)) {
              return Response.json(
                { type: "error", error: { type: "rate_limit_error", message: "Go limit reached" } },
                { status: 429, headers: { "retry-after": "120" } },
              )
            }
            return new Response('data: {"type":"message_stop"}\n\n')
          }),
      },
      integrations: {
        "opencode-go": [
          { id: "cred_go_a", label: LABEL_A, access: KEY_A, refresh: "", expires: World.START + 30 * DAY, method: "key" },
          ...Option.toArray(Option.map(accountB, () => ({ id: "cred_go_b", label: LABEL_B, access: KEY_B, refresh: "", expires: World.START + 30 * DAY, method: "key" as const }))),
        ],
      },
    })
    const network = Provider.make({ seed, accounts: {}, backends: [backend] }, world.runtime)
    yield* world.load(Plugins.anthropicAuth(network), { directory: DIRECTORY })
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: DIRECTORY,
      options: {
        providers: {},
        paced: { "opencode-go": "opencode-go" },
        sweepMinutes: 0,
        resets: false,
        usageURLs: { "opencode-go": Go.USAGE_URL },
        limitsFile: "/nonexistent/sim/limits.json",
      },
    })
    return { backend, world, sent }
  })

const turn = (world: World.World, text: string) =>
  Effect.gen(function* () {
    const id = yield* world.session(DIRECTORY, { title: "No auxiliary title request" })
    yield* world.prompt(id, text)
    yield* world.until(() => world.sessions.get(id)?.running === false, 5_000)
    return id
  })

seeded("a second Go key added at runtime with more room takes requests with no restart, never leaking keys or labels", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { backend, world, sent } = yield* keysWorld(seed, {
      a: {
        rolling: Go.meter(20, World.START + 3 * HOUR),
        weekly: Go.meter(70, World.START + 4 * DAY),
        monthly: Go.meter(15, World.START + 25 * DAY),
      },
    })
    // Before key B exists: key A is over its weekly even-line, so pace holds.
    const before = decodePace(yield* world.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id }))
    expect(before.ok).toBe(false)

    // Add key B at runtime (first key remains active), with fresh 0/0/0 room; no restart.
    backend.accounts.set(KEY_B, {
      rolling: Go.meter(0, World.START + 5 * HOUR),
      weekly: Go.meter(0, World.START + 4 * DAY),
      monthly: Go.meter(0, World.START + 25 * DAY),
    })
    world.signIn("opencode-go", {
      id: "cred_go_b",
      label: LABEL_B,
      access: KEY_B,
      refresh: "",
      expires: World.START + 30 * DAY,
      method: "key",
    })
    // Advance past CREDENTIALS_LIFE_MS (the sim's signIn helper does not emit credential.updated).
    yield* world.advance(31_000)

    const after = decodePace(yield* world.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id }))
    expect(after.ok).toBe(true)
    expect(after.eligible).toEqual(["cred_go_b"])

    yield* turn(world, "first on key B")
    yield* turn(world, "second on key B")

    expect(sent.length).toBe(2)
    expect(sent.every((each) => each.key === KEY_B)).toBe(true)
    expect(sent.every((each) => !each.leakedHeader)).toBe(true)

    const status = yield* world.rpc(POOL, "status", {})
    const push = decodeText(yield* world.rpc(POOL, "push", { action: "status" })).text
    const text = printed([status, push, world.logs()])
    for (const secret of [KEY_A, KEY_B, LABEL_A, LABEL_B]) expect(text).not.toContain(secret)
  }),
)

seeded("two equal Go keys spread fresh sessions across both accounts and fail over on a 429", ({ seed, expect }) =>
  Effect.gen(function* () {
    const equal: Go.Account = {
      rolling: Go.meter(5, World.START + 4 * HOUR),
      weekly: Go.meter(10, World.START + 4 * DAY),
      monthly: Go.meter(5, World.START + 25 * DAY),
    }
    const { world, sent } = yield* keysWorld(seed, { a: equal, b: equal })
    for (const n of Arr.range(1, 4)) yield* turn(world, `spread ${n}`)
    const onA = sent.filter((each) => each.key === KEY_A).length
    const onB = sent.filter((each) => each.key === KEY_B).length
    expect(onA).toBeGreaterThan(0)
    expect(onB).toBeGreaterThan(0)
    expect(onA + onB).toBe(4)

    // Now key A answers 429: a new session fails over to key B immediately.
    const { world: failoverWorld, sent: failoverSent } = yield* keysWorld(seed + 1, { a: equal, b: equal }, KEY_A)
    yield* turn(failoverWorld, "failover turn")
    expect(failoverSent.some((each) => each.key === KEY_B)).toBe(true)
  }),
)
