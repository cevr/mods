// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Subagent starts held because a peer of the launch agreement is unusable (legacy), through the orchestrate, wakes and
// kernel plugins on the simulated host: the pool's answers are what its launch world gives with a legacy third peer and
// with one that agrees (mods/pool/memory/launch-world.fixture.ts). The starts read held by their code and peer, and
// their root is woken once after ten minutes, once more in the next hour, and once when the peer agrees again.
import { availableText } from "@dotfiles/opencode-pool/available"
import { NOW, silentPeerWorld } from "@dotfiles/opencode-pool/memory/launch-world.fixture"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Option } from "effect"
import { TestClock } from "effect/testing"
import { liveOnBun } from "../kernel/live.fixture.ts"
import { make } from "../kernel/server.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/held-start.sim.test.ts")
const WORK = "/scratch/held-start"
const PIN = "2026-11-04T15:00:00Z"
const MINUTE = 60_000
const API = { ...POOL_STATUS, methods: {
  pace: POOL_STATUS.methods.pace, started: POOL_STATUS.methods.started,
  reserveLaunch: POOL_STATUS.methods.reserveLaunch, bindLaunch: POOL_STATUS.methods.bindLaunch,
} }

/** What the launch world answers a start, and what `pool_available` says there after it. */
const answerOf = (third: "legacy" | "agrees") =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const launch = yield* silentPeerWorld(third)
    const answer = yield* launch("anthropic", "claude-opus-5-5")
    const mac = yield* Effect.fromNullishOr(launch.pools.get("mac")).pipe(Effect.orDie)
    const pools = yield* mac.available([{ providerID: "anthropic", model: "claude-opus-5-5" }], new Set(), "parent").pipe(Effect.orDie)
    return { answer, said: availableText({ builtAt: NOW, sabbath: Option.none(), pools, unpaced: [], more: [], moreEnds: [] }, NOW) }
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))

seeded("starts held on an unusable (legacy) peer read so, and their root is told once, then hourly, then of the end", ({ seed, expect }) =>
  Effect.gen(function* () {
    const legacy = yield* answerOf("legacy")
    const agrees = yield* answerOf("agrees")
    expect(legacy.answer).toMatchObject({ ok: false, reasonCode: "fleet-unavailable" })
    expect(legacy.said).toContain("anthropic/claude-opus-5-5: HELD: launch agreement unavailable: third: has not installed negotiated launch admission")
    expect(agrees.answer).toMatchObject({ ok: true })

    // Its own retry time is the launch world's clock, not this one's: the caller asks a minute on.
    const { retryAt: _worlds, ...held } = { retryAt: 0, ...legacy.answer }
    let answers: typeof agrees.answer | typeof held = held
    const world = World.make({ seed, start: Date.parse(PIN), script: (request) => {
      if (request.kind === "title") return World.say("Held start")
      if (!request.text.includes("OWNER ASK")) return World.say("WORKER ANSWER")
      for (const id of ["one", "two"])
        if (!request.text.includes(`start-${id}`)) return World.call(`start-${id}`, "subagent", { agent: "worker", description: `Check ${id}`, prompt: "WORKER BRIEF" })
      return World.say("Noted.")
    } })
    const pool = Plugin.define({ id: "fixture.launch-pool", effect: (ctx) => ctx.rpc.register(API, {
      pace: () => Effect.succeed({ ok: true, measured: true, reason: "earlier quote had room" }),
      started: () => Effect.succeed({}),
      reserveLaunch: () => Effect.sync(() => answers),
      bindLaunch: () => Effect.succeed({}),
    }).pipe(Effect.asVoid, Effect.orDie) })
    yield* world.load(Plugins.orchestrate(), { directory: WORK, options: { now: PIN } })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(pool, { directory: WORK })
    yield* world.load(make(liveOnBun), { directory: WORK, options: { codeOnly: false } })
    const root = yield* world.session(WORK)
    const notices = () => world.messages(root).flatMap((message) => {
      if (message.type !== "synthetic" || !message.text.includes("fleet-unavailable")) return []
      return [message.text]
    })
    const replies = () => world.messages(root).filter((message) => message.type === "assistant").length

    yield* world.prompt(root, "OWNER ASK")
    yield* world.until(() => world.messages(root).some((message) => message.type === "assistant" && message.text === "Noted."), MINUTE)
    // What tools.subagents reads of each: the hold's code and peer, never the pace's name.
    const listed = (yield* world.tool(root, "subagents", { action: "list" })).output
    expect(listed.match(/latched \(fleet-unavailable: third: has not installed negotiated launch admission; recheck /g)).toHaveLength(2)
    expect(listed).not.toContain("latched (pace")

    yield* world.advance(8 * MINUTE)
    expect(notices()).toEqual([])
    const before = replies()
    yield* world.advance(5 * MINUTE)
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain("2 subagent starts")
    expect(notices()[0]).toContain("fleet-unavailable: third")
    // The notice wakes the idle root: it answers it.
    expect(replies()).toBeGreaterThan(before)
    yield* world.advance(50 * MINUTE)
    expect(notices()).toHaveLength(1)
    yield* world.advance(15 * MINUTE)
    expect(notices()).toHaveLength(2)

    answers = agrees.answer
    yield* world.advance(5 * MINUTE)
    expect(notices()).toHaveLength(3)
    expect(notices()[2]).toContain("is over")
    yield* world.advance(65 * MINUTE)
    expect(notices()).toHaveLength(3)
  }),
)
