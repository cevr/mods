// An orchestrator's force on an agy start (owner, Dec 20, q486: "Force those"), on the acp-agent's side: the pool's
// gate answers a forced start (by its session) with the widths that apply to it and the force's words; the start's
// law then passes the week's even line as the pool's forced start does (pace.ts `liftEvenLine`), never the five
// hours' hold line; a start already latched on the width opens at its next look once the force is recorded.
import { describe, expect, test } from "bun:test"
import { Context, Deferred, Duration, Effect, Fiber, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { accountOf, afterRead, LoginRead, type LoginSeen } from "@dotfiles/opencode-pool/antigravity/logins"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { Admission, admit, type LawInput, type PoolWidth, type Seat, WIDTH_RECHECK_MS } from "./admission.ts"
import { done, layer as doubles, makeSeen } from "./memory/doubles.ts"
import * as Model from "./model.ts"
import { agyLaw } from "./opencode/law.ts"

const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")
const HOUR = 3_600_000
/** Two days into the week: its even line stands near 30%. */
const WEEK_RESET = WEDNESDAY_NOON + 5 * 24 * HOUR
const FORCED = "past the week's even line by its orchestrator's force (gemini: 0 running across hosts, the agy logins admit 0 now)"

const seat = (label: string, running: number): Seat => ({ label, running, signedOut: false, outUntil: Option.none(), unavailable: Option.none() })
const widths = (each: Readonly<Record<string, number>>, forced?: string): Option.Option<PoolWidth> =>
  Option.some({ allowed: true, text: "gemini: admitted", logins: Object.entries(each).map(([label, width]) => ({ label, width, text: `${label} ${width}` })), ...(forced === undefined ? {} : { forced }) })
const readAt = (used7: number, used5: number): LoginSeen =>
  afterRead({ label: "main", history: [], last: Option.none(), failedSince: Option.none() }, WEDNESDAY_NOON, LoginRead.cases.Read.make({ windows: [
    { group: "gemini", label: "Gemini Models", span: "7d", used: used7 / 100, resetAt: WEEK_RESET },
    { group: "gemini", label: "Gemini Models", span: "5h", used: used5 / 100, resetAt: WEDNESDAY_NOON + 4 * HOUR },
  ] }))
const lawOn = (seen: LoginSeen, forced: boolean) =>
  agyLaw({ now: WEDNESDAY_NOON, model: Option.none(), labels: ["main"], forced, logins: [{ label: "main", live: 0, room: 1, refused: [], account: Option.some(accountOf(seen, WEDNESDAY_NOON)) }] })

describe("an agy start its orchestrator forced", () => {
  test("the start tells its law it is forced, and its admission says the force in the pool's words", () => {
    const asked: Array<boolean> = []
    const law = (input: LawInput) => {
      asked.push(input.forced)
      return agyLaw(input)
    }
    const admitted = admit({ now: WEDNESDAY_NOON, logins: [seat("main", 0)], place: KNOWLTON, pool: widths({ main: 1 }, FORCED), law })
    expect(admitted).toEqual(Admission.cases.Admitted.make({ label: "main", forced: FORCED }))
    admit({ now: WEDNESDAY_NOON, logins: [seat("main", 0)], place: KNOWLTON, pool: widths({ main: 1 }), law })
    expect(asked).toEqual([true, false])
  })

  test("the law passes the week's even line for a forced start alone, and never the five hours' hold line", () => {
    expect(lawOn(readAt(60, 10), false)._tag).toBe("Held")
    expect(lawOn(readAt(60, 10), true)._tag).toBe("Ranked")
    expect(lawOn(readAt(60, 10), true)).toMatchObject({ order: ["main"] })
    expect(lawOn(readAt(60, 95), true)._tag).toBe("Held")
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
      const held = yield* Ref.make<ReadonlyArray<string>>([])
      const turn = yield* Effect.forkChild(workers.turn({
        model: Option.none(), sessionID: "ses_kid", prompt: "do it", text: () => Effect.void,
        hold: (reason, until) => Effect.andThen(Ref.update(held, (all) => [...all, reason]), Effect.sleep(Duration.millis(Math.max(until - WEDNESDAY_NOON, 0)))),
      }))
      for (let step = 0; step < 2000 && (yield* Ref.get(held)).length === 0; step += 1) yield* Effect.yieldNow
      expect((yield* Ref.get(held)).length).toBe(1)
      // The orchestrator's force is recorded: the pool answers this session's start with the forced widths.
      yield* Ref.set(seen.forced, new Map([["ses_kid", Option.getOrThrow(widths({ main: 1 }, FORCED))]]))
      yield* TestClock.adjust(Duration.millis(WIDTH_RECHECK_MS))
      expect(yield* Fiber.join(turn)).toMatchObject({ tokens: { input: 1, output: 1 } })
      expect(yield* Ref.get(seen.pool)).toContain("started ses_kid")
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    hangGuard("in-memory"),
  )
})
