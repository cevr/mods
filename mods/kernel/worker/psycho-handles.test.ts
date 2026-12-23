// Whose call a handle's method makes, on psychoscript's evaluator: the cell's that calls it, open or run on past its turn
// (the end-to-end law on both engines: tests/cell-handles-after-turn.test.ts). So a cell that was stopped makes none, even
// while another cell is open. The host is the test's: each call waits until the test answers it.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Deferred, Effect, FiberSet, Layer, Option, Schedule } from "effect"
import { FetchHttpClient } from "effect/http"
import { it } from "effect-bun-test"
import type { Json } from "../frame.ts"
import { makePsychoEvaluator } from "./psycho.ts"

const TOOLS = ["slow", "handles.list", "handles.get", "handles.wait", "handles.cancel"].map((id) => ({ id, description: id }))
const OPEN: Json = { state: "open" }

/** An evaluator whose host's calls are kept, each with the cell it was made for, until the test answers it. */
const evaluatorOf = Effect.gen(function* () {
  const services = yield* Effect.context<Layer.Success<typeof BunServices.layer> | Layer.Success<typeof FetchHttpClient.layer>>()
  const run = yield* FiberSet.makeRuntimePromise()
  const calls: Array<{ readonly made: string; readonly answer: Deferred.Deferred<Json> }> = []
  let opened = 0
  const evaluator = makePsychoEvaluator(services, () => Effect.void)(
    {
      call: (name, _input, _mark, cell) => {
        const answer = Deferred.makeUnsafe<Json>()
        calls.push({ made: (cell ?? "no cell") + " " + name, answer })
        return run(Deferred.await(answer))
      },
      current: () => Option.some("c" + ++opened),
    },
    ".",
  )
  const runsOn = Option.getOrThrow(Option.fromUndefinedOr(evaluator.runsOn))
  const made = () => calls.map((each) => each.made)
  /** Answers call `name` of cell `cell` once it is made. */
  const answers = (call: string, value: Json) =>
    Effect.sync(() => calls.findLast((each) => each.made === call)).pipe(
      Effect.flatMap((found) => Option.match(Option.fromUndefinedOr(found), { onNone: () => Effect.fail("never made: " + call + ", of " + made().join(", ")), onSome: (each) => Deferred.succeed(each.answer, value) })),
      Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 150 }),
      Effect.orDie,
    )
  /** Cell 1 holds a call's handle, outlives its turn waiting on `slow`, then runs `use`; cell 2 opens and waits on `slow` too. */
  const besideOpen = (use: string) =>
    Effect.gen(function* () {
      const first = evaluator.evaluate("const h = await tools.handles.handle('h_1')\nawait tools.slow({})\n" + use, TOOLS, [])
      yield* answers("c1 handles.list", { handles: [{ id: "h_1", tool: "slow" }] })
      yield* answers("c1 handles.get", OPEN)
      yield* Effect.repeat(Effect.sync(made), { schedule: Schedule.spaced("20 millis"), until: (all) => all.includes("c1 slow"), times: 150 })
      yield* Effect.sync(() => void runsOn.outlive())
      const second = evaluator.evaluate("await tools.slow({})", TOOLS, [])
      yield* Effect.repeat(Effect.sync(made), { schedule: Schedule.spaced("20 millis"), until: (all) => all.includes("c2 slow"), times: 150 })
      yield* answers("c1 slow", 1)
      return { first, second }
    })
  return { runsOn, made, answers, besideOpen }
}).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer)))

describe("whose call a handle's method makes (psychoscript)", () => {
  it.scopedLive("a cell that runs on makes it as its own, not the open cell's", () =>
    Effect.gen(function* () {
      const { made, answers, besideOpen } = yield* evaluatorOf
      yield* besideOpen("await h.wait(5)\nawait h.refresh()")
      yield* answers("c1 handles.wait", OPEN)
      yield* Effect.repeat(Effect.sync(made), { schedule: Schedule.spaced("20 millis"), until: (all) => all.length === 6, times: 150 })
      expect(made()).toEqual(["c1 handles.list", "c1 handles.get", "c1 slow", "c2 slow", "c1 handles.wait", "c1 handles.get"])
    }), 15_000)

  it.scopedLive("a stopped cell's is refused, another cell open: the method's next call never reaches the host", () =>
    Effect.gen(function* () {
      const { runsOn, made, answers, besideOpen } = yield* evaluatorOf
      // `stop` cancels, then reads: the cell is stopped between the two.
      const { first, second } = yield* besideOpen("await h.stop()")
      yield* Effect.repeat(Effect.sync(made), { schedule: Schedule.spaced("20 millis"), until: (all) => all.length === 5, times: 150 })
      runsOn.stop("c1")
      yield* Effect.promise(() => first)
      yield* answers("c1 handles.cancel", {})
      // The open cell's end: what the cancel's answer set off ran before it.
      yield* answers("c2 slow", 1)
      yield* Effect.promise(() => second)
      expect(made()).toEqual(["c1 handles.list", "c1 handles.get", "c1 slow", "c2 slow", "c1 handles.cancel"])
    }), 15_000)
})
