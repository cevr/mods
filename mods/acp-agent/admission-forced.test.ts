// An orchestrator's force on an agy start (owner, Dec 20, q486: "Force those"), on the acp-agent's side: the pool's
// gate answers a forced start (by its session) with the widths that apply to it and the force's words; the start's
// law then passes the week's even line as the pool's forced start does (pace.ts `liftEvenLine`), never the five
// hours' hold line; a start already latched on the width opens at its next look once the force is recorded.
import { describe, expect, test } from "bun:test"
import { Clock, Context, Deferred, Duration, Effect, Fiber, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { Admission, admit, type LawInput, type PoolWidth, type Seat, WIDTH_RECHECK_MS } from "./admission.ts"
import { done, layer as doubles, makeSeen, poolLaw } from "./memory/doubles.ts"
import * as Model from "./model.ts"

const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")
const FORCED = "past the week's even line by its orchestrator's force (gemini: 0 running across hosts, the agy logins admit 0 now)"

const seat = (label: string, running: number): Seat => ({ label, running, signedOut: false, outUntil: Option.none(), unavailable: Option.none() })
const widths = (each: Readonly<Record<string, number>>, forced: Option.Option<string> = Option.none()): Option.Option<PoolWidth> => {
  const answer: PoolWidth = { allowed: true, text: "gemini: admitted", logins: Object.entries(each).map(([label, width]) => ({ label, width, text: `${label} ${width}` })) }
  return Option.some(Option.match(forced, { onNone: () => answer, onSome: (words) => ({ ...answer, forced: words }) }))
}

describe("an agy start its orchestrator forced", () => {
  test("the start tells its law it is forced, and its admission says the force in the pool's words", () => {
    const asked: Array<boolean> = []
    const law = (input: LawInput) => {
      asked.push(input.forced)
      return poolLaw(input)
    }
    const admitted = admit({ now: WEDNESDAY_NOON, logins: [seat("main", 0)], place: KNOWLTON, pool: widths({ main: 1 }, Option.some(FORCED)), law })
    expect(admitted).toEqual(Admission.cases.Admitted.make({ label: "main", forced: FORCED }))
    admit({ now: WEDNESDAY_NOON, logins: [seat("main", 0)], place: KNOWLTON, pool: widths({ main: 1 }), law })
    expect(asked).toEqual([true, false])
  })
})

describe("a latched agy start and a force that arrives later", () => {
  effectTest(
    "a start latched on the width opens at its next look once its run is forced; another session stays held",
    Effect.gen(function* () {
      yield* TestClock.setTime(WEDNESDAY_NOON)
      const seen = yield* makeSeen
      const gate = yield* Deferred.make<boolean>()
      yield* Deferred.succeed(gate, true)
      const services = yield* Layer.build(Layer.provide(Model.layer(), doubles(seen, [done("Forced work done.", 1, 1)], Effect.asVoid(Deferred.await(gate)))))
      const workers = Context.get(services, Model.Workers)
      yield* Ref.set(seen.widths, widths({ main: 0 }))
      const start = (sessionID: string) => Effect.gen(function* () {
        const held = yield* Ref.make<ReadonlyArray<string>>([])
        const fiber = yield* Effect.forkChild(workers.turn({
          model: Option.none(), sessionID, prompt: "do it", text: () => Effect.void,
          hold: (reason, until) => Effect.andThen(Ref.update(held, (all) => [...all, reason]), Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(Math.max(until - now, 0))))),
        }))
        for (let step = 0; step < 2000 && (yield* Ref.get(held)).length === 0; step += 1) yield* Effect.yieldNow
        return { fiber, held }
      })
      const kid = yield* start("ses_kid")
      const other = yield* start("ses_other")
      expect([(yield* Ref.get(kid.held)).length, (yield* Ref.get(other.held)).length]).toEqual([1, 1])
      const turn = kid.fiber
      // The orchestrator's force is recorded: the pool answers this session's start with the forced widths.
      yield* Ref.set(seen.forced, new Map([["ses_kid", Option.getOrThrow(widths({ main: 1 }, Option.some(FORCED)))]]))
      yield* TestClock.adjust(Duration.millis(WIDTH_RECHECK_MS))
      expect(yield* Fiber.join(turn)).toMatchObject({ tokens: { input: 1, output: 1 } })
      expect(yield* Ref.get(seen.pool)).toContain("started ses_kid")
      // The other session's run is not forced: it looked again and is held again.
      expect((yield* Ref.get(other.held)).length).toBeGreaterThanOrEqual(2)
      expect(yield* Ref.get(seen.pool)).not.toContain("started ses_other")
      yield* Fiber.interrupt(other.fiber)
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    hangGuard("in-memory"),
  )
})
