// Launch decisions and `pool_available` across peer states (memory/launch-world.fixture.ts): a silent peer is
// skipped on every paced provider and `pool_available` says starts run naming the skipped peer (never "no time opens
// it"); an unusable peer (legacy or clock-skewed) holds starts and `pool_available` says HELD until it answers again.
import { Array as Arr, Effect, Option, Ref } from "effect"
import { expect, it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { availableText } from "../available.ts"
import { Peers, PeerUnreachable } from "../service.ts"
import { asked, NOW, silentPeerWorld, type Third } from "./launch-world.fixture.ts"

const MINUTE = 60_000
const THIRDS: ReadonlyArray<Third> = ["agrees", "silent", "refuses", "skewed", "legacy"]
const STARTS = [["anthropic", "claude-opus-5-5"], ["opencode-go", "deepseek-v4-pro"]] as const

/** Every start's answer in a world, in order: two at once in time, a retry, and one five minutes on; with the asks the third host got. */
const decisions = (third: Third, look: boolean) => Effect.gen(function* () {
  const launch = yield* silentPeerWorld(third)
  const said = new Array<string>()
  for (const [providerID, model] of STARTS) {
    for (const [id, retry, wait] of [["one", false, 0], ["two", false, 0], ["three", true, 0], ["four", false, 5 * MINUTE]] as const) {
      yield* TestClock.adjust(wait)
      const mac = Option.fromNullishOr(launch.pools.get("mac"))
      if (look) yield* Effect.forEach(Option.toArray(mac), (pool) => pool.available([{ providerID, model }], new Set(), "parent"))
      const { ok, reason, reasonCode: code } = { reasonCode: "-", ...(yield* launch(providerID, model, id, retry)) }
      said.push(`${providerID} ${id}: ${ok} ${code} ${asked.third} ${reason}`)
    }
  }
  return said
})

it.effect("what each start is answered, and what its peers are asked, is as it was before the hold was told of", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const all = yield* Effect.forEach(THIRDS, (third) => Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const plain = yield* Effect.scoped(decisions(third, false))
    yield* TestClock.setTime(NOW)
    // Asking `pool_available` before each start changes none of them.
    expect(yield* Effect.scoped(decisions(third, true))).toEqual(plain)
    return { third, plain }
  }))
  expect(all).toMatchSnapshot()
}))

/** The anthropic line of `pool_available` on the launching host. */
const lineOf = (world: Effect.Success<ReturnType<typeof silentPeerWorld>>, model = "anthropic/claude-opus-5-5") => Effect.gen(function* () {
  const mac = yield* Effect.fromNullishOr(world.pools.get("mac"))
  const at = model.indexOf("/")
  const pools = yield* mac.available([{ providerID: model.slice(0, at), model: model.slice(at + 1) }], new Set(), "parent")
  const text = availableText({ builtAt: NOW, sabbath: Option.none(), pools, unpaced: [], more: [], moreEnds: [] }, NOW)
  return Option.getOrElse(Arr.findFirst(text.split("\n"), (line) => line.trim().startsWith(`${model}:`)), () => text)
})

it.effect("pool_available says a silent peer is skipped and starts run, never prints no time opens it, and clears once it answers", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const down = yield* Ref.make(true)
  const pools = new Map<string, Effect.Success<ReturnType<typeof silentPeerWorld>>["pools"]>()
  const silent = new PeerUnreachable({ peer: "third", message: "no answer in 15s" })
  const third = Effect.gen(function* () {
    if (yield* Ref.get(down)) return yield* silent
    return yield* Effect.fromNullishOr(pools.get("world")?.get("third")).pipe(Effect.mapError(() => silent))
  })
  const via = Peers.of({
    names: ["third"],
    report: () => Effect.flatMap(third, (pool) => pool.report),
    lease: (_name, message) => Effect.flatMap(third, (pool) => pool.lease(message)),
    push: () => Effect.fail(silent),
  })
  const world = yield* silentPeerWorld("agrees", NOW, Option.some(via))
  pools.set("world", world.pools)
  const mac = yield* Effect.fromNullishOr(world.pools.get("mac"))
  // List logins and read quota as a live host has before the poll finds the peer silent.
  for (const providerID of ["anthropic", "openai", "opencode-go"]) yield* mac.pace(providerID)

  const before = yield* mac.changes
  yield* mac.poll
  expect(yield* mac.changes).toBeGreaterThan(before)
  for (const model of ["anthropic/claude-opus-5-5", "openai/gpt-6.1-sol", "opencode-go/deepseek-v4-pro"]) {
    const polled = yield* lineOf(world, model)
    expect(polled).toContain("runs")
    expect(polled).toContain("launch agreement skipped third: no answer in 15s")
    expect(polled).not.toContain("HELD")
    expect(polled).not.toContain("no time opens it")
  }

  // Starts run on every paced provider, naming the skipped peer.
  expect(yield* world("anthropic", "claude-opus-5-5")).toMatchObject({ ok: true, reason: expect.stringContaining("launch agreement skipped third: no answer in 15s") })
  expect(yield* world("openai", "gpt-6.1-sol")).toMatchObject({ ok: true, reason: expect.stringContaining("launch agreement skipped third: no answer in 15s") })

  yield* Ref.set(down, false)
  yield* TestClock.adjust(MINUTE)
  const skipped = yield* mac.changes
  yield* mac.poll
  expect(yield* mac.changes).toBeGreaterThan(skipped)
  const recovered = yield* lineOf(world, "opencode-go/deepseek-v4-pro")
  expect(recovered).toContain("runs")
  expect(recovered).not.toContain("skipped")
  expect(recovered).not.toContain("HELD")
}).pipe(Effect.scoped))

it.effect("pool_available says a start would be held by a legacy peer, and runs again once it upgrades", () => Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const old = yield* Ref.make(true)
  const pools = new Map<string, Effect.Success<ReturnType<typeof silentPeerWorld>>["pools"]>()
  const missing = new PeerUnreachable({ peer: "third", message: "not a peer" })
  const third = Effect.suspend(() => Effect.fromNullishOr(pools.get("world")?.get("third")).pipe(Effect.mapError(() => missing)))
  const via = Peers.of({
    names: ["third"],
    report: () => Effect.gen(function* () {
      const report = yield* Effect.flatMap(third, (pool) => pool.report)
      if (!(yield* Ref.get(old))) return report
      const { launchProtocol: _version, ...legacy } = report
      return legacy
    }),
    lease: (_name, message) => Effect.flatMap(third, (pool) => pool.lease(message)),
    push: () => Effect.fail(missing),
  })
  const world = yield* silentPeerWorld("agrees", NOW, Option.some(via))
  pools.set("world", world.pools)
  const mac = yield* Effect.fromNullishOr(world.pools.get("mac"))

  // No start was tried yet: the host's own poll found the peer legacy.
  const before = yield* mac.changes
  yield* mac.poll
  expect(yield* mac.changes).toBeGreaterThan(before)
  for (const model of ["anthropic/claude-opus-5-5", "openai/gpt-6.1-sol", "opencode-go/deepseek-v4-pro"]) {
    const polled = yield* lineOf(world, model)
    expect(polled).toContain("HELD")
    expect(polled).toContain("third: has not installed negotiated launch admission")
    expect(polled).toContain("no time opens it")
    expect(polled).not.toContain("runs")
  }

  // And after a start was held on it, as the start was.
  expect(yield* world("anthropic", "claude-opus-5-5")).toMatchObject({ ok: false, reasonCode: "fleet-unavailable" })
  expect(yield* lineOf(world)).toContain("launch agreement unavailable: third: has not installed negotiated launch admission")

  yield* Ref.set(old, false)
  yield* TestClock.adjust(MINUTE)
  const held = yield* mac.changes
  yield* mac.poll
  expect(yield* mac.changes).toBeGreaterThan(held)
  expect(yield* lineOf(world)).not.toContain("HELD")
  expect(yield* world("anthropic", "claude-opus-5-5", "two")).toMatchObject({ ok: true })
}).pipe(Effect.scoped))
