// OpenCode Go in the pool, on the world's fake usage endpoint (sim/go.ts; nothing reaches opencode.ai): a hundred
// subagent launches at 99% of the rolling window are all held, then all admitted once it reopens, one at a time, on
// one usage read per minute; and random readings, launches, refusals and clock moves never admit a launch while a
// window says rate-limited or stands at its hold line, never wake one before its reset, and never error.
// Split with pool-go-meters.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-go.fixture.ts).
import { Array as Arr, Effect, Option } from "effect"
import { LAUNCH_SPACING_MS } from "@dotfiles/opencode-pool/launch-queue"
import * as Go from "../../sim/go.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { retryOf, KEY, MINUTE, HOUR, DAY, goWorld } from "./pool-go.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-go.sim.test.ts")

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
