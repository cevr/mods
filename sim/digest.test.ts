import { describe, expect } from "bun:test"
import { Effect, Stream } from "effect"
import { captureSeedDigest, sha256Hex } from "./digest.ts"
import { simulationTest } from "./seed.ts"
import * as World from "./world.ts"

const scenario = (seed: number, extraRecord = false) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: () => World.say("ok") })
    for (const label of ["a", "b", "c"])
      world.runtime.fork(
        Stream.range(1, 3).pipe(
          Stream.runForEach((step) =>
            Effect.sync(() => {
              world.record("step", { label, step })
            }).pipe(Effect.andThen(Effect.yieldNow)),
          ),
        ),
      )
    world.runtime.fork(Effect.sleep("10 millis").pipe(Effect.andThen(Effect.sync(() => world.record("wake", { n: 1 })))))
    world.runtime.fork(Effect.sleep("10 millis").pipe(Effect.andThen(Effect.sync(() => world.record("wake", { n: 2 })))))
    yield* world.advance(10)
    if (extraRecord) world.record("extra", { flag: true })
  })

describe("sim schedule and trace digest law", () => {
  simulationTest(
    "same seed yields identical schedule and trace digests; different seeds diverge",
    Effect.gen(function* () {
      const first = yield* captureSeedDigest(scenario(7))
      const replay = yield* captureSeedDigest(scenario(7))
      expect(replay.digest).toEqual(first.digest)
      expect(first.digest.schedule).toHaveLength(64)
      expect(first.digest.trace).toHaveLength(64)
      const schedules = new Set<string>()
      for (let seed = 1; seed <= 8; seed += 1) {
        const captured = yield* captureSeedDigest(scenario(seed))
        schedules.add(captured.digest.schedule)
      }
      expect(schedules.size).toBeGreaterThan(2)
    }),
  )

  simulationTest(
    "an altered trace changes the trace digest even under the same schedule",
    Effect.gen(function* () {
      const base = yield* captureSeedDigest(scenario(3, false))
      const altered = yield* captureSeedDigest(scenario(3, true))
      expect(altered.digest.schedule).toBe(base.digest.schedule)
      expect(altered.digest.trace).not.toBe(base.digest.trace)
      expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }),
  )
})
