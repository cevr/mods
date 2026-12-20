// The hard cutoff at rest start and the self-resumption at rest end.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { configurePlace, Place, resetPlace, rest } from "@dotfiles/decider/sabbath"
import { resumeText, restStartTurns } from "./cutoff.ts"
import { tick } from "./model.ts"
import { layer, empty, type MemoryState } from "./test-support.ts"

const ANCHORAGE: Place = { name: "Anchorage", lat: 61.2181, lon: -149.9003, timeZone: "America/Anchorage" }
const HOUR = 60 * 60e3
const MINUTE = 60e3

const withPlace = <A, E>(place: Place, body: Effect.Effect<A, E>) =>
  Effect.sync(() => configurePlace(place)).pipe(Effect.andThen(body), Effect.ensuring(Effect.sync(resetPlace)))

const tickAt = (state: MemoryState, now: number) => {
  state.now = now
  return tick(now).pipe(Effect.provide(layer(state)))
}

const friday = Date.parse("2026-10-30T20:00:00Z")
configurePlace(ANCHORAGE)
const SPAN = rest(friday, ANCHORAGE)
resetPlace()

describe("the hard cutoff", () => {
  it.effect("running at rest start: interrupted once, recorded interrupted by the Sabbath, not failed", () =>
    withPlace(
      ANCHORAGE,
      Effect.gen(function* () {
        const state = empty()
        state.sessions.set("running", {
          id: "running",
          time: { created: SPAN.start - HOUR, updated: SPAN.start - MINUTE, busy: SPAN.start - MINUTE, idle: SPAN.start - 2 * MINUTE },
        })
        state.sessions.set("idle", { id: "idle", time: { created: SPAN.start - HOUR, updated: SPAN.start - 2 * MINUTE, idle: SPAN.start - 2 * MINUTE } })
        const report = yield* tickAt(state, SPAN.start)
        expect(report.interrupted).toEqual(["running"])
        expect(state.interrupts).toEqual([{ sessionID: "running", by: "sabbath", outcome: "interrupted" }])
        expect(state.sessions.get("running")?.outcome).toBe("interrupted")
        // Not again within the minute or later in the rest.
        yield* tickAt(state, SPAN.start + 30e3)
        yield* tickAt(state, SPAN.start + 10 * MINUTE)
        expect(state.interrupts.length).toBe(1)
        expect(report.nextInMs).toBeLessThanOrEqual(60_000)
      }),
    ),
  )

  it.effect("the owner's typed message during the rest is neither refused nor delayed nor interrupted", () =>
    withPlace(
      ANCHORAGE,
      Effect.gen(function* () {
        const state = empty()
        state.sessions.set("owner", { id: "owner", time: { created: SPAN.start - HOUR, updated: SPAN.start - 2 * MINUTE, idle: SPAN.start - 2 * MINUTE } })
        yield* tickAt(state, SPAN.start)
        // The owner types a message just after the rest starts: the fork admits it at once and starts its turn.
        state.sessions.set("owner", {
          id: "owner",
          time: { created: SPAN.start - HOUR, updated: SPAN.start + 5e3, busy: SPAN.start + 5e3, idle: SPAN.start - 2 * MINUTE },
        })
        yield* tickAt(state, SPAN.start + 20e3)
        yield* tickAt(state, SPAN.start + 55e3)
        expect(state.interrupts).toEqual([])
        expect(state.sessions.get("owner")?.outcome).not.toBe("interrupted")
        expect(state.resumes).toEqual([])
      }),
    ),
  )

  it.effect("an interrupted turn continues by itself at rest end, and a restart after the end still resumes it", () =>
    withPlace(
      ANCHORAGE,
      Effect.gen(function* () {
        const state = empty()
        state.sessions.set("running", {
          id: "running",
          time: { created: SPAN.start - HOUR, updated: SPAN.start - MINUTE, busy: SPAN.start - MINUTE, idle: SPAN.start - 2 * MINUTE },
        })
        yield* tickAt(state, SPAN.start)
        expect(state.interrupts.length).toBe(1)
        // Not before the end.
        let report = yield* tickAt(state, SPAN.end - 1)
        expect(report.resumed).toEqual([])
        expect(state.resumes).toEqual([])
        expect(report.nextInMs).toBeLessThanOrEqual(60_000)
        // At the end, the turn is continued by itself, untouched by hand.
        report = yield* tickAt(state, SPAN.end)
        expect(report.resumed).toEqual(["running"])
        expect(state.resumes.length).toBe(1)
        expect(state.resumes[0]!.sessionID).toBe("running")
        expect(state.resumes[0]!.metadata).toMatchObject({ source: "sabbath", kind: "resume", restStart: SPAN.start })
        expect(state.resumes[0]!.text).toBe(resumeText(SPAN.end, ANCHORAGE))
        // No second resume later, and none on the next tick.
        yield* tickAt(state, SPAN.end + MINUTE)
        expect(state.resumes.length).toBe(1)
        // A second scenario: the server dies in the rest and restarts after the end; the durable mark still resumes once.
        const restarted = empty()
        restarted.sessions.set("running", {
          id: "running",
          time: { created: SPAN.start - HOUR, updated: SPAN.start - MINUTE, busy: SPAN.start - MINUTE, idle: SPAN.start - 2 * MINUTE },
        })
        yield* tickAt(restarted, SPAN.start)
        yield* tickAt(restarted, SPAN.end + 2 * MINUTE)
        expect(restarted.resumes.length).toBe(1)
        expect(restarted.resumes[0]!.sessionID).toBe("running")
      }),
    ),
  )

  it.effect("no tick is ever scheduled more than a minute ahead: the cutoff and the opening wait at most one minute", () =>
    withPlace(
      ANCHORAGE,
      Effect.gen(function* () {
        const samples = [SPAN.start - 2 * HOUR, SPAN.start - 1, SPAN.start, SPAN.start + 30e3, SPAN.end - 1, SPAN.end, SPAN.end + 30 * MINUTE]
        for (const at of samples) {
          const state = empty()
          const report = yield* tickAt(state, at)
          expect(report.nextInMs).toBeGreaterThan(0)
          expect(report.nextInMs).toBeLessThanOrEqual(60_000)
        }
      }),
    ),
  )

  test("restStartTurns picks turns running at rest start, not ones the owner starts later", () => {
    const runningBefore = { id: "a", time: { created: 0, updated: 1, busy: SPAN.start - 5e3, idle: SPAN.start - 10e3 } }
    const ownerAfter = { id: "b", time: { created: 0, updated: SPAN.start + 5e3, busy: SPAN.start + 5e3, idle: SPAN.start - 10e3 } }
    expect(restStartTurns([runningBefore, ownerAfter], SPAN.start).map((s) => s.id)).toEqual(["a"])
  })
})
