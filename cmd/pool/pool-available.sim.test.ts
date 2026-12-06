// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// pool_available on generated pool states: what it says a start of a model gets is what the start then gets (open: not
// held; held: held, until the same time), it names no login, it changes nothing the pool holds, and it answers at once.
import { timeText } from "@dotfiles/opencode-pool/available"
import { Array as Arr, Effect, Option } from "effect"
import type { FakeQuota } from "../../tests/fake-anthropic.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { DAY, decodePace, fixture, fleet, HOUR, POOL, refunds, WORK } from "./pool-reset-backed-pace.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-available.sim.test.ts")

export const MODELS = ["claude-opus-5-5", "claude-fable-5"] as const
/** Login names as an owner's are: an email, an account id. The answer must name neither. */
const NAMES = ["owner.one@example.com", "acct-7f3e9c", "second.login@example.org"]


/** A seeded generator in [0, 1). */
const randomOf = (seed: number) => {
  let state = (seed * 2654435761) >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** A use share, as often past the even line and spent as not. */
const share = (random: () => number) => Math.min(1, Math.round(Math.sqrt(random()) * 105) / 100)

/** A generated host: one to three logins, each at its own 5-hour, weekly and Fable use. */
export const generated = (seed: number): Record<string, FakeQuota> => {
  const random = randomOf(seed)
  const count = 1 + Math.floor(random() * 3)
  return Object.fromEntries(NAMES.slice(0, count).map((name) => [name, {
    fiveHour: { utilization: share(random), resetAt: World.START + 2 * HOUR },
    sevenDay: { utilization: share(random), resetAt: World.START + 3.5 * DAY },
    fable: { utilization: share(random), resetAt: World.START + 3.5 * DAY, ofWeekly: 0.5 },
  }]))
}

/** The verdict line of `model` in an answer. */
export const verdictOf = (text: string, model: string) =>
  Option.fromUndefinedOr(text.split("\n").find((line) => line.startsWith("  ") && line.slice(2, line.indexOf(": ")).split(", ").includes(`anthropic/${model}`)))

export const ask = (world: World.World, session: string) =>
  Effect.map(world.tool(session, "pool_available", { models: MODELS.map((model) => `anthropic/${model}`) }), (answer) => String(answer.output))

/** What the pool holds that a call could change: its accounts, holds and readings, its fleet's starts, its resets. */
const digest = (world: World.World) => Effect.all([world.rpc(POOL, "status", {}), world.rpc(POOL, "fleet", {}), world.rpc(POOL, "resets", {})])

seeded("on a generated host, pool_available says what a start of each model then gets, names no login and changes nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const made = fixture(generated(seed), refunds)
    const { world } = yield* fleet(made)
    const root = yield* world.session(WORK, { title: "Orchestrator" })
    const before = yield* digest(world)
    const started = world.runtime.now()
    const text = yield* ask(world, root)
    expect(world.runtime.now() - started).toBeLessThan(1_000)
    expect(yield* digest(world)).toEqual(before)
    // Counts and shares only: no login's name, email, token or path.
    for (const name of NAMES) expect(text).not.toContain(name)
    expect(text).not.toMatch(/@|sim-access|sim-refresh|\/Users\/|credential/u)
    // The start of one model, chosen by the seed, gets what the answer said.
    const model = Arr.getUnsafe(MODELS, seed % MODELS.length)
    const line = verdictOf(text, model)
    expect(Option.isSome(line)).toBe(true)
    const said = Option.getOrElse(line, () => "")
    const launch = decodePace(yield* world.rpc(POOL, "reserveLaunch", { providerID: "anthropic", model, sessionID: root, launchID: `law-${seed}` }))
    if (said.includes(": runs")) expect(launch.ok).toBe(true)
    if (said.includes(": held until ")) {
      expect(launch.ok).toBe(false)
      if (!launch.ok) expect(said).toContain(`held until ${timeText(launch.retryAt)}:`)
    }
    // Unknown only where a start reads a meter first: never said as open.
    if (said.includes(": unknown")) expect(said).not.toContain(": runs")
  }))

seeded("pool_available is built once a minute: calls inside it get the same answer, a later one or a hold set rebuilds it", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture({ [Arr.getUnsafe(NAMES, 0)]: { fiveHour: { utilization: 0.1, resetAt: World.START + 2 * HOUR }, sevenDay: { utilization: 0.1, resetAt: World.START + 3.5 * DAY } } }, refunds)
    const { world } = yield* fleet(made)
    const root = yield* world.session(WORK, { title: "Orchestrator" })
    const asOf = (text: string) => Arr.getUnsafe(text.split("\n"), 0).replace(/ \(.*$/u, "")
    const first = yield* ask(world, root)
    for (const _ of [1, 2, 3]) {
      yield* world.advance(15_000)
      const again = yield* ask(world, root)
      expect(asOf(again)).toBe(asOf(first))
      expect(again).toMatch(/\(\d+ s ago\)/u)
    }
    yield* world.advance(16_000)
    const later = yield* ask(world, root)
    expect(asOf(later)).not.toBe(asOf(first))
    // The 5-hour window spent: the next reading holds the login, and the next call is built again at once.
    made.reading[Arr.getUnsafe(NAMES, 0)] = { fiveHour: { utilization: 1, resetAt: World.START + 2 * HOUR }, sevenDay: { utilization: 0.1, resetAt: World.START + 3.5 * DAY } }
    yield* world.advance(7_000)
    const held = yield* ask(world, root)
    expect(asOf(held)).not.toBe(asOf(later))
    expect(Option.getOrElse(verdictOf(held, "claude-opus-5-5"), () => "")).toContain(": held until ")
  }))

seeded("a model whose logins were never read is unknown, never open", ({ expect }) =>
  Effect.gen(function* () {
    const made = fixture(generated(1), refunds)
    const { world } = yield* fleet(made, { sweepMinutes: 0 })
    const root = yield* world.session(WORK, { title: "Orchestrator" })
    expect(Option.getOrElse(verdictOf(yield* ask(world, root), "claude-opus-5-5"), () => "")).toContain(": unknown: its logins are not listed yet")
    // A provider's pace with no model lists the logins and reads no meter: listed, never read.
    yield* world.rpc(POOL, "pace", { providerID: "anthropic" })
    yield* world.advance(61_000)
    const text = yield* ask(world, root)
    for (const model of MODELS) expect(Option.getOrElse(verdictOf(text, model), () => "")).toMatch(/: unknown: a start reads \d+ login meters? first \(never read\)/u)
  }))
