// The law for an implementor handed back whose unit is being verified (daily riff 2026-12-16, proposal 1): pings
// follow its cache lifetime as for a waiting session, at most 6 per hand-back; they stop once a verdict is accepted,
// the unit lands or closes, or a new turn starts; unknown unit state never pings; a held pool call is dropped, not
// queued; and nothing counts for unserved models or sessions without a schedule.
import { describe, expect } from "bun:test"
import { Clock, Context, Effect, Layer, Option, type Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { rest } from "@dotfiles/decider/sabbath"
import { pingCostUsd, type Prices } from "../keep-warm.ts"
import { KeepWarm, layer } from "../keep-warm-model.ts"
import { WarmHost, type WarmSchedule, WarmSchedules } from "../service.ts"
import { makeWaits, waitingFrom } from "./keep-warm.ts"

const MINUTE = 60_000
const TTL = 5 * MINUTE
const WEDNESDAY = Date.UTC(2026, 11, 9, 15)
const OPUS: Prices = { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 }
const PREFIX = 100_000
const S = "ses_impl"

const world = (priced: boolean) => {
  const schedules = new Map<string, WarmSchedule>()
  const running = new Set<string>()
  const waits = makeWaits()
  const pings: Array<{ readonly sessionID: string; readonly at: number }> = []
  const verify = new Map<string, number>()
  const pool = { held: false }
  const hooks = { beforeSend: (): void => {} }
  const now = Clock.currentTimeMillis
  const host = WarmHost.of({
    waiting: (sessionID) =>
      Effect.map(now, (at) => waitingFrom({ running: running.has(sessionID), waits: waits.of(sessionID), children: [], resting: rest(at).on })),
    parentOf: () => Effect.succeed(Option.none()),
    prices: () => {
      if (!priced) return Effect.succeed(Option.none<Prices>())
      return Effect.succeed(Option.some(OPUS))
    },
    moved: () =>
      Effect.sync(() => {
        hooks.beforeSend()
        return false
      }),
    ping: (sessionID) =>
      Effect.map(now, (at) => {
        pings.push({ sessionID, at })
        return Option.some({ read: PREFIX, write: 40, cost: pingCostUsd(PREFIX, OPUS) })
      }),
    spent: () => Effect.void,
    verifying: (sessionID) => Effect.sync(() => Option.map(Option.fromUndefinedOr(verify.get(sessionID)), (round) => ({ round }))),
    held: () => Effect.sync(() => pool.held),
  })
  const store = WarmSchedules.of({
    get: (sessionID) => Effect.sync(() => Option.fromUndefinedOr(schedules.get(sessionID))),
    put: (schedule) => Effect.sync(() => void schedules.set(schedule.sessionID, schedule)),
    remove: (sessionID) => Effect.sync(() => void schedules.delete(sessionID)),
    list: Effect.sync(() => [...schedules.values()]),
  })
  return { schedules, running, waits, pings, verify, pool, hooks, host, store }
}
type World = ReturnType<typeof world>

const against = <A>(start: number, priced: boolean, body: (keep: KeepWarm["Service"], w: World) => Effect.Effect<A, never, Scope.Scope>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      const w = world(priced)
      const services = yield* Layer.build(layer("test:/scratch").pipe(Layer.provide(Layer.merge(Layer.succeed(WarmSchedules, w.store), Layer.succeed(WarmHost, w.host)))))
      return yield* body(Context.get(services, KeepWarm), w)
    }),
  )

const steps = (keep: KeepWarm["Service"], w: World) => {
  const request = () =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      yield* keep.requested({ sessionID: S, at, ttlMs: TTL, model: "anthropic/claude-opus", agent: Option.none(), login: Option.none() })
    })
  return {
    begin: () => keep.began(S).pipe(Effect.andThen(Effect.sync(() => w.running.add(S))), Effect.andThen(request())),
    end: () => keep.stepEnded(S, PREFIX).pipe(Effect.andThen(Effect.sync(() => w.running.delete(S))), Effect.andThen(keep.ended(S))),
    verify: (round: number) => Effect.sync(() => void w.verify.set(S, round)),
    clear: () => Effect.sync(() => void w.verify.delete(S)),
    wait: (ms: number) => TestClock.adjust(ms),
  }
}

describe("keep-warm for an implementor whose unit is in verify", () => {
  it.effect("is pinged each cache lifetime window, at most 6 pings per hand-back; a second hand-back gets its own six", () =>
    against(WEDNESDAY, true, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin()
        yield* step.verify(1)
        yield* step.end()
        yield* step.wait(30 * MINUTE)
        expect(w.pings.map((ping) => [ping.sessionID, (ping.at - WEDNESDAY) / MINUTE])).toEqual([
          [S, 4],
          [S, 8],
          [S, 12],
          [S, 16],
          [S, 20],
          [S, 24],
        ])
        yield* step.wait(60 * MINUTE)
        expect(w.pings).toHaveLength(6)
        // A new turn, a new hand-back (round 2): the cap is counted per hand-back, not per session life.
        const second = yield* Clock.currentTimeMillis
        yield* step.begin()
        yield* step.verify(2)
        yield* step.end()
        yield* step.wait(30 * MINUTE)
        expect(w.pings).toHaveLength(12)
        expect(w.pings.slice(6).map((ping) => (ping.at - second) / MINUTE)).toEqual([4, 8, 12, 16, 20, 24])
      }),
    ))

  it.effect("stops at once when the verdict is accepted, the unit lands, closes or is dropped, or the session starts a new turn", () =>
    against(WEDNESDAY, true, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        // Accepted before the first ping is due: no ping, schedule ends.
        yield* step.begin()
        yield* step.verify(1)
        yield* step.end()
        yield* step.wait(2 * MINUTE)
        yield* step.clear()
        yield* step.wait(20 * MINUTE)
        expect(w.pings).toEqual([])
        expect(w.schedules.has(S)).toBe(false)
        // Accepted after one ping: no ping after it, schedule ends.
        yield* step.begin()
        yield* step.verify(1)
        yield* step.end()
        yield* step.wait(4 * MINUTE)
        expect(w.pings).toHaveLength(1)
        yield* step.clear()
        yield* step.wait(20 * MINUTE)
        expect(w.pings).toHaveLength(1)
        expect(w.schedules.has(S)).toBe(false)
        // A new turn cancels the verification timer; the turn's own requests are the turn's to renew.
        yield* step.begin()
        yield* step.verify(1)
        yield* step.end()
        yield* step.wait(2 * MINUTE)
        yield* step.begin()
        yield* step.wait(20 * MINUTE)
        expect(w.pings).toHaveLength(1)
      }),
    ))

  it.effect("never pings when the unit state cannot be read (unknown is not waiting)", () =>
    against(WEDNESDAY, true, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin()
        yield* step.end()
        yield* step.wait(20 * MINUTE)
        expect(w.pings).toEqual([])
        expect(w.schedules.has(S)).toBe(false)
      }),
    ))

  it.effect("never pings for a model keep-warm does not serve or a session without a schedule", () =>
    against(WEDNESDAY, false, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin()
        yield* step.verify(1)
        yield* step.end()
        yield* step.wait(20 * MINUTE)
        expect(w.pings).toEqual([])
        // Verification alone creates no schedule and sends no ping.
        w.verify.set("ses_no_schedule", 1)
        yield* step.wait(20 * MINUTE)
        expect(w.pings).toEqual([])
      }),
    ))

  it.effect("drops a ping the pool would hold, never queues it", () =>
    against(WEDNESDAY, true, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        w.pool.held = true
        yield* step.begin()
        yield* step.verify(1)
        yield* step.end()
        yield* step.wait(10 * MINUTE)
        expect(w.pings).toEqual([])
        expect(w.schedules.has(S)).toBe(false)
        // The hold ends later: still no queued ping.
        w.pool.held = false
        yield* step.wait(30 * MINUTE)
        expect(w.pings).toEqual([])
      }),
    ))

  it.effect("rechecks the unit state at send: a verdict accepted between the read and the send drops the ping and ends the schedule", () =>
    against(WEDNESDAY, true, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin()
        yield* step.verify(1)
        yield* step.end()
        w.hooks.beforeSend = () => void w.verify.delete(S)
        yield* step.wait(6 * MINUTE)
        expect(w.pings).toEqual([])
        expect(w.schedules.has(S)).toBe(false)
      }),
    ))
})
