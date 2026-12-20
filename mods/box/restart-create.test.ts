// A box whose create call went with a home restart is still being made when the home comes back: the home waits for
// it (its calls wait, nothing is carried into it yet) and adopts it once made, one create for the child; one still
// "creating" past the wait is removed and made again once. A session deleted while its box is being removed (its
// hand-back under way, its work unable to leave) has its box removed all the same.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { fakeInstabox, type FakeInstabox } from "./fake.ts"
import { boxNameOf, ROOT_HOST } from "./instabox.ts"
import { memoryRecord } from "./record.ts"
import { BoxFailed, Boxes } from "./service.ts"
import { layer, type SupervisorOptions } from "./supervisor.ts"

const SESSION = "ses_2f8a7c1e3ffeX9qLmZt0aBcDeF"
const NAME = boxNameOf(SESSION, ROOT_HOST, "h1")

const boxesOf = (fake: FakeInstabox, options: SupervisorOptions) => Effect.map(Layer.build(layer(fake, options)), (services) => Context.get(services, Boxes))

/** A home whose create call is in flight when it is killed: the box is listed "creating" and stays so (instabox makes it). */
const killedDuringCreate = (fake: FakeInstabox, record: SupervisorOptions["record"]) =>
  Effect.gen(function* () {
    const made = yield* Deferred.make<void>()
    const hanging = {
      ...fake,
      create: (spec: Parameters<FakeInstabox["create"]>[0]) =>
        Effect.andThen(fake.create(spec), Effect.sync(() => void Object.assign(fake.boxes.get(spec.name) ?? {}, { creating: true }))).pipe(Effect.andThen(Deferred.succeed(made, void 0)), Effect.andThen(Effect.never)),
    }
    const first = yield* boxesOf(hanging, { cap: 2, root: "h1", record })
    yield* first.request(SESSION, { secrets: [] })
    const pass = yield* Effect.forkChild(first.reconcile())
    // Killed with its create call in flight: the box is listed "creating" and goes on being made without it.
    yield* Deferred.await(made)
    yield* Fiber.interrupt(pass)
  })

describe("a box being made across a home restart", () => {
  it.live("the home back waits for a box still being made, carries nothing in yet, and adopts it once made: one create", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const record = memoryRecord()
      yield* killedDuringCreate(fake, record)
      const carried: Array<string> = []
      const again = yield* boxesOf(fake, { cap: 2, root: "h1", record, carry: { into: (box) => Effect.sync(() => void carried.push(box)), out: () => Effect.void } })
      yield* again.reconcile()
      expect(carried).toEqual([])
      expect(yield* again.tool(SESSION, { tool: "shell", argv: ["echo", "in-box"] })).toEqual({ kind: "waited", reason: "box-creating" })
      Object.assign(fake.boxes.get(NAME) ?? {}, { creating: false })
      yield* again.reconcile()
      expect(carried).toEqual([NAME])
      expect(yield* again.tool(SESSION, { tool: "shell", argv: ["echo", "in-box"] })).toMatchObject({ kind: "ran", exitCode: 0 })
      expect(fake.calls.filter((call) => call.op === "create").length).toBe(1)
    }).pipe(Effect.scoped),
  )

  it.effect("a box still \"creating\" past the wait is removed and made again, once", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const record = memoryRecord()
      yield* killedDuringCreate(fake, record)
      const again = yield* boxesOf(fake, { cap: 2, root: "h1", record, createWaitMs: 30 })
      yield* again.reconcile()
      yield* TestClock.adjust("31 millis")
      yield* again.reconcile()
      yield* again.reconcile()
      expect(fake.calls.filter((call) => call.op === "remove").map((call) => call.box)).toEqual([NAME])
      expect(fake.calls.filter((call) => call.op === "create").length).toBe(2)
      expect((yield* again.state(SESSION)).status).toBe("running")
    }).pipe(Effect.scoped),
  )

  it.live("a session deleted while its hand-back cannot carry its work out has its box removed, once", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const boxes = yield* boxesOf(fake, { cap: 2, root: "h1", carry: { into: () => Effect.void, out: () => Effect.fail(new BoxFailed({ reason: "no head to carry" })) } })
      yield* boxes.request(SESSION, { secrets: [] })
      yield* boxes.reconcile()
      yield* Effect.ignore(boxes.handBack(SESSION))
      // Its work could not leave: a hand-back keeps the box.
      expect([...fake.boxes.keys()]).toEqual([NAME])
      yield* boxes.sessionDeleted(SESSION)
      yield* boxes.reconcile()
      yield* boxes.reconcile()
      expect([...fake.boxes.keys()]).toEqual([])
      expect(fake.calls.filter((call) => call.op === "remove").length).toBe(1)
    }).pipe(Effect.scoped),
  )
})
