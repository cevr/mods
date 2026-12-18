// The runtime alone: time moves only by `advance`, a timer fires once at its
// instant, same-instant timers and ready fibers take an order the seed picks,
// and a run that waits on time says so instead of hanging.
import { describe, expect } from "bun:test"
import { simulationTest } from "./seed.ts"
import { DateTime, Duration, Effect, Exit, Fiber, Option, Queue, References, Schema, Stream } from "effect"
import { line, makeRuntime, plain, record } from "./runtime.ts"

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

  simulationTest(
    "tracing is disabled by default and opt-in via tracing: true, and pure runs build zero layers or turns",
    Effect.gen(function* () {
      const quiet = runtimeOf(1)
      const flags = yield* quiet.run(
        Effect.gen(function* () {
          return {
            enabled: yield* References.TracerEnabled,
            timing: yield* References.TracerTimingEnabled,
          }
        }),
      )
      expect(flags).toEqual({ enabled: false, timing: false })
      expect(quiet.counters().layersBuilt).toBe(0)
      expect(quiet.counters().eventLoopTurns).toBe(0)

      const traced = makeRuntime({ seed: 1, start: START, tracing: true, log: () => void 0, fired: () => void 0 })
      const tracedFlags = yield* traced.run(
        Effect.gen(function* () {
          return {
            enabled: yield* References.TracerEnabled,
            timing: yield* References.TracerTimingEnabled,
          }
        }),
      )
      expect(tracedFlags).toEqual({ enabled: true, timing: true })
      expect(traced.counters().layersBuilt).toBe(0)
    }),
  )

  simulationTest(
    "line, plain and record preserve exact JSON wire semantics without Schema round trips",
    Effect.sync(() => {
      interface Cyclic {
        readonly a: number
        self?: Cyclic
      }
      const circular: Cyclic = { a: 1 }
      circular.self = circular
      const shared = { x: 1 }
      const withToJson = { toJSON: () => ({ ok: true, drop: void 0 }) }
      const omittedToJson = { toJSON: () => void 0 }
      const throwingToJson = {
        toJSON: () => Option.getOrThrow(Option.none()),
      }
      const nullProto: { k: string } = Object.assign(Object.create(null), { k: "v" })
      const zero = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Null))("null")

      expect(plain("hi")).toBe("hi")
      expect(plain(42)).toBe(42)
      expect(plain(-0)).toBe(0)
      expect(Object.is(plain(-0), 0)).toBe(true)
      expect(plain(Number.NaN)).toBe(zero)
      expect(plain(Number.POSITIVE_INFINITY)).toBe(zero)
      expect(plain(true)).toBe(true)
      expect(plain(zero)).toBe(zero)
      expect(plain(void 0)).toBe("undefined")
      expect(plain(12n)).toBe("12")
      expect(plain(() => 1)).toContain("1")
      expect(plain(Symbol("s"))).toBe("Symbol(s)")
      expect(plain(DateTime.toDateUtc(DateTime.makeUnsafe(0)))).toBe("1970-01-01T00:00:00.000Z")
      expect(plain(withToJson)).toEqual({ ok: true })
      expect(plain(omittedToJson)).toBe("[object Object]")
      expect(plain({ a: 1, b: void 0, c: () => 1, d: Symbol("s"), e: omittedToJson, f: withToJson })).toEqual({ a: 1, f: { ok: true } })
      expect(plain([1, void 0, () => 1, Symbol("s"), Number.NaN, omittedToJson, withToJson])).toEqual([1, zero, zero, zero, zero, zero, { ok: true }])
      expect(plain({ first: shared, second: shared })).toEqual({ first: { x: 1 }, second: { x: 1 } })
      expect(plain(circular)).toBe("[object Object]")
      expect(plain({ bad: 12n })).toBe("[object Object]")
      expect(plain(throwingToJson)).toBe("[object Object]")
      expect(plain(nullProto)).toEqual({ k: "v" })

      expect(line({ a: 1, b: void 0, esc: 'a"b\nc\t\u0001' })).toBe('{"a":1,"esc":"a\\"b\\nc\\t\\u0001"}')
      expect(line("emoji: \uD83D\uDE00 lone: \uD800")).toBe('"emoji: \uD83D\uDE00 lone: \\ud800"')
      expect(line(void 0)).toBe('"undefined"')
      expect(line(12n)).toBe('"12"')
      expect(line(circular)).toBe('"[object Object]"')

      expect(record({ a: 1, b: void 0 })).toEqual({ a: 1 })
      expect(record([1, 2])).toEqual({})
      expect(record("nope")).toEqual({})
      expect(record(void 0)).toEqual({})
      expect(record(circular)).toEqual({})
    }),
  )

  simulationTest(
    "a timer fire settles hand-offs through an outer-scheduler queue inside advance",
    Effect.gen(function* () {
      const runtime = runtimeOf(1)
      const queue = yield* Queue.unbounded<string>()
      const seen: Array<string> = []
      runtime.fork(
        Queue.take(queue).pipe(
          Effect.map((item) => {
            seen.push(item)
          }),
        ),
      )
      runtime.fork(Effect.sleep("1 second").pipe(Effect.andThen(Queue.offer(queue, "tick"))))
      yield* runtime.advance(1_000)
      expect(seen).toEqual(["tick"])
    }),
  )
})
