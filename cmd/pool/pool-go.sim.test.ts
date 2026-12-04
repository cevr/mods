// OpenCode Go in the pool, on the world's fake usage endpoint (sim/go.ts; nothing reaches opencode.ai): a hundred
// subagent launches at 99% of the rolling window are all held, then all admitted once it reopens, one at a time, on
// one usage read per minute; and random readings, launches, refusals and clock moves never admit a launch while a
// window says rate-limited or stands at its hold line, never wake one before its reset, and never error.
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import { LAUNCH_SPACING_MS } from "@dotfiles/opencode-pool/launch-queue"
import * as Go from "../../sim/go.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-go.sim.test.ts")
const decode = Schema.decodeUnknownSync(Pace)
/** A held send's state; none when the pool holds nothing for the session. */
const decodeHeld = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.optionalKey(Schema.String) }))
const decodePlan = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, ok: Schema.optionalKey(Schema.Boolean) }))
/** A value as JSON text, to look for the key in it. */
const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
/** When a held launch asks again; an admitted one never does. */
const retryOf = (pace: typeof Pace.Type) => Match.value(pace).pipe(Match.when({ ok: false }, (held) => Option.some<number>(held.retryAt)), Match.orElse(() => Option.none<number>()))
const DIRECTORY = "/scratch/go"
const POOL = "dotfiles-opencode.pool"
const MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
const KEY = "sim-go-key"
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const goWorld = (seed: number) => Effect.gen(function* () {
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

seeded("a hundred launches at 99% of the rolling window all hold, then all go once it reopens, a second apart, on one read a minute", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { backend, world, launch } = yield* goWorld(seed)
    const first = yield* Effect.forEach(Arr.range(1, 100), launch, { concurrency: 100 })
    expect(first.every((pace) => !pace.ok)).toBe(true)
    expect(backend.reads).toHaveLength(1)
    const reopen = World.START + 20 * MINUTE
    // Every held launch waits for the reopening at least, each from its own turn.
    const due = first.flatMap((pace) => Option.toArray(retryOf(pace)))
    expect(due).toHaveLength(100)
    expect(due.every((at) => at >= reopen)).toBe(true)
    expect(new Set(due).size).toBe(100)
    backend.accounts.set(KEY, { rolling: Go.meter(0, World.START + 5 * HOUR), weekly: Go.meter(10, World.START + 4 * DAY), monthly: Go.meter(5, World.START + 25 * DAY) })
    // Each latch asks again at its time, as orchestrate's does, with a new launch id; one held again takes a later turn.
    const admitted: Array<number> = []
    let waiting = due.toSorted((a, b) => a - b)
    while (waiting.length > 0) {
      const [next, ...rest] = waiting
      if (next > world.now()) yield* world.advance(next - world.now())
      const pace = yield* launch()
      if (pace.ok) admitted.push(world.now())
      else rest.push(pace.retryAt)
      waiting = rest.toSorted((a, b) => a - b)
      expect(world.now() - reopen).toBeLessThan(10 * MINUTE)
    }
    expect(admitted).toHaveLength(100)
    expect(admitted.every((at) => at >= reopen)).toBe(true)
    expect(admitted.slice(1).every((at, i) => at - admitted[i] >= LAUNCH_SPACING_MS)).toBe(true)
    // One read serves every ask: never two within a minute.
    expect(backend.reads.slice(1).every((at, i) => at - backend.reads[i] >= MINUTE)).toBe(true)
    expect(backend.reads.length).toBeLessThanOrEqual(2 + Math.ceil((world.now() - World.START) / MINUTE))
  }))

seeded("thirty starts their own pace holds at the rolling limit wake one by one at the reopening: each admitted once, never two within half a second", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { backend, world, launch, startPace } = yield* goWorld(seed)
    backend.accounts.set(KEY, {
      rolling: { status: "rate-limited", percent: 100, resetsAt: World.START + 20 * MINUTE },
      weekly: Go.meter(10, World.START + 4 * DAY), monthly: Go.meter(5, World.START + 25 * DAY),
    })
    let state = Math.max((seed * 2654435761) >>> 0, 1)
    const random = () => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return (state >>> 0) / 4294967296
    }
    // Each start is held by its pace and latched until the time it was given; its latch wakes a little late or early.
    const first = yield* Effect.forEach(Arr.range(0, 29), () => startPace(), { concurrency: 30 })
    expect(first.every((pace) => !pace.ok)).toBe(true)
    const reopen = World.START + 20 * MINUTE
    backend.accounts.set(KEY, { rolling: Go.meter(0, reopen + 5 * HOUR), weekly: Go.meter(10, World.START + 4 * DAY), monthly: Go.meter(5, World.START + 25 * DAY) })
    const jitter = () => Math.floor(random() * 400) - 100
    let waiting = first.flatMap((pace, start) => Option.toArray(Option.map(retryOf(pace), (at) => ({ start, at: at + jitter() }))))
    const admitted: Array<{ readonly start: number; readonly at: number }> = []
    while (waiting.length > 0) {
      const [next, ...rest] = waiting.toSorted((a, b) => a.at - b.at)
      if (next.at > world.now()) yield* world.advance(next.at - world.now())
      // As a latch opens: the start's pace first, then its launch.
      const paced = yield* startPace()
      const reserved = yield* Match.value(paced).pipe(Match.when({ ok: true }, () => launch()), Match.orElse((held) => Effect.succeed(held)))
      for (const retryAt of Option.toArray(retryOf(reserved))) rest.push({ start: next.start, at: retryAt + jitter() })
      if (reserved.ok) admitted.push({ start: next.start, at: world.now() })
      waiting = rest
      expect(world.now() - reopen).toBeLessThan(10 * MINUTE)
    }
    expect(admitted.map((each) => each.start).toSorted((a, b) => a - b)).toEqual(Arr.range(0, 29))
    const gaps = admitted.slice(1).map((each, i) => each.at - admitted[i].at)
    expect(gaps.every((gap) => gap >= LAUNCH_SPACING_MS / 2), `gaps ${gaps.join(",")}`).toBe(true)
    expect(admitted.every((each) => each.at >= reopen - 100)).toBe(true)
  }))

seeded("an unreadable meter lets starts go on a reading under ten minutes old, then holds them until a good read, never erring", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { backend, world, startPace, launch } = yield* goWorld(seed)
    backend.accounts.set(KEY, { rolling: Go.meter(10, World.START + 5 * HOUR), weekly: Go.meter(10, World.START + 4 * DAY), monthly: Go.meter(5, World.START + 25 * DAY) })
    /** A start as orchestrate makes it: its pace, then its launch when the pace admits it. */
    const start = () => Effect.flatMap(startPace(), (paced) => Match.value(paced).pipe(Match.when({ ok: true }, () => launch()), Match.orElse((held) => Effect.succeed(held))))
    expect((yield* start()).ok).toBe(true)
    backend.meter.mode = "500"
    yield* world.advance(5 * MINUTE)
    expect((yield* start()).ok).toBe(true)
    const readsAt5 = backend.reads.length
    yield* world.advance(6 * MINUTE)
    const held = yield* start()
    expect(held.ok).toBe(false)
    expect(backend.reads.length - readsAt5).toBeLessThanOrEqual(2)
    // Held to the recheck, then held again while the meter still cannot be read.
    const recheck = Option.getOrThrow(retryOf(held))
    expect(recheck - world.now()).toBeLessThanOrEqual(2 * MINUTE)
    yield* world.advance(recheck - world.now())
    const still = yield* start()
    expect(still.ok).toBe(false)
    backend.meter.mode = "ok"
    yield* world.advance(Option.getOrThrow(retryOf(still)) - world.now())
    expect((yield* start()).ok).toBe(true)
  }))

seeded("random readings, launches, refusals and clock moves: no launch while a window is limited or at its hold line, none woken early, nothing errors", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { backend, world, launch, refuse } = yield* goWorld(seed)
    let state = Math.max((seed * 2654435761) >>> 0, 1)
    const random = () => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return (state >>> 0) / 4294967296
    }
    for (let step = 0; step < 40; step += 1) {
      const roll = random()
      const now = world.now()
      if (roll < 0.35) {
        const rolling = Math.floor(random() * 101)
        const limited = random() < 0.15
        const read = Go.meter(rolling, now + Math.floor(random() * 5 * HOUR) + MINUTE)
        backend.accounts.set(KEY, {
          rolling: { ...read, status: Match.value(limited).pipe(Match.when(true, () => "rate-limited" as const), Match.orElse(() => read.status)) },
          weekly: Go.meter(Math.floor(random() * 40), now + 3 * DAY),
          monthly: Go.meter(Math.floor(random() * 20), now + 25 * DAY),
        })
      } else if (roll < 0.7) {
        const pace = yield* launch()
        // What the pool knew when it answered: the meter's last answer, while its rolling window had not reset.
        const read = Option.filter(Option.map(Arr.last(backend.served), (served) => served.usage.rolling), (rolling) => Date.parse(rolling.resetsAt) > now)
        if (pace.ok && Option.isSome(read)) {
          expect(read.value.status).toBe("ok")
          expect(read.value.percent).toBeLessThan(90)
        }
        for (const retryAt of Option.toArray(retryOf(pace))) expect(retryAt).toBeGreaterThan(now)
      } else if (roll < 0.8) {
        // A turn the provider refuses with a 429 is held by the pool, never handed back as the provider's error.
        refuse.next = true
        const session = yield* world.session(DIRECTORY, { title: `turn ${step}` })
        yield* world.prompt(session, "work")
        yield* world.advance(100)
        refuse.next = false
        const held = decodeHeld(yield* world.rpc(POOL, "heldSend", { sessionID: session }))
        expect(["held", "ended", "none"]).toContain(Option.getOrElse(Option.fromUndefinedOr(held.state), () => "none"))
        expect(printed(world.logs())).not.toContain(KEY)
      } else {
        yield* world.advance(Math.floor(random() * 30 * MINUTE) + 1)
      }
    }
  }))

seeded("the pool's status, its push plan and its log show OpenCode Go's three meters, and the key appears in none of them", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, launch } = yield* goWorld(seed)
    yield* launch()
    const status = yield* world.rpc(POOL, "status", {})
    expect(status).toMatchObject({ "opencode-go": { accounts: [{ credentialID: "cred_go", reading: { windows: [
      { name: "5h", utilization: 0.99 }, { name: "7d", utilization: 0.1 }, { name: "1mo", utilization: 0.05 },
    ] } }] } })
    const plan = decodePlan(yield* world.rpc(POOL, "push", { action: "plan" }))
    expect(plan.text).toContain("Pool opencode-go: 5h 99%")
    expect(plan.text).toContain("It has no resets to claim: a push lifts only its weekly spend-evenly line there")
    const alerts = yield* world.rpc(POOL, "alerts", {})
    // With no push active, its status names the pool with its meters, each with its reset.
    const idle = decodePlan(yield* world.rpc(POOL, "push", { action: "status" }))
    expect(idle.text).toContain("No push is active")
    expect(idle.text).toMatch(/Pool opencode-go: 5h 99%[^·]*, reset .* · 7d 10%[^·]*, reset .* · 1mo 5%[^·]*, reset /u)
    // Resets asked on OpenCode Go alone are refused with its no-resets sentence; a push without resets starts.
    const goOnly = decodePlan(yield* world.rpc(POOL, "push", { action: "start", goal: "go resets", hours: 1, resets: 2, accounts: ["opencode-go"] }))
    expect(goOnly).toMatchObject({ ok: false })
    expect(goOnly.text).toContain("It has no resets to claim")
    expect(goOnly.text).toContain("Nothing started")
    const plain = decodePlan(yield* world.rpc(POOL, "push", { action: "start", goal: "go work", hours: 1 }))
    expect(plain).toMatchObject({ ok: true })
    expect(printed([status, plan, alerts, idle, goOnly, plain, world.logs()])).not.toContain(KEY)
  }))

seeded("a meter that cannot be read says so in the pool's status: the cause, the last good reading's age and the recheck", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { backend, world, launch } = yield* goWorld(seed)
    yield* launch()
    backend.meter.mode = "junk"
    yield* world.advance(2 * MINUTE)
    yield* launch()
    const status = printed(yield* world.rpc(POOL, "status", {}))
    expect(status).toContain("meter cannot be read (the usage answer did not read): the last good reading, 2 min old, decides starts until it is 10 min old; rechecks ")
    expect(status).not.toContain(KEY)
  }))
