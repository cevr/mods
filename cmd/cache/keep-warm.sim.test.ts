// Keep-warm through the real plugin seam (`cmd/cache/server.ts`'s `make`), on the
// simulated host and its clock, each test at 20 seeds. A parent session's turn
// ends with a 100k prefix cached; its subagent then runs a 3-hour shell call;
// the parent waits on it. The ping is a fake (the simulated host offers no
// `session.generate`; the real ping's request is held to the session's
// cached prefix by the http.request guard, cmd/cache/server.test.ts): it reads
// the whole prefix and writes its own short prompt.
//
// The numbers (Opus-like prices, USD per million tokens: input 5, read 0.5,
// write 6.25 for 5 minutes and 10 for an hour, output 25), a 100k prefix:
// - an hour's cache: a ping costs $0.0507, a rewrite $0.95: the parent is
//   pinged at 54m25s after its request and every 54m25s after it (108m50s,
//   163m15s), three pings and none else; a server restart between two pings
//   loses none;
// - five minutes: a ping costs $0.0507 against a $0.575 rewrite, and nothing
//   says when the subagent ends, so pings stay within one rewrite: 11 of
//   them, every 4 minutes (at 4m through 44m), then the cache lapses. With
//   the 3-hour end known, 44 pings ($2.23) would outweigh it from the start
//   (mods/cache/keep-warm.test.ts).
import { Effect, Option, Schema } from "effect"
import * as Memory from "@dotfiles/opencode-cache/memory/request-log"
import type { RequestInfo } from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { make } from "./server.ts"

const { seeded } = simulationRunner("cmd/cache/keep-warm.sim.test.ts")

const MINUTE = 60_000
const WORK = "/scratch/work"
const TASK = "Run the long check."
const USAGE = { input: 100, read: 90_000, write: 10_000 }

const Body = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
const decodeBody = Schema.decodeUnknownOption(Body)
const encodeBody = Schema.encodeSync(Body)
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const catalog = (ttl: string): World.CatalogModel => ({
  ...World.ANTHROPIC_MODEL,
  modelID: World.ANTHROPIC_MODEL.id,
  limit: { context: 200_000 },
  cost: [{ input: 5, output: 25, cache: { read: 0.5, write: 6.25 } }],
  settings: { cache: { ttl } },
})

/** The subagent's first request calls a 3-hour shell; every other answer is a line. */
const script = (request: RequestInfo) => {
  const text = jsonText(request.body["messages"] ?? [])
  if (text.includes(TASK) && !text.includes("tool_result")) return { kind: "ok" as const, tool: { name: "shell", input: { command: "sleep 10800", background: false } }, usage: USAGE }
  return { kind: "ok" as const, text: "done", usage: USAGE }
}

/** The breakpoints the fork writes for the model's `settings.cache.ttl` (packages/ai's Anthropic lowering), stood in. */
const loadMarkers = (world: World.World, ttl: string) => {
  // The request as OpenCode hands it to `http.response`, its body still readable (the simulated provider read it).
  const sentBodies = new Map<string, string>()
  return world.load({
    id: "sim.cache-markers",
    effect: (ctx) =>
      Effect.all([
        ctx.session.hook("http.request", (event) =>
          Effect.promise(() => event.request.clone().text()).pipe(
            Effect.map((text) =>
              Option.map(decodeBody(text), (body) => {
                const marked = encodeBody({ ...body, cache_control: { type: "ephemeral", ttl } })
                sentBodies.set(event.sessionID, marked)
                Object.assign(event, { request: new Request(event.request.url, { method: "POST", headers: event.request.headers, body: marked }) })
              }),
            ),
          ),
        ),
        ctx.session.hook("http.response", (event) =>
          Effect.sync(() => {
            Option.map(Option.fromNullishOr(sentBodies.get(event.sessionID)), (marked) =>
              Object.assign(event, { request: new Request(event.request.url, { method: "POST", headers: event.request.headers, body: marked }) }),
            )
          }),
        ),
      ]).pipe(Effect.asVoid),
  }, { directory: WORK })
}

const run = (seed: number, ttl: string, restartAt: Option.Option<number>) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("done"), models: [catalog(ttl)], anthropic: { accounts: {}, anonymous: true, script } })
    const pings: Array<number> = []
    const spent: Array<number> = []
    const start = world.now()
    yield* loadMarkers(world, ttl)
    yield* world.load(
      make(
        () => Memory.layer(Memory.make()),
        () => ({
          ping: () => Effect.sync(() => {
            pings.push(world.now())
            return Option.some({ read: 100_000, write: 40, cost: 0.0507 })
          }),
          spent: (_sessionID, usage) => Effect.sync(() => void spent.push(usage.cost)),
        }),
      ),
      { directory: WORK },
    )
    const parent = yield* world.session(WORK)
    yield* world.prompt(parent, "Start the check and wait for it.")
    yield* world.advance(MINUTE / 6)
    const asked = world.now()
    const child = yield* world.session(WORK, { parentID: parent })
    yield* world.prompt(child, TASK)
    if (Option.isSome(restartAt)) {
      yield* world.advance(restartAt.value - (world.now() - start))
      yield* world.restart
    }
    yield* world.advance(3 * 60 * MINUTE + 10 * MINUTE - (world.now() - start))
    return { pings: pings.map((at) => at - start), spent, asked: asked - start }
  })

/** The parent's request went out within the first seconds: pings are read to the second. */
const minutes = (ms: ReadonlyArray<number>) => ms.map((at) => Math.round(at / 1_000) / 60)

seeded("a parent waiting 3 hours on a subagent with an hour's cache is pinged near 55, 110 and 165 minutes, and never else", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { pings, spent } = yield* run(seed, "1h", Option.none())
    expect(pings).toHaveLength(3)
    const [first = 0, second = 0, third = 0] = pings
    // Each 54m25s after the request before it (lifetime less its margin, 5m35s): the first after the parent's own.
    expect(first).toBeGreaterThan(54 * MINUTE)
    expect(first).toBeLessThan(55 * MINUTE)
    expect(second - first).toBe(54 * MINUTE + 25_000)
    expect(third - second).toBe(54 * MINUTE + 25_000)
    expect(minutes([second, third]).map(Math.round)).toEqual([109, 163])
    // Each ping's cost goes to the pool as a keep-warm request.
    expect(spent).toEqual([0.0507, 0.0507, 0.0507])
  }),
)

seeded("a restart between two pings loses no schedule and doubles no ping", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { pings } = yield* run(seed, "1h", Option.some(80 * MINUTE))
    expect(pings).toHaveLength(3)
    const [first = 0, second = 0, third = 0] = pings
    expect(second - first).toBe(54 * MINUTE + 25_000)
    expect(third - second).toBe(54 * MINUTE + 25_000)
  }),
)

seeded("with a 5-minute cache and no known end, pings stay within one rewrite: 11, every 4 minutes, then it lapses", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { pings } = yield* run(seed, "5m", Option.none())
    expect(pings).toHaveLength(11)
    for (let index = 1; index < pings.length; index++) expect((pings[index] ?? 0) - (pings[index - 1] ?? 0)).toBe(4 * MINUTE)
    // 11 x $0.0507 = $0.557 <= $0.575, a twelfth would pass it.
    expect((pings.at(-1) ?? 0) - (pings[0] ?? 0)).toBe(40 * MINUTE)
  }),
)

// A subagent whose turn ends waiting on its own background shell (the daily riff 2026-12-14): the fork withholds its
// report while that shell runs (a shell not started detached holds it), and the shell's end wakes it again. Its
// 5-minute cache is kept warm until then, a restart inside the lifetime included; once it finishes, nothing more.
const SHELL_TASK = "Start the long check in the background and wait for it."
const SHELL_MS = 25 * MINUTE

const waitingScript = (request: RequestInfo) => {
  const text = jsonText(request.body["messages"] ?? [])
  if (text.includes(SHELL_TASK) && !text.includes("tool_result") && !text.includes("finished (exit"))
    return { kind: "ok" as const, tool: { name: "shell", input: { command: `sleep ${SHELL_MS / 1_000}`, background: true } }, usage: USAGE }
  return { kind: "ok" as const, text: "done", usage: USAGE }
}

const waitingRun = (seed: number, restartAfterIdle: Option.Option<number>) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("done"), models: [catalog("5m")], anthropic: { accounts: {}, anonymous: true, script: waitingScript } })
    const pings: Array<{ readonly sessionID: string; readonly at: number }> = []
    yield* loadMarkers(world, "5m")
    yield* world.load(
      make(
        () => Memory.layer(Memory.make()),
        () => ({
          ping: (sessionID) => Effect.sync(() => {
            pings.push({ sessionID, at: world.now() })
            return Option.some({ read: 100_000, write: 40, cost: 0.0507 })
          }),
          spent: () => Effect.void,
        }),
      ),
      { directory: WORK },
    )
    const parent = yield* world.session(WORK)
    yield* world.prompt(parent, "Start the check and wait for it.")
    yield* world.advance(MINUTE / 6)
    const child = yield* world.session(WORK, { parentID: parent })
    yield* world.prompt(child, SHELL_TASK)
    const asked = world.now()
    // Its turn starts the shell and ends within the first seconds.
    yield* world.advance(MINUTE / 6)
    if (Option.isSome(restartAfterIdle)) {
      yield* world.advance(restartAfterIdle.value)
      yield* world.restart
    }
    yield* world.advance(asked + 60 * MINUTE - world.now())
    return { child: pings.flatMap((ping) => Option.toArray(Option.liftPredicate(ping.at - asked, () => ping.sessionID === child))) }
  })

/** No gap of a whole lifetime between the child's turn and its shell's end: each ping within the 5 minutes after the last. */
const keptWarm = (pings: ReadonlyArray<number>) => {
  const before = pings.filter((at) => at < SHELL_MS)
  return [0, ...before, SHELL_MS].every((at, index, all) => index === 0 || at - (all[index - 1] ?? 0) < 5 * MINUTE)
}

seeded("a subagent waiting on its own background shell is pinged within each 5 minutes until the shell wakes it, and never after it finishes", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { child } = yield* waitingRun(seed, Option.none())
    expect(keptWarm(child)).toBe(true)
    // The shell's end wakes it; that turn ends with nothing of its own running: it reports and is done.
    expect(child.filter((at) => at > SHELL_MS + MINUTE)).toEqual([])
  }),
)

seeded("a restart inside its cache's lifetime keeps the waiting subagent's schedule", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { child } = yield* waitingRun(seed, Option.some(2 * MINUTE))
    expect(keptWarm(child)).toBe(true)
    expect(child.filter((at) => at > SHELL_MS + MINUTE)).toEqual([])
  }),
)
