// A boxed child's session deleted in each phase of its box's life, each phase held on the fake until the delete is in:
// queued, while the pass's record write is in flight, mid-create, mid-carry in, ready, mid-carry out of its hand-back
// (whose work cannot leave), after that hand-back failed, mid-rm, and while the removal's record write is in flight.
// After the holds open and the passes run, no box of that child is listed, it got at most one create and one rm per
// box made, and the record no longer names it.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Deferred, Effect, Fiber, Layer, Match, Option } from "effect"
import { fakeInstabox } from "./fake.ts"
import type { Instabox } from "./instabox.ts"
import { type BoxRecord, memoryRecord } from "./record.ts"
import { BoxFailed, Boxes } from "./service.ts"
import { layer } from "./supervisor.ts"

const SESSION = "ses_2f8a7c1e3ffeX9qLmZt0aBcDeF"

type Phase = "queued-write" | "queued" | "record-write" | "create" | "carry-in" | "ready" | "carry-out" | "hand-back-failed" | "rm" | "removing-write"
const PHASES: ReadonlyArray<Phase> = ["queued", "record-write", "create", "carry-in", "ready", "carry-out", "hand-back-failed", "rm", "removing-write"]

/** One run: the phase held until the delete is in, then every hold open and the passes run. */
const deletedIn = (phase: Phase) =>
  Effect.gen(function* () {
    const fake = fakeInstabox()
    const reached = yield* Deferred.make<void>()
    const open = yield* Deferred.make<void>()
    const hold = (here: Phase) => Effect.when(Effect.andThen(Deferred.succeed(reached, void 0), Deferred.await(open)), Effect.succeed(here === phase))
    const seam: Instabox = {
      ...fake,
      create: (spec) => Effect.andThen(hold("create"), fake.create(spec)),
      remove: (box) => Effect.andThen(hold("rm"), fake.remove(box)),
    }
    const memory = memoryRecord()
    const record = {
      read: memory.read,
      write: (next: BoxRecord) =>
        Effect.andThen(
          hold(
            Option.getOrElse(
              Option.orElse(
                Option.map(Option.liftPredicate(next, (written) => written.boxes.some((entry) => entry.phase === "creating")), (): Phase => "record-write"),
                () => Option.map(Option.liftPredicate(next, (written) => written.boxes.some((entry) => entry.phase === "removing")), (): Phase => "removing-write"),
              ),
              (): Phase => "queued-write",
            ),
          ),
          memory.write(next),
        ),
    }
    const carry = {
      into: () => hold("carry-in"),
      out: () => Effect.andThen(hold("carry-out"), Effect.fail(new BoxFailed({ reason: "nothing can leave this box" }))),
    }
    const boxes = Context.get(yield* Layer.build(layer(seam, { cap: 2, root: "h1", record, carry })), Boxes)
    yield* boxes.request(SESSION, { secrets: [] })
    const passes = Effect.ignore(Effect.all([boxes.reconcile(), boxes.reconcile()], { concurrency: "unbounded" }))
    if (phase === "queued") yield* boxes.sessionDeleted(SESSION)
    else if (phase === "ready" || phase === "hand-back-failed") {
      yield* passes
      if (phase === "hand-back-failed") yield* Effect.ignore(boxes.handBack(SESSION))
      yield* boxes.sessionDeleted(SESSION)
    } else {
      // The phase's hold is reached by a pass (or the hand-back), the delete comes in, then the hold opens.
      // carry-out: the hand-back's; rm and removing-write: the first delete's removal, a second delete (the sweep's) comes in.
      const driver = Match.value(phase).pipe(
        Match.when("carry-out", () => Effect.andThen(passes, Effect.ignore(boxes.handBack(SESSION)))),
        Match.whenOr("rm", "removing-write", () => Effect.andThen(passes, Effect.ignore(boxes.sessionDeleted(SESSION)))),
        Match.orElse(() => passes),
      )
      const running = yield* Effect.forkChild(driver)
      yield* Deferred.await(reached)
      const deleting = yield* Effect.forkChild(boxes.sessionDeleted(SESSION))
      yield* Effect.yieldNow
      yield* Deferred.succeed(open, void 0)
      yield* Fiber.join(running)
      yield* Effect.ignore(Fiber.join(deleting))
    }
    yield* Deferred.succeed(open, void 0)
    for (let pass = 0; pass < 3; pass++) yield* Effect.ignore(boxes.reconcile())
    const creates = fake.calls.filter((call) => call.op === "create").length
    const rms = fake.calls.filter((call) => call.op === "remove").length
    const left = (yield* memory.read).boxes.map((entry) => entry.session)
    return { phase, listed: (yield* fake.list()).map((box) => box.name), recorded: left, rmPerCreate: rms === creates, creates: Math.min(creates, 1) }
  })

/**
 * The hand-back's caller interrupted mid-carry-out (the host ends the idle hook of a session it deletes), then the
 * delete: its removal is not left half done, holding every later pass.
 */
const handBackInterrupted = Effect.gen(function* () {
  const fake = fakeInstabox()
  const reached = yield* Deferred.make<void>()
  const open = yield* Deferred.make<void>()
  const carry = { into: () => Effect.void, out: () => Effect.andThen(Effect.andThen(Deferred.succeed(reached, void 0), Deferred.await(open)), Effect.fail(new BoxFailed({ reason: "nothing can leave this box" }))) }
  const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, root: "h1", carry })), Boxes)
  yield* boxes.request(SESSION, { secrets: [] })
  yield* boxes.reconcile()
  const handing = yield* Effect.forkChild(boxes.handBack(SESSION))
  yield* Deferred.await(reached)
  yield* Fiber.interrupt(handing)
  yield* boxes.sessionDeleted(SESSION)
  yield* Deferred.succeed(open, void 0)
  const passed = yield* Effect.timeoutOption(Effect.all([boxes.reconcile(), boxes.reconcile(), boxes.reconcile()], { discard: true }).pipe(Effect.ignore), "2 seconds")
  return { passed: Option.isSome(passed), listed: (yield* fake.list()).map((box) => box.name), rms: fake.calls.filter((call) => call.op === "remove").length }
})

describe("a boxed child deleted in each phase of its box's life", () => {
  it.live("its hand-back's caller interrupted mid-carry-out, then deleted: the passes go on, its box goes with one rm", () =>
    Effect.gen(function* () {
      expect(yield* handBackInterrupted).toEqual({ passed: true, listed: [], rms: 1 })
    }).pipe(Effect.scoped),
  )

  for (const phase of PHASES)
    it.live(`deleted ${phase}: its box goes, one rm per box made, the record no longer names it`, () =>
      Effect.gen(function* () {
        const ran = yield* deletedIn(phase)
        expect(ran).toEqual({ phase, listed: [], recorded: [], rmPerCreate: true, creates: Number(phase !== "queued") })
      }).pipe(Effect.scoped),
    )
})
