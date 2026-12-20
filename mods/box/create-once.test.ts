// One create per boxed child, one rm per removal (BoxPerSubagent.tla OneCreatePerChild, OneRemovePerBox; the real run
// of verify-pair-1220c: a first kernel cell during the create led to a second create, a remove and a third create, and
// each rm was issued twice in the same second).
// - A reconcile whose provider list was taken before the start's create (a waiting call's pass, the loop's) must not
//   requeue the start: the list is stale, not a lost box.
// - The hand-back's removal and a reconcile's pass that both reach the removing box issue one rm between them.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Deferred, Effect, Fiber, Layer } from "effect"
import { fakeInstabox } from "./fake.ts"
import type { Instabox } from "./instabox.ts"
import { Boxes } from "./service.ts"
import { layer } from "./supervisor.ts"
import { memoryRecord } from "./record.ts"

const SESSION = "ses_2f8a7c1e3ffeX9qLmZt0aBcDeF"

const boxesOf = (instabox: Instabox) => Effect.map(Layer.build(layer(instabox, { cap: 2, root: "h1" })), (services) => Context.get(services, Boxes))

describe("one create per boxed child, one rm per removal", () => {
  it.live("a reconcile whose list was taken before the create does not requeue the start: one create, no remove", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      // The first list answers what the provider showed when it was asked, but only once the gate opens.
      const gate = yield* Deferred.make<void>()
      let lists = 0
      const slow: Instabox = {
        ...fake,
        list: () =>
          Effect.gen(function* () {
            lists += 1
            const seen = yield* fake.list()
            if (lists === 1) yield* Deferred.await(gate)
            return seen
          }),
      }
      const boxes = yield* boxesOf(slow)
      yield* boxes.request(SESSION, { secrets: [] })
      // A waiting call's pass lists first (no box yet) and stalls; the start's pass creates the box meanwhile.
      const stale = yield* Effect.forkChild(boxes.reconcile())
      yield* Effect.yieldNow
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      yield* Deferred.succeed(gate, void 0)
      yield* Fiber.join(stale)
      yield* boxes.reconcile()
      yield* boxes.reconcile()
      expect(fake.calls.filter((call) => call.op === "create").length).toBe(1)
      expect(fake.calls.filter((call) => call.op === "remove")).toEqual([])
      expect((yield* boxes.state(SESSION)).status).toBe("running")
    }).pipe(Effect.scoped),
  )

  it.live("the hand-back's removal and a reconcile that reaches the removing box issue one rm", () =>
    Effect.gen(function* () {
      // Each call into the box takes a moment, as an ssh does: both passes check what must leave before either rm.
      const fake = fakeInstabox()
      // The hand-back's first call into the box, once armed: the loop's passes start while it is in flight.
      const inBox = yield* Deferred.make<void>()
      const armed = { now: false }
      const boxes = yield* boxesOf({
        ...fake,
        exec: (box, argv, stdin) =>
          Effect.andThen(
            Effect.andThen(Effect.when(Deferred.succeed(inBox, void 0), Effect.sync(() => armed.now)), Effect.sleep("20 millis")),
            fake.exec(box, argv, stdin),
          ),
        remove: (box) => Effect.andThen(Effect.sleep("50 millis"), fake.remove(box)),
      })
      yield* boxes.request(SESSION, { secrets: [] })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      // The loop's pass comes while the hand-back's removal checks what must leave the box.
      const later = Effect.andThen(Deferred.await(inBox), boxes.reconcile())
      armed.now = true
      yield* Effect.all([boxes.handBack(SESSION), later, later], { concurrency: "unbounded", discard: true })
      yield* boxes.reconcile()
      expect(fake.calls.filter((call) => call.op === "remove").length).toBe(1)
      expect(fake.boxes.size).toBe(0)
    }).pipe(Effect.scoped),
  )

  it.live("the start's pass, the loop's and a waiting call's arriving together while the create runs make one create, 20 times over", () =>
    Effect.gen(function* () {
      for (let round = 0; round < 20; round++) {
        const fake = fakeInstabox()
        // The create runs a while (the provider makes the box) while the other passes arrive; a list takes its time too,
        // as instabox ls does, so the passes interleave.
        const made = yield* Deferred.make<void>()
        const slow: Instabox = { ...fake, list: () => Effect.andThen(Effect.yieldNow, fake.list()), create: (spec) => Effect.andThen(Deferred.await(made), fake.create(spec)) }
        // The record is a file: each write takes its time before it is durable (record.ts fileRecord).
        const memory = memoryRecord()
        const filed = { read: memory.read, write: (next: Parameters<typeof memory.write>[0]) => Effect.andThen(Effect.yieldNow, memory.write(next)) }
        const boxes = Context.get(yield* Layer.build(layer(slow, { cap: 2, root: "h1", record: filed })), Boxes)
        yield* boxes.request(SESSION, { secrets: [] })
        const passes = yield* Effect.forkChild(Effect.all([boxes.reconcile(), boxes.reconcile(), boxes.reconcile()], { concurrency: "unbounded" }))
        yield* Effect.yieldNow
        yield* Deferred.succeed(made, void 0)
        yield* Effect.ignore(Fiber.join(passes))
        expect({ round, creates: fake.calls.filter((call) => call.op === "create").length }).toEqual({ round, creates: 1 })
        expect((yield* boxes.state(SESSION)).status).toBe("running")
      }
    }).pipe(Effect.scoped),
  )
})
