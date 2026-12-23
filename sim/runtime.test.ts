// The runtime alone: time moves only by `advance`, a timer fires once at its
// instant, same-instant timers and ready fibers take an order the seed picks,
// and a run that waits on time says so instead of hanging.
import { describe, expect } from "bun:test"
import { simulationTest } from "./seed.ts"
import { Duration, Effect, Exit, Fiber, Stream } from "effect"
import { line, lineWith, makeRuntime, plain, record } from "./runtime.ts"

/** 2026-01-01T00:00:00Z. */
const START = 1_767_225_600_000
const runtimeOf = (seed: number) => makeRuntime({ seed, start: START, log: () => void 0, fired: () => void 0 })

/** The order six one-second sleeps end in, on one seed. */
const timersOn = (seed: number) =>
  Effect.gen(function* () {
    const runtime = runtimeOf(seed)
    const order: Array<number> = []
    for (let index = 0; index < 6; index += 1) runtime.fork(Effect.sleep("1 second").pipe(Effect.map(() => void order.push(index))))
    yield* runtime.advance(1_000)
    return order.join(",")
  })

/** The order three fibers' steps interleave in, on one seed. */
const fibersOn = (seed: number) =>
  Effect.gen(function* () {
    const runtime = runtimeOf(seed)
    const seen: Array<string> = []
    for (const name of ["a", "b", "c"])
      runtime.fork(Stream.range(1, 4).pipe(Stream.runForEach((n) => Effect.sync(() => void seen.push(`${name}${n}`)).pipe(Effect.andThen(Effect.yieldNow)))))
    yield* runtime.settle
    return seen.join(" ")
  })

describe("a value as the world keeps it", () => {
  simulationTest(
    "plain JSON: what JSON drops is dropped, what it cannot hold is its text, and a record is an object or empty",
    Effect.sync(() => {
      const kept = plain({ a: 1, gone: void 0, own: { toJSON: () => "its text" }, deep: [{ n: Number.NaN }] })
      expect(Object.keys(record(kept))).toEqual(["a", "own", "deep"])
      expect(line(kept)).toBe('{"a":1,"own":"its text","deep":[{"n":null}]}')
      expect(plain(1n)).toBe("1")
      expect(record({ a: { b: void 0 } })).toStrictEqual({ a: {} })
      expect([record([1]), record("text"), record(Number.NaN)]).toEqual([{}, {}, {}])
    }),
  )

  simulationTest(
    "a line holds its head, then the data's own fields over it, and the head alone when the data is no object or not JSON",
    Effect.sync(() => {
      const head = { t: 5, kind: "check" }
      expect(lineWith(head, { id: "a", gone: void 0 })).toBe('{"t":5,"kind":"check","id":"a"}')
      expect(lineWith(head, { kind: "own" })).toBe('{"t":5,"kind":"own"}')
      expect([lineWith(head, [1]), lineWith(head, "text"), lineWith(head, { big: 1n })]).toEqual(Array.from({ length: 3 }, () => '{"t":5,"kind":"check"}'))
    }),
  )
})

describe("the runtime", () => {
  simulationTest(
    "a sleep ends only when the clock is advanced past it, and at its own instant",
    Effect.gen(function* () {
      const runtime = runtimeOf(1)
      const woke: Array<number> = []
      runtime.fork(
        Effect.sleep("10 seconds").pipe(
          Effect.andThen(Effect.clockWith((clock) => clock.currentTimeMillis)),
          Effect.map((at) => void woke.push(at)),
        ),
      )
      yield* runtime.advance(9_999)
      expect(woke).toEqual([])
      yield* runtime.advance(5_000)
      expect(woke).toEqual([START + 10_000])
      expect(runtime.now()).toBe(START + 14_999)
    }),
  )

  simulationTest(
    "timers due at one instant fire in an order the seed picks, the same for the same seed",
    Effect.gen(function* () {
      const orders = yield* Effect.forEach(
        Array.from({ length: 20 }, (_, seed) => seed),
        timersOn,
      )
      expect(yield* timersOn(3)).toBe(orders[3])
      expect(new Set(orders).size).toBeGreaterThan(5)
    }),
  )

  simulationTest(
    "fibers interleave in an order the seed picks",
    Effect.gen(function* () {
      const orders = yield* Effect.forEach(
        Array.from({ length: 10 }, (_, seed) => seed),
        fibersOn,
      )
      expect(new Set(orders).size).toBeGreaterThan(1)
      expect(yield* fibersOn(7)).toBe(orders[7])
    }),
  )

  simulationTest(
    "a run that needs time fails at once, naming why, and a fiber that never ends stays unended",
    Effect.gen(function* () {
      const runtime = runtimeOf(1)
      // A timer on the world's clock: the run cannot end without an advance.
      const exit = yield* Effect.exit(runtime.run(Effect.clockWith((clock) => clock.sleep(Duration.seconds(1)))))
      expect(Exit.isFailure(exit) && String(exit.cause)).toContain("waits on time")
      const fiber = runtime.fork(Effect.never)
      yield* runtime.settle
      expect(fiber.pollUnsafe()).toBeUndefined()
      runtime.fork(Fiber.interrupt(fiber))
      yield* runtime.settle
      expect(fiber.pollUnsafe()).toBeDefined()
    }),
  )
})
