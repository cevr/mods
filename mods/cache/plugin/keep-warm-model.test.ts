// The keep-warm runner (keep-warm-model.ts) with the host's waits (plugin/keep-warm.ts `waitingFrom`) on a test clock:
// a session whose turn waits on a tool call is pinged inside the turn, before its 5-minute cache lapses; a call that
// settles first leaves no ping behind; in any order of turns, calls and requests no window gets two pings nor a ping
// after its cache lapsed, and none while a request is in flight; the in-turn pings count against the 11-ping cap; and
// over the Sabbath's rest nothing is pinged.
import { describe, expect, test } from "bun:test"
import { Clock, Context, Effect, Layer, Option, type Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { rest } from "@dotfiles/decider/sabbath"
import { marginOf, pingCostUsd, type Prices } from "../keep-warm.ts"
import { KeepWarm, layer } from "../keep-warm-model.ts"
import { WarmHost, type WarmSchedule, WarmSchedules } from "../service.ts"
import { makeWaits, restOf, waitingFrom } from "./keep-warm.ts"

const MINUTE = 60_000
const TTL = 5 * MINUTE
const HERE = "test:/scratch"
/** Wednesday 2026-12-09, 10:00 in Knowlton: a working day. */
const WEDNESDAY = Date.UTC(2026, 11, 9, 15)
/** Saturday 2026-12-12, 10:00 in Knowlton: the Sabbath. */
const SATURDAY = Date.UTC(2026, 11, 12, 15)
const OPUS: Prices = { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 }
const PREFIX = 100_000
const S = "ses_worker"

/** The world the runner reads: whether a turn runs, the waits heard, and every ping with the time it left. */
const world = () => {
  const schedules = new Map<string, WarmSchedule>()
  const running = new Set<string>()
  const waits = makeWaits()
  const pings: Array<{ readonly at: number; readonly requesting: boolean }> = []
  const now = Clock.currentTimeMillis
  const host = WarmHost.of({
      waiting: (sessionID) =>
        Effect.map(now, (at) => waitingFrom({ running: running.has(sessionID), waits: waits.of(sessionID), children: [], resting: rest(at).on })),
      parentOf: () => Effect.succeed(Option.none()),
      prices: () => Effect.succeed(Option.some(OPUS)),
      moved: () => Effect.succeed(false),
      ping: (sessionID) =>
        Effect.map(now, (at) => {
          pings.push({ at, requesting: running.has(sessionID) && waits.of(sessionID).tools === 0 })
          return Option.some({ read: PREFIX, write: 40, cost: pingCostUsd(PREFIX, OPUS) })
        }),
      spent: () => Effect.void,
    })
  const store = WarmSchedules.of({
    get: (sessionID) => Effect.sync(() => Option.fromUndefinedOr(schedules.get(sessionID))),
    put: (schedule) => Effect.sync(() => void schedules.set(schedule.sessionID, schedule)),
    remove: (sessionID) => Effect.sync(() => void schedules.delete(sessionID)),
    list: Effect.sync(() => [...schedules.values()]),
  })
  return { schedules, running, waits, pings, host, store }
}
type World = ReturnType<typeof world>

/** Run `body` against the runner at `start` on the test clock. */
const against = <A>(start: number, body: (keep: KeepWarm["Service"], w: World) => Effect.Effect<A, never, Scope.Scope>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      const w = world()
      const services = yield* Layer.build(layer(HERE).pipe(Layer.provide(Layer.merge(Layer.succeed(WarmSchedules, w.store), Layer.succeed(WarmHost, w.host)))))
      return yield* body(Context.get(services, KeepWarm), w)
    }),
  )

/** The host's steps as the plugin hears them. */
const steps = (keep: KeepWarm["Service"], w: World) => {
  const request = (sessionID: string) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      yield* keep.requested({ sessionID, at, ttlMs: TTL, model: "anthropic/claude-opus", agent: Option.none(), login: Option.none() })
    })
  return {
    /** A turn begins and its first request goes out. */
    begin: (sessionID = S) => keep.began(sessionID).pipe(Effect.andThen(Effect.sync(() => w.running.add(sessionID))), Effect.andThen(request(sessionID))),
    /** The step's request has gone; its tool call starts. */
    call: (callID: string, sessionID = S) => Effect.sync(() => w.waits.called(sessionID, callID)).pipe(Effect.andThen(keep.toolCalled(sessionID))),
    /** The call settles. */
    settle: (callID: string, sessionID = S) => Effect.sync(() => w.waits.settled(sessionID, callID)),
    /** The next step's request goes out. */
    next: (sessionID = S) => request(sessionID),
    /** The step ends with the prefix cached, and the turn ends. */
    end: (sessionID = S) =>
      keep.stepEnded(sessionID, PREFIX).pipe(
        Effect.andThen(Effect.sync(() => w.running.delete(sessionID))),
        Effect.andThen(keep.ended(sessionID)),
      ),
    wait: (ms: number) => TestClock.adjust(ms),
  }
}

/** A first turn that cached the prefix, then a turn whose call starts: the long wait every case begins with. */
const intoCall = (keep: KeepWarm["Service"], w: World) =>
  Effect.gen(function* () {
    const step = steps(keep, w)
    yield* step.begin()
    yield* step.end()
    yield* step.wait(30_000)
    yield* step.begin()
    yield* step.call("call_long")
    return step
  })

describe("keep-warm runner, waits inside a turn", () => {
  it.effect("a turn waiting on a tool call is pinged before its 5-minute cache lapses, inside the turn", () =>
    against(WEDNESDAY, (keep, w) =>
      Effect.gen(function* () {
        const step = yield* intoCall(keep, w)
        const requestAt = WEDNESDAY + 30_000
        yield* step.wait(TTL - 1)
        expect(w.pings).toHaveLength(1)
        expect(w.pings[0]?.at).toBe(requestAt + TTL - marginOf(TTL))
        expect(w.pings[0]?.at).toBeLessThan(requestAt + TTL)
        expect(w.pings[0]?.requesting).toBe(false)
      }),
    ))

  it.effect("a call that settles before the ping time, then the next request: no ping from the old timer", () =>
    against(WEDNESDAY, (keep, w) =>
      Effect.gen(function* () {
        const step = yield* intoCall(keep, w)
        yield* step.wait(2 * MINUTE)
        yield* step.settle("call_long")
        yield* step.wait(10_000)
        yield* step.next()
        yield* step.wait(TTL - 1)
        // The next step's request runs the turn: the cache is the turn's to renew.
        expect(w.pings).toEqual([])
        // And settled with no request yet (a slow step start), the old timer finds the turn and sends nothing.
        yield* step.next()
        yield* step.wait(10_000)
        yield* step.call("call_two")
        yield* step.wait(MINUTE)
        yield* step.settle("call_two")
        yield* step.wait(TTL)
        expect(w.pings).toEqual([])
      }),
    ))

  it.effect("two calls of one step, and a second arming, keep one timer: one ping a window", () =>
    against(WEDNESDAY, (keep, w) =>
      Effect.gen(function* () {
        const step = yield* intoCall(keep, w)
        yield* step.call("call_other")
        yield* step.wait(MINUTE)
        yield* keep.toolCalled(S)
        yield* step.wait(12 * MINUTE)
        // A ping each 4 minutes (the lifetime less its margin), each opening the next window.
        expect(w.pings.map((each) => each.at - w.pings[0]!.at)).toEqual([0, 4 * MINUTE, 8 * MINUTE])
      }),
    ))

  it.effect("the 11-ping cap counts the pings inside the turn", () =>
    against(WEDNESDAY, (keep, w) =>
      Effect.gen(function* () {
        const step = yield* intoCall(keep, w)
        yield* step.wait(3 * 60 * MINUTE)
        expect(w.pings).toHaveLength(11)
        expect(w.schedules.get(S)?.pings).toBe(11)
        // The next request starts a new wait, with its own cap.
        yield* step.settle("call_long")
        yield* step.next()
        yield* step.call("call_after")
        yield* step.wait(TTL)
        expect(w.pings).toHaveLength(12)
      }),
    ))

  it.effect("over the Sabbath's rest nothing is pinged: not a call inside a turn, not a held handle", () =>
    against(SATURDAY, (keep, w) =>
      Effect.gen(function* () {
        const step = yield* intoCall(keep, w)
        yield* step.wait(30 * MINUTE)
        yield* step.settle("call_long")
        yield* step.next()
        w.waits.idle(S, 1)
        yield* step.end()
        yield* step.wait(30 * MINUTE)
        expect(w.pings).toEqual([])
        // And nothing of it is kept: waiting on nothing over the rest, its schedule ended at the turn's end.
        expect(w.schedules.has(S)).toBe(false)
      }),
    ))
})

describe("keep-warm runner, the stored schedule", () => {
  it.effect("a lane's worker whose turn ends with nothing pending has its schedule removed at once; its next turn's call still waits with the prefix", () =>
    against(WEDNESDAY, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin()
        expect(w.schedules.has(S)).toBe(true)
        yield* step.end()
        expect(w.schedules.has(S)).toBe(false)
        yield* step.wait(MINUTE)
        yield* step.begin()
        yield* step.call("call_next")
        expect(w.schedules.get(S)?.cachedTokens).toBe(PREFIX)
        yield* step.wait(TTL - 1)
        expect(w.pings).toHaveLength(1)
      }),
    ))

  it.effect("as the Sabbath's rest begins every schedule of this copy ends at once, its timer with it; another copy's stays", () => {
    const restStart = restOf(Date.UTC(2026, 11, 11, 12)).start
    return against(restStart - 30_000, (keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin()
        w.waits.idle(S, 1)
        yield* step.end()
        // Waiting on its held handle, its schedule is kept and its ping due in 4 minutes.
        expect(w.schedules.has(S)).toBe(true)
        w.schedules.set("ses_other", { ...w.schedules.get(S)!, sessionID: "ses_other", location: "another:/copy" })
        yield* Effect.forkScoped(keep.rests(restOf))
        yield* step.wait(29_000)
        expect(w.schedules.has(S)).toBe(true)
        yield* step.wait(1_000)
        expect(w.schedules.has(S)).toBe(false)
        expect(w.schedules.has("ses_other")).toBe(true)
        yield* step.wait(10 * MINUTE)
        expect(w.pings).toEqual([])
      }),
    )
  })
})

/** mulberry32: a small seeded generator, so a counterexample replays. */
const generator = (seed: number) => {
  let state = seed >>> 0
  return (high: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * high)
  }
}

/** The pings each seed's run sent: the law is read on real pings, not on none. */
const sent: Array<number> = []

describe("keep-warm runner, any order of turns, calls and requests", () => {
  // The law the TLA+ model (KeepWarm.tla) checks on the design, here on the code: each ping inside its window (no
  // earlier than its due time, before the cache lapses), so one a window; none while a request is in flight; no more
  // than 11 since the newest real request.
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it.effect(`seed ${seed}: one ping a window, before it lapses, never over a request`, () =>
      against(WEDNESDAY, (keep, w) =>
        Effect.gen(function* () {
          const pick = generator(seed)
          const step = steps(keep, w)
          let windowAt = Number.NaN
          let sinceRequest = 0
          let open = 0
          const opened = (at: number) => {
            windowAt = at
            sinceRequest = 0
          }
          const check = Effect.sync(() => {
            for (const ping of w.pings.splice(0)) {
              expect(ping.requesting).toBe(false)
              expect(ping.at).toBeGreaterThanOrEqual(windowAt + TTL - marginOf(TTL))
              expect(ping.at).toBeLessThan(windowAt + TTL)
              windowAt = ping.at
              sinceRequest += 1
              sent.push(ping.at)
              expect(sinceRequest).toBeLessThanOrEqual(11)
            }
          })
          for (let index = 0; index < 120; index++) {
            const at = yield* Clock.currentTimeMillis
            const turn = w.running.has(S)
            const calls = w.waits.of(S).tools
            const choice = pick(6)
            if (!turn && choice <= 1) {
              yield* step.begin()
              opened(at)
            } else if (turn && choice === 0) {
              open += 1
              yield* step.call(`call_${open}`)
            } else if (turn && calls > 0 && choice === 1) {
              yield* step.settle(`call_${open}`)
              for (let each = 1; each <= open; each++) w.waits.settled(S, `call_${each}`)
              if (pick(2) === 0) {
                yield* step.next()
                opened(at)
              }
            } else if (turn && calls === 0 && choice === 2) {
              yield* step.end()
            } else if (choice === 3) {
              yield* keep.toolCalled(S).pipe(Effect.when(Effect.succeed(turn && calls > 0)))
            }
            yield* step.wait(pick(4) * MINUTE + pick(60) * 1_000)
            yield* check
          }
          yield* check
        }),
      ))
  }

  test("the runs sent pings to judge", () => {
    expect(sent.length).toBeGreaterThan(10)
  })
})
