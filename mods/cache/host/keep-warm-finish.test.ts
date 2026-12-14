// The law at a subagent's finish (the daily riffs 2026-12-13 and 2026-12-14): when a subagent's turn ends for good (an
// idle holding nothing back: it reports to its parent), keep-warm keeps neither its cache nor its parent's for the
// detached shells it left running. An idle holding its own work (a shell not started detached) is no finish: the fork
// withholds the report and that work's end wakes it, so it waits on that work. In any
// order of the parent's and the subagent's turns, calls, shells and requests, nothing is pinged for either after the
// subagent's finish until one of them begins again, and their schedules are gone. The shells themselves are ended by
// the host (the fork's job settlement); keep-warm only stops counting them as work that resumes a session.
import { describe, expect } from "bun:test"
import { Clock, Context, Effect, Layer, Option, type Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { rest } from "@dotfiles/decider/sabbath"
import { pingCostUsd, type Prices } from "../keep-warm.ts"
import { KeepWarm, layer } from "../keep-warm-model.ts"
import { WarmHost, type WarmSchedule, WarmSchedules } from "../service.ts"
import { heardIdle, type IdleItem, makeWaits, waitingFrom } from "./keep-warm.ts"

const MINUTE = 60_000
const TTL = 5 * MINUTE
/** Wednesday 2026-12-09, 10:00 in Knowlton: a working day. */
const WEDNESDAY = Date.UTC(2026, 11, 9, 15)
const OPUS: Prices = { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 }
const PREFIX = 100_000
const PARENT = "ses_parent"
const CHILD = "ses_child"

const world = () => {
  const schedules = new Map<string, WarmSchedule>()
  const running = new Set<string>()
  const waits = makeWaits()
  const pings: Array<{ readonly sessionID: string; readonly at: number }> = []
  const now = Clock.currentTimeMillis
  const host = WarmHost.of({
    waiting: (sessionID) =>
      Effect.map(now, (at) =>
        waitingFrom({
          running: running.has(sessionID),
          waits: waits.of(sessionID),
          children: [{ running: running.has(CHILD), waits: waits.of(CHILD) }].filter(() => sessionID === PARENT),
          resting: rest(at).on,
        })),
    parentOf: (sessionID) => Effect.succeed(Option.liftPredicate(PARENT, () => sessionID === CHILD)),
    prices: () => Effect.succeed(Option.some(OPUS)),
    moved: () => Effect.succeed(false),
    ping: (sessionID) =>
      Effect.map(now, (at) => {
        pings.push({ sessionID, at })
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

const against = <A>(body: (keep: KeepWarm["Service"], w: World) => Effect.Effect<A, never, Scope.Scope>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(WEDNESDAY)
      const w = world()
      const services = yield* Layer.build(layer("test:/scratch").pipe(Layer.provide(Layer.merge(Layer.succeed(WarmSchedules, w.store), Layer.succeed(WarmHost, w.host)))))
      return yield* body(Context.get(services, KeepWarm), w)
    }),
  )

/** The background an idle lists: each item names the session that owns it (packages/plugin SessionIdleBackground). */
type Listed = ReadonlyArray<IdleItem>
/** A shell `sessionID` started detached: it holds back no report. */
const detached = (sessionID: string): IdleItem => ({ sessionID, kind: "shell", detached: true })

const steps = (keep: KeepWarm["Service"], w: World) => {
  const request = (sessionID: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (at) =>
      keep.requested({ sessionID, at, ttlMs: TTL, model: "anthropic/claude-opus", agent: Option.none(), login: Option.none() }))
  return {
    begin: (sessionID: string) =>
      Effect.sync(() => w.waits.began(sessionID)).pipe(
        Effect.andThen(keep.began(sessionID)),
        Effect.andThen(Effect.sync(() => w.running.add(sessionID))),
        Effect.andThen(request(sessionID)),
      ),
    call: (sessionID: string, callID: string) => Effect.sync(() => w.waits.called(sessionID, callID)).pipe(Effect.andThen(keep.toolCalled(sessionID))),
    settle: (sessionID: string, callID: string) => Effect.sync(() => w.waits.settled(sessionID, callID)),
    next: request,
    /** The step ends with the prefix cached and the turn goes idle listing `listed`: the host's idle hook, then its end. */
    end: (sessionID: string, listed: Listed) =>
      keep.stepEnded(sessionID, PREFIX).pipe(
        Effect.andThen(Effect.sync(() => {
          w.running.delete(sessionID)
          // What cmd/cache/keep-warm.ts does at `experimental.idle`.
          heardIdle(w.waits, sessionID, sessionID === CHILD, listed)
        })),
        Effect.andThen(keep.ended(sessionID)),
      ),
    wait: (ms: number) => TestClock.adjust(ms),
  }
}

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

describe("keep-warm at a subagent's finish", () => {
  it.effect("a subagent that finishes leaving a detached shell running: no ping for it or its parent after, no schedule kept", () =>
    against((keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin(PARENT)
        yield* step.begin(CHILD)
        // The parent's turn ends waiting on its subagent (an item it owns).
        yield* step.end(PARENT, [{ sessionID: PARENT }])
        yield* step.wait(MINUTE)
        // The subagent starts a detached shell and finishes.
        yield* step.end(CHILD, [detached(CHILD)])
        // Its report wakes the parent, whose next turn ends with only the subagent's shell listed.
        yield* step.begin(PARENT)
        yield* step.end(PARENT, [detached(CHILD)])
        const finished = yield* Clock.currentTimeMillis
        yield* step.wait(3 * 60 * MINUTE)
        expect(w.pings.filter((ping) => ping.at >= finished)).toEqual([])
        expect([...w.schedules.keys()]).toEqual([])
      }),
    ))

  it.effect("a subagent whose idle holds its own shell has not finished: it and its parent are kept warm until the shell wakes it", () =>
    against((keep, w) =>
      Effect.gen(function* () {
        const step = steps(keep, w)
        yield* step.begin(PARENT)
        yield* step.begin(CHILD)
        yield* step.end(PARENT, [{ sessionID: PARENT, kind: "subagent" }])
        // A shell it did not start detached: the fork withholds its report until the shell ends.
        yield* step.end(CHILD, [{ sessionID: CHILD, kind: "shell" }])
        const idle = yield* Clock.currentTimeMillis
        yield* step.wait(20 * MINUTE)
        const pinged = (sessionID: string) => w.pings.filter((ping) => ping.sessionID === sessionID && ping.at > idle).map((ping) => (ping.at - idle) / MINUTE)
        expect(pinged(CHILD)).toEqual([4, 8, 12, 16, 20])
        expect(pinged(PARENT).length).toBeGreaterThan(0)
        // The shell's end wakes it; its next idle holds nothing: now it is done.
        yield* step.begin(CHILD)
        yield* step.end(CHILD, [])
        const done = yield* Clock.currentTimeMillis
        yield* step.wait(60 * MINUTE)
        expect(w.pings.filter((ping) => ping.sessionID === CHILD && ping.at > done)).toEqual([])
      }),
    ))

  /** The background of a parent's idle: its own subagent while it runs, and every shell the subagent left. */
  const parentListed = (childTurn: boolean, shells: number): Listed => [
    ...[{ sessionID: PARENT }].filter(() => childTurn),
    ...Array.from({ length: shells }, () => (detached(CHILD))),
  ]

  /** One random move of the two sessions: what each may do now, the one `choice` names. */
  const move = (step: ReturnType<typeof steps>, w: World, run: { shells: number; calls: number; finishedAt: number }, choice: number) =>
    Effect.gen(function* () {
      const childTurn = w.running.has(CHILD)
      const parentTurn = w.running.has(PARENT)
      const idleCalls = w.waits.of(CHILD).tools === 0
      const moves: ReadonlyArray<readonly [boolean, Effect.Effect<void>]> = [
        [!childTurn, Effect.andThen(step.begin(CHILD), Effect.sync(() => void (run.finishedAt = Number.NaN)))],
        [childTurn, Effect.suspend(() => step.call(CHILD, `call_${++run.calls}`))],
        [childTurn && !idleCalls, Effect.suspend(() => Effect.forEach(Array.from({ length: run.calls }, (_, each) => `call_${each + 1}`), (id) => step.settle(CHILD, id), { discard: true })).pipe(Effect.andThen(step.next(CHILD)))],
        [childTurn, Effect.sync(() => void (run.shells += 1))],
        [childTurn && idleCalls, Effect.suspend(() => step.end(CHILD, Array.from({ length: run.shells }, () => (detached(CHILD))))).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((at) => void (run.finishedAt = at)),
        )],
        [parentTurn, Effect.suspend(() => step.end(PARENT, parentListed(childTurn, run.shells)))],
        [!parentTurn, step.begin(PARENT)],
      ]
      const [allowed, effect] = moves[choice] ?? [false, Effect.void]
      if (allowed) yield* effect
    })

  // Start, finish and ping in any order: after each of the subagent's finishes it is not pinged until it begins again;
  // after the last one, and the parent's last idle, neither is pinged and no schedule is left.
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it.effect(`seed ${seed}: nothing pinged for a finished subagent, nor for its parent on the shells it left`, () =>
      against((keep, w) =>
        Effect.gen(function* () {
          const pick = generator(seed)
          const step = steps(keep, w)
          const run = { shells: 0, calls: 0, finishedAt: Number.NaN }
          yield* step.begin(PARENT)
          for (let index = 0; index < 80; index++) {
            yield* move(step, w, run, pick(7))
            yield* step.wait(pick(4) * MINUTE + pick(60) * 1_000)
            const after = run.finishedAt
            expect(w.pings.filter((ping) => ping.sessionID === CHILD && ping.at > after)).toEqual([])
          }
          // The last finish, then the parent's last idle, the subagent's shells still listed.
          for (let each = 1; each <= run.calls; each++) yield* step.settle(CHILD, `call_${each}`)
          yield* Effect.when(step.end(CHILD, Array.from({ length: run.shells + 1 }, () => (detached(CHILD)))), Effect.sync(() => w.running.has(CHILD)))
          yield* Effect.when(step.begin(PARENT), Effect.sync(() => !w.running.has(PARENT)))
          yield* step.end(PARENT, parentListed(false, run.shells + 1))
          const last = yield* Clock.currentTimeMillis
          yield* step.wait(3 * 60 * MINUTE)
          expect(w.pings.filter((ping) => ping.at > last)).toEqual([])
          expect([...w.schedules.keys()]).toEqual([])
        }),
      ))
  }
})
