// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Split with pool-openai-send-hold-accounts.sim.test.ts and pool-openai-send-hold-retries.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-openai-send-hold.fixture.ts).
import { Effect, Match, Option } from "effect"
import { FIRST_USAGE_RETRY_MS, FIRST_USAGE_WAIT_MS } from "@dotfiles/opencode-pool/quota"
import * as ChatGPT from "../../sim/chatgpt.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { spentAccount } from "../../tests/fake-chatgpt.ts"
import { decode, DIRECTORY, POOL } from "./pool-openai-send-hold.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-openai-send-hold.sim.test.ts")

seeded("an unavailable usage endpoint delays only three of twenty sends, then a spent reading holds", ({ seed, expect }) =>
  Effect.gen(function* () {
    const model = { providerID: "openai", id: "gpt-6.2-fixture" }
    const account = Provider.accounts(seed, ["sol"]).sol
    const quota = ChatGPT.make()
    const usage = spentAccount(account.access, "never-claim", World.START)
    usage.credits.length = 0
    usage.fiveHourResetAt = World.START + 600_000
    quota.accounts.set("fixture", usage)
    const sent: Array<number> = []
    const asked: Array<number> = []
    let offline = true
    const world = World.make({
      seed, model, latency: [1, 10], script: () => World.say("unused"), provider: { id: "openai", baseURL: "http://127.0.0.1:11",
        handle: () => Effect.sync(() => {
          sent.push(world.now())
          return new Response("data: {\"type\":\"message_stop\"}\n\n")
        }),
      },
      integrations: { openai: [{ id: "cred_sol", label: "Sol", ...account,
        expires: World.START + 86_400_000, methodID: "chatgpt-browser", metadata: { accountID: "fixture" } }] },
    })
    const chatgpt = { ...quota, handle: (request: Request) => Effect.suspend(() => {
      if (request.url !== ChatGPT.USAGE_URL) return quota.handle(request)
      asked.push(world.now())
      if (!offline) return quota.handle(request)
      return Effect.delay(Effect.succeed(new Response("outage", { status: 503 })), 30_000)
    }) }
    const network = Provider.make({ seed, accounts: {}, chatgpt }, world.runtime)
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: DIRECTORY, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0, resets: false,
        usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" },
    })
    const session = yield* world.session(DIRECTORY, { title: "No auxiliary title request" })
    const delays: Array<number> = []
    for (let i = 0; i < 20; i += 1) {
      yield* world.advance(World.START + 9_000 * i - world.now())
      const start = world.now()
      yield* world.prompt(session, `send ${i + 1}`)
      yield* world.until(() => sent.length > i && world.sessions.get(session)?.running === false, FIRST_USAGE_WAIT_MS + 100)
      delays.push(Option.getOrThrow(Option.fromUndefinedOr(sent[i])) - start)
    }
    expect(sent).toHaveLength(20)
    expect(delays.filter((ms) => ms > 0)).toEqual([FIRST_USAGE_WAIT_MS, FIRST_USAGE_WAIT_MS, FIRST_USAGE_WAIT_MS])
    expect(asked).toEqual([World.START, World.START + 63_000, World.START + 126_000])
    offline = false
    yield* world.advance(World.START + 189_000 - world.now())
    yield* world.prompt(session, "endpoint back but the login is spent")
    yield* world.advance(100)
    expect(asked).toHaveLength(4)
    expect(sent).toHaveLength(20)
    expect(yield* world.rpc(POOL, "heldSend", { sessionID: session })).toMatchObject({ state: "held" })
    expect(yield* world.rpc(POOL, "status", {})).toMatchObject({ openai: { accounts: [expect.objectContaining({ measurement: "measured" })] } })
  }))

seeded("a late successful first measure holds the next send while the failed-read cooldown would still be active", ({ seed, expect }) =>
  Effect.gen(function* () {
    const model = { providerID: "openai", id: "gpt-6.2-fixture" }
    const account = Provider.accounts(seed, ["sol"]).sol
    const quota = ChatGPT.make()
    const usage = spentAccount(account.access, "never-claim", World.START)
    usage.credits.length = 0
    usage.fiveHourResetAt = World.START + 60_000
    quota.accounts.set("fixture", usage)
    const requests: Array<number> = []
    const sends: Array<number> = []
    const world = World.make({
      seed, model, latency: [1, 10], script: () => World.say("unused"), provider: { id: "openai", baseURL: "http://127.0.0.1:11",
        handle: () => Effect.sync(() => {
          sends.push(world.now())
          return new Response("data: {\"type\":\"message_stop\"}\n\n")
        }),
      },
      integrations: { openai: [{ id: "cred_sol", label: "Sol", ...account,
        expires: World.START + 86_400_000, methodID: "chatgpt-browser", metadata: { accountID: "fixture" } }] },
    })
    const network = Provider.make({ seed, accounts: {}, chatgpt: { ...quota, handle: (request) => Effect.suspend(() => {
      requests.push(world.now())
      return Effect.delay(quota.handle(request), 2 * FIRST_USAGE_WAIT_MS)
    }) } }, world.runtime)
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: DIRECTORY, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0, resets: false,
        usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" },
    })
    const session = yield* world.session(DIRECTORY, { title: "No auxiliary title request" })
    yield* world.prompt(session, "the first usage reading is slow")
    yield* world.advance(FIRST_USAGE_WAIT_MS + 100)
    expect(sends).toEqual([World.START + FIRST_USAGE_WAIT_MS])
    expect(yield* world.rpc(POOL, "status", {})).toMatchObject({ openai: { accounts: [expect.objectContaining({
      measurement: "unmeasured", usageReadFailure: { failedAt: World.START + FIRST_USAGE_WAIT_MS, nextTryAt: World.START + FIRST_USAGE_WAIT_MS + FIRST_USAGE_RETRY_MS },
    })] } })
    yield* world.advance(FIRST_USAGE_WAIT_MS)
    yield* world.prompt(session, "the late reading is now binding")
    yield* world.advance(100)
    expect(requests).toHaveLength(1)
    expect(sends).toHaveLength(1)
    expect(yield* world.rpc(POOL, "heldSend", { sessionID: session })).toMatchObject({ state: "held" })
    expect(yield* world.rpc(POOL, "status", {})).toMatchObject({ openai: { accounts: [expect.not.objectContaining({ usageReadFailure: expect.anything() })] } })
  }))

seeded("the scheduled scan prunes only send records that ended at least a day ago", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("unused") })
    yield* world.load(Plugins.pool(), { directory: DIRECTORY, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0.1, resets: false,
      limitsFile: "/nonexistent/sim/limits.json" } })
    const day = 86_400_000
    const sessions = ["ses_expired", "ses_young", "ses_held"] as const
    const rows = Option.getOrThrow(Option.fromUndefinedOr(world.storage.get(POOL)))
    for (const [sessionID, offset] of [[sessions[0], -day - 1], [sessions[1], 4_000 - day], [sessions[2], day]] as const)
      rows.set(`held-send/${sessionID}`, { sessionID, providerID: "openai", reasonCode: "account-held", retryAt: World.START + offset })
    const read = (sessionID: string) => world.rpc(POOL, "heldSend", { sessionID })
    expect(yield* read(sessions[0])).toMatchObject({ state: "ended" })
    yield* world.advance(1_500)
    expect(yield* read(sessions[0])).toEqual({})
    expect(yield* read(sessions[1])).toMatchObject({ state: "ended" })
    expect(yield* read(sessions[2])).toMatchObject({ state: "held" })
    yield* world.advance(3_000)
    expect(yield* read(sessions[1])).toMatchObject({ state: "ended" })
    yield* world.advance(3_000)
    expect(yield* read(sessions[1])).toEqual({})
    expect(yield* read(sessions[2])).toMatchObject({ state: "held" })
  }))

for (const transport of ["http", "websocket"] as const)
for (const quotaResult of ["free", "spent", "timeout"] as const)
seeded(`no ${transport} send before a new login's first measure completes or times out (${quotaResult})`, ({ seed, expect }) =>
  Effect.gen(function* () {
    const model = { providerID: "openai", id: "gpt-6.2-fixture" }
    const account = Provider.accounts(seed, ["sol"]).sol
    const quota = ChatGPT.make()
    const usage = spentAccount(account.access, "never-claim", World.START)
    usage.credits.length = 0
    usage.fiveHourResetAt = World.START + 60_000
    if (quotaResult !== "spent") usage.fiveHour = 0
    quota.accounts.set("fixture", usage)
    const delay = 100 + seed % 700
    const sends: Array<number> = []
    const requests: Array<number> = []
    let offline = quotaResult === "timeout"
    const receive = () => sends.push(world.now())
    const wire = Match.value(transport).pipe(
      Match.when("websocket", () => ({ models: [{ ...model, modelID: model.id, limit: { context: 128_000 }, cost: [], settings: { transport: "websocket" as const } }] })),
      Match.when("http", () => ({ provider: { id: model.providerID, baseURL: "http://127.0.0.1:11",
        handle: () => Effect.sync(() => { receive(); return new Response("data: {\"type\":\"message_stop\"}\n\n") }) },
      })),
      Match.exhaustive,
    ) satisfies Partial<World.Options>
    const world = World.make({ seed, model, ...wire, latency: [1, 10], script: () => { receive(); return World.say("synthetic answer") },
      integrations: { openai: [{ id: "cred_sol", label: "Sol", ...account,
        expires: World.START + 86_400_000, methodID: "chatgpt-browser", metadata: { accountID: "fixture" } }] },
    })
    const delayedQuota = { ...quota, handle: (request: Request) => Effect.suspend(() => {
      if (request.url !== ChatGPT.USAGE_URL) return quota.handle(request)
      requests.push(world.now())
      return Match.value(offline).pipe(
        Match.when(true, () => Effect.delay(Effect.succeed(new Response("stalled", { status: 503 })), 30_000)),
        Match.orElse(() => Effect.delay(quota.handle(request), delay)),
      )
    }) }
    const network = Provider.make({ seed, accounts: {}, chatgpt: delayedQuota }, world.runtime)
    const plugin = Plugins.pool(new Map(), Plugins.network(network))
    const second = `${DIRECTORY}-second`
    for (const directory of [DIRECTORY, second]) yield* world.load(plugin, {
      directory, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0, resets: false,
        usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" },
    })
    const one = yield* world.session(DIRECTORY, { title: "No auxiliary title request" })
    const two = yield* world.session(second, { title: "No auxiliary title request" })
    yield* world.prompt(one, "first sign-in send")
    yield* world.prompt(two, "another send for the same login")
    yield* world.advance(delay - 1)
    expect(sends).toEqual([])
    expect(requests).toHaveLength(1)
    const firstAt = Option.getOrThrow(Option.fromUndefinedOr(requests[0]))
    if (quotaResult === "timeout") {
      yield* world.advance(firstAt + FIRST_USAGE_WAIT_MS - 1 - world.now())
      expect(sends).toEqual([])
    }
    yield* world.advance(2_000)
    if (quotaResult === "spent") {
      expect(sends).toEqual([])
      // Placed, the start whose first measure read the spent window is held by the hold that reading left on the login;
      // the other, waiting on the same measure, by the pool's pace on that reading (its window at its limit), as every
      // placed provider's is.
      expect(yield* world.rpc(POOL, "heldSend", { sessionID: one })).toMatchObject({ state: "held", hold: { reasonCode: "account-held" } })
      expect(yield* world.rpc(POOL, "heldSend", { sessionID: two })).toMatchObject({ state: "held", hold: { reasonCode: "quota-limit" } })
    } else {
      const safeAt = Match.value(quotaResult).pipe(Match.when("timeout", () => firstAt + FIRST_USAGE_WAIT_MS), Match.orElse(() => firstAt + delay))
      expect(sends).toHaveLength(2)
      expect(sends.every((at) => at >= safeAt)).toBe(true)
    }
    expect(requests).toHaveLength(1)
    if (quotaResult === "spent") return
    const status = yield* world.rpc(POOL, "status", {})
    const measurement = Match.value(offline).pipe(Match.when(true, () => "unmeasured"), Match.orElse(() => "measured"))
    const failedAt = firstAt + FIRST_USAGE_WAIT_MS
    const nextTryAt = failedAt + FIRST_USAGE_RETRY_MS
    const failure = Match.value(offline).pipe(
      Match.when(true, () => ({ usageReadFailure: { failedAt, nextTryAt } })),
      Match.orElse(() => ({})),
    )
    expect(status).toMatchObject({ openai: { accounts: [expect.objectContaining({ measurement, ...failure })] } })
    offline = false
    // Back, the endpoint reports the 5-hour window it is in now (the first one ended at its reset): a reading the pace
    // may place on. One reporting a reset already past is no evidence, and a placed login is not sent on it.
    usage.fiveHourResetAt = world.now() + 5 * 3_600_000
    yield* world.prompt(one, "a subsequent attempt, still inside the cooldown when the endpoint had stalled")
    yield* world.until(() => sends.length === 3, 2_000)
    expect(requests).toHaveLength(1)
    if (quotaResult === "timeout") {
      yield* world.advance(nextTryAt - world.now())
      yield* world.prompt(one, "a subsequent attempt after the cooldown")
      yield* world.until(() => sends.length === 4, 2_000)
      expect(requests).toHaveLength(2)
    }
  }))

seeded("the send hold is held or ended until admission, even across a restart", ({ seed, expect }) =>
  Effect.gen(function* () {
    const model = { providerID: "openai", id: "gpt-6.2-fixture" }
    const account = Provider.accounts(seed, ["sol"]).sol
    const quota = ChatGPT.make()
    const usage = spentAccount(account.access, "never-claim", World.START)
    usage.credits.length = 0
    const reported = World.START + 5_000 + 1_000 * (seed % 17)
    const retryAt = reported + 1_001
    usage.fiveHourResetAt = reported
    quota.accounts.set("fixture", usage)
    const sends: Array<number> = []
    // The old host leaves retry to its caller, so crossing the deadline
    // does not itself produce a new admission.
    const world = World.make({
      seed, sendRefusal: false, model, latency: [1, 10], script: () => World.say("synthetic answer"),
      provider: { id: model.providerID, baseURL: "http://127.0.0.1:11", handle: () => Effect.sync(() => {
        sends.push(world.now())
        if (world.now() < retryAt - 1) return new Response("synthetic reset not ready", { status: 429 })
        return new Response("data: {\"type\":\"message_stop\"}\n\n")
      }) },
      integrations: { openai: [{ id: "cred_sol", label: "Sol", ...account,
        expires: World.START + 86_400_000, methodID: "chatgpt-browser", metadata: { accountID: "fixture" } }] },
    })
    const network = Provider.make({ seed, accounts: {}, chatgpt: quota }, world.runtime)
    yield* world.load(Plugins.pool(new Map(), Plugins.network(network)), {
      directory: DIRECTORY, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0, resets: false,
        usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" },
    })
    const sessionID = yield* world.session(DIRECTORY, { title: "No auxiliary title request" })
    const read = () => world.rpc(POOL, "heldSend", { sessionID })
    expect(decode(yield* world.rpc(POOL, "pace", { providerID: model.providerID, model: model.id, dispatch: true }))).toMatchObject({ ok: false, retryAt })
    yield* world.prompt(sessionID, "held original")
    yield* world.advance(retryAt - world.now() - 1)
    expect(sends).toEqual([])
    const hold = { sessionID, providerID: "openai", retryAt, reasonCode: "account-held" }
    expect(yield* read()).toMatchObject({ hold })
    yield* world.advance(1)
    expect(sends).toEqual([])
    expect(yield* read()).toEqual({ state: "ended", hold })
    yield* world.restart
    expect(yield* read()).toEqual({ state: "ended", hold })
    usage.fiveHour = 0
    usage.fiveHourResetAt = retryAt + 3_600_000
    yield* world.prompt(sessionID, "retry explicitly")
    yield* world.until(() => sends.length === 1, 1_000)
    expect(sends[0]).toBe(retryAt)
    yield* world.until(() => world.sessions.get(sessionID)?.running === false, 1_000)
    expect(sends).toHaveLength(1)
    expect(yield* read()).toEqual({})
  }))
