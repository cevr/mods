// A push the owner approved for a pool's month (pool_push start with month: [pool]) lifts that pool's month
// spend-evenly line on this host, on OpenCode Go's two keys on the world's fake usage endpoint (sim/go.ts; nothing
// reaches opencode.ai). Both keys past their month lines: without the push every start holds; under it starts and
// their requests run; the 5-hour hold line and a window the provider reports limited still hold; a weekly-only push,
// or one naming another pool's month, lifts nothing of the month; and once the push ends the month holds again, at
// the same opening time as a host that never had the push.
import { Effect, Match, Option, Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-month-push.sim.test.ts")

const DIRECTORY = "/scratch/go-month-push"
const POOL = "dotfiles-opencode.pool"
const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const KEYS = { a: "sim-go-month-key-a", b: "sim-go-month-key-b" } as const
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const MONTH_RESET = World.START + 25 * DAY

const decodePace = Schema.decodeUnknownSync(Pace)
const decodeAnswer = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Boolean, text: Schema.String, pushes: Schema.Array(Schema.Struct({ id: Schema.String, endsAt: Schema.Number })) }))

/** Both keys past their own month lines (46% and 37% used, about a sixth of the month gone), every other window usable. */
const pastMonth = (backend: ReturnType<typeof Go.make>, rolling: Go.Account["rolling"] = Go.meter(5, World.START + 4 * HOUR)) => {
  backend.accounts.set(KEYS.a, { rolling, weekly: Go.meter(5, World.START + 4 * DAY), monthly: Go.meter(46, MONTH_RESET) })
  backend.accounts.set(KEYS.b, { rolling, weekly: Go.meter(5, World.START + 4 * DAY), monthly: Go.meter(37, MONTH_RESET) })
}

const goWorld = (seed: number) => Effect.gen(function* () {
  const backend = Go.make()
  pastMonth(backend)
  const sent: Array<string> = []
  const world = World.make({
    seed, model: MODEL, latency: [1, 10], script: () => World.say("done"),
    provider: { id: "opencode-go", baseURL: "http://127.0.0.1:11", handle: (request) => Effect.sync(() => {
      sent.push(String(request.headers.get("authorization")))
      return new Response("data: {\"type\":\"message_stop\"}\n\n")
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
  const startPace = () => world.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id, sessionID: parent }).pipe(Effect.map(decodePace))
  const push = (input: Schema.Json) => world.rpc(POOL, "push", input).pipe(Effect.map(decodeAnswer))
  /** A child's turn on Go: how many requests reached the keys for it. */
  const request = () => Effect.gen(function* () {
    const before = sent.length
    const child = yield* world.session(DIRECTORY, { parentID: parent, title: "a start", model: MODEL })
    yield* world.prompt(child, "work")
    yield* world.advance(2 * MINUTE)
    return sent.length - before
  })
  return { backend, world, startPace, push, request }
})

const verdict = (pace: typeof Pace.Type) => Match.value(pace).pipe(
  Match.when({ ok: false }, (held) => ({ ok: false, retryAt: held.retryAt, reasonCode: held.reasonCode })),
  Match.orElse(() => ({ ok: true, retryAt: 0, reasonCode: "" })),
)

seeded("a month push lifts the month line on its pool alone while it lasts; the 5-hour line and the provider's limits still hold; at its end the month holds as before", ({ seed, expect }) =>
  Effect.gen(function* () {
    const lifted = yield* goWorld(seed)
    const never = yield* goWorld(seed)
    // Without a push: both keys past their month lines hold every start, and its words say the month.
    const before = yield* lifted.startPace()
    expect(verdict(before)).toMatchObject({ ok: false, reasonCode: "quota-limit" })
    expect(before.reason).toContain("its month past its spend-evenly line")
    // A weekly-only push, or one naming another pool's month, lifts nothing of the month.
    expect((yield* lifted.push({ action: "start", goal: "week only", hours: 1 })).ok).toBe(true)
    expect(verdict(yield* lifted.startPace())).toEqual(verdict(yield* never.startPace()))
    expect((yield* lifted.push({ action: "start", goal: "another pool", hours: 1, month: ["zen-other"] })).ok).toBe(true)
    expect(verdict(yield* lifted.startPace())).toEqual(verdict(yield* never.startPace()))
    // A pool that is none here is refused: nothing started.
    const unknown = yield* lifted.push({ action: "start", goal: "no such pool", hours: 1, month: ["nowhere"] })
    expect([unknown.ok, unknown.text.includes("Nothing started")]).toEqual([false, true])
    // The month push: starts and their requests run, its words name the push and its end.
    const hours = 1 + (seed % 3)
    const started = yield* lifted.push({ action: "start", goal: "go work", hours, month: ["opencode-go"] })
    expect(started.ok).toBe(true)
    const id = started.pushes[0]!.id
    const ends = started.pushes[0]!.endsAt
    expect(started.text).toContain(`The month's spend-evenly line on opencode-go is lifted by push ${id} until`)
    expect(started.text).toContain("then nothing runs on it until that date")
    const during = yield* lifted.startPace()
    expect(during.ok).toBe(true)
    expect(during.reason).toContain(`the month's spend-evenly line is lifted by push ${id} until`)
    expect(yield* lifted.request()).toBeGreaterThan(0)
    const status = yield* lifted.push({ action: "status" })
    expect(status.text).toContain(`is lifted by push ${id} until`)
    expect(status.text).not.toContain("only its weekly")
    // The 5-hour hold line holds under the lift, and so does a window the provider reports limited.
    pastMonth(lifted.backend, Go.meter(97, World.START + 3 * HOUR))
    pastMonth(never.backend, Go.meter(97, World.START + 3 * HOUR))
    yield* lifted.world.advance(2 * MINUTE)
    yield* never.world.advance(lifted.world.now() - never.world.now())
    const short = yield* lifted.startPace()
    expect(verdict(short)).toMatchObject({ ok: false, reasonCode: "quota-limit" })
    expect(short.reason).not.toContain("its month past its spend-evenly line")
    const limited = { status: "rate-limited", percent: 100, resetsAt: World.START + 3 * HOUR } as const
    pastMonth(lifted.backend, limited)
    pastMonth(never.backend, limited)
    yield* lifted.world.advance(2 * MINUTE)
    yield* never.world.advance(lifted.world.now() - never.world.now())
    expect((yield* lifted.startPace()).ok).toBe(false)
    yield* never.startPace()
    expect(yield* lifted.request()).toBe(0)
    // Usable again, then the push's end: the month holds again, as on the host that never had the push.
    pastMonth(lifted.backend)
    pastMonth(never.backend)
    yield* lifted.world.advance(Math.max(ends, World.START + 3 * HOUR) - lifted.world.now() + MINUTE)
    yield* never.world.advance(lifted.world.now() - never.world.now())
    const after = yield* lifted.startPace()
    expect(verdict(after)).toEqual(verdict(yield* never.startPace()))
    expect(verdict(after)).toMatchObject({ ok: false, reasonCode: "quota-limit" })
    expect(after.reason).not.toContain("lifted by push")
    expect(Option.isNone(Option.fromUndefinedOr((yield* lifted.push({ action: "status" })).pushes.find((push) => push.id === id)))).toBe(true)
  }))

seeded("the push plan says what a month push risks: an account spent before its reset runs nothing until that date, with its run-out date", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { push, startPace } = yield* goWorld(seed)
    yield* startPace()
    const plan = yield* push({ action: "plan" })
    expect(plan.text).toContain("A month push on opencode-go its month spend-evenly line: an account may be spent before its month resets, and then nothing runs on it until that date.")
    // 46% used about a sixth of the month in: at the month's rate so far it runs out before its reset.
    expect(plan.text).toMatch(/account 1: 1mo 46%[^;]*: at the month's rate so far \(\d+% a day\) it runs out ~[^;]* before its reset/u)
  }))
