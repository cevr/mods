// The law of telling a root that its subagents' starts wait on an unavailable peer of the fleet's launch agreement (an
// incompatible, legacy or clock-skewed peer; the pool's code `fleet-unavailable`), over the memory doubles on the test clock, with two directories' servers on one
// store: one notice once a start has been held ten minutes, at most one more each hour, one when it ends, whatever the
// number of starts, parents and servers; a shorter hold and any other hold tell nothing.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Layer, Option, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import type { LatchAsk, Opened } from "../latch.ts"
import { latch as latchFixture } from "../laws.ts"
import * as Model from "../model.ts"
import { WakesModel } from "../model.ts"
import { Changes } from "../service.ts"
import * as MemoryAutomations from "./automations.ts"
import * as MemoryBackstop from "./backstop.ts"
import * as MemoryChecks from "./checks.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryOpener from "./opener.ts"
import * as MemoryRunner from "./runner.ts"
import * as MemoryStore from "./store.ts"

const MINUTE = 60_000
const ROOT = "ses_root"
const PARENT = "ses_parent"
const OTHER_ROOT = "ses_other_root"
const DIR = "/work/app"
const ELSEWHERE = "/work/other"
const UNAVAILABLE = { hold: "pace", reason: "launch agreement unavailable: workbox: has not installed negotiated launch admission", reasonCode: "fleet-unavailable" } as const
const PACE = { hold: "pace", reason: "the pool's weekly pace is over", reasonCode: "even-line" } as const

const world = () => {
  const sessions = MemoryCourier.empty(ROOT, PARENT, OTHER_ROOT)
  sessions.parents.set(PARENT, ROOT)
  const w = {
    store: MemoryStore.empty(), sessions, jobs: MemoryBackstop.empty(), opener: MemoryOpener.empty(),
    held: Option.some<Pick<LatchAsk, "hold" | "reason" | "reasonCode">>(UNAVAILABLE),
  }
  w.opener.answer = (latch): Opened =>
    Option.match(w.held, {
      onNone: () => ({ outcome: "opened" }),
      onSome: (held) => ({ outcome: "held", ...held, opensAt: latch.recheckAt + MINUTE, recheckAt: latch.recheckAt + MINUTE }),
    })
  return w
}
type World = ReturnType<typeof world>

const server = (w: World, directory: string) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const layer = Model.layer({ directory, settleMs: 5_000 }).pipe(
      Layer.provide(MemoryStore.layer(w.store)),
      Layer.provide(MemoryCourier.layer(w.sessions)),
      Layer.provide(MemoryChecks.layer(MemoryChecks.empty())),
      Layer.provide(MemoryBackstop.layer(w.jobs)),
      Layer.provide(MemoryOpener.layer(w.opener)),
      Layer.provide(MemoryRunner.layer(MemoryRunner.empty())),
      Layer.provide(MemoryAutomations.layer(MemoryAutomations.empty())),
      Layer.provide(Layer.succeed(Changes, Changes.of({ changed: () => Effect.void }))),
    )
    const model = Context.get(yield* Layer.buildWithScope(layer, scope), WakesModel)
    yield* model.start
    return { model, stop: Scope.close(scope, Exit.void) }
  })

const ask = (sessionID: string, now: number, held: Pick<LatchAsk, "hold" | "reason" | "reasonCode"> = UNAVAILABLE): LatchAsk => ({
  sessionID, subagent: latchFixture.subagent, ...held, opensAt: now + MINUTE, recheckAt: now + MINUTE, context: {},
})
const told = (w: World, sessionID = ROOT) => (w.sessions.inboxes.get(sessionID) ?? []).map(({ letter }) => letter.text)
/** Minute by minute, as the rechecks go. */
const minutes = (count: number) => Effect.forEach(Array.from({ length: count }), () => TestClock.adjust(MINUTE), { discard: true })

describe("starts held on an unavailable peer of the launch agreement", () => {
  it.effect("the root hears once after ten minutes, once an hour while it lasts, and once when it opens, for every start below it", () =>
    Effect.gen(function* () {
      const w = world()
      const here = yield* server(w, DIR)
      let there = yield* server(w, ELSEWHERE)
      yield* here.model.latch(ask(ROOT, 0))
      yield* here.model.latch(ask(PARENT, 0))
      const third = yield* there.model.latch(ask(PARENT, 0))
      // The child's mark carries the hold's code and words, which its phase and its row read.
      expect(w.sessions.children.get(third.child)?.mark).toMatchObject(UNAVAILABLE)
      yield* minutes(9)
      expect(told(w)).toEqual([])
      yield* minutes(3)
      expect(told(w)).toHaveLength(1)
      const [first] = w.sessions.inboxes.get(ROOT) ?? []
      expect(first?.resume).toBe(true)
      expect(first?.letter.text).toContain("3 subagent starts")
      expect(first?.letter.text).toContain("fleet-unavailable: workbox")
      expect(first?.letter.text).toContain("held since ")
      expect(first?.letter.text).toContain("answers again, or on the owner's yes")
      expect(w.sessions.children.get(third.child)?.mark).toMatchObject(UNAVAILABLE)

      // A restart, and a start that joins, tell nothing sooner.
      yield* there.stop
      there = yield* server(w, ELSEWHERE)
      yield* there.model.latch(ask(ROOT, 12 * MINUTE))
      yield* minutes(55)
      expect(told(w)).toHaveLength(1)
      yield* minutes(6)
      expect(told(w)).toHaveLength(2)
      expect(told(w)[1]).toContain("4 subagent starts")
      yield* minutes(60)
      expect(told(w)).toHaveLength(3)

      w.held = Option.none()
      yield* minutes(3)
      expect(told(w)).toHaveLength(4)
      expect(told(w)[3]).toContain("is over")
      yield* minutes(90)
      expect(told(w)).toHaveLength(4)
      expect(w.store.entries.size).toBe(0)
      for (const session of [PARENT, OTHER_ROOT]) expect(told(w, session)).toEqual([])
    }))

  it.effect("a hold that opens within ten minutes tells nothing, nor does a pace hold however long", () =>
    Effect.gen(function* () {
      const w = world()
      const { model } = yield* server(w, DIR)
      yield* model.latch(ask(ROOT, 0))
      yield* minutes(8)
      w.held = Option.none()
      yield* minutes(5)
      expect(w.store.entries.size).toBe(0)

      w.held = Option.some(PACE)
      const paced = yield* model.latch(ask(ROOT, 13 * MINUTE, PACE))
      yield* minutes(3 * 60)
      expect(w.sessions.children.get(paced.child)?.mark).toMatchObject(PACE)
      w.held = Option.none()
      yield* minutes(3)
      expect(told(w)).toEqual([])
    }))

  it.effect("another hold in between tells nothing and is no end: the root hears of the end once a start opens", () =>
    Effect.gen(function* () {
      const w = world()
      const { model } = yield* server(w, DIR)
      yield* model.latch(ask(ROOT, 0))
      yield* model.latch(ask(ROOT, 0))
      yield* minutes(12)
      w.held = Option.some({ hold: "pace", reason: "another host won the launch agreement; decide again", reasonCode: "fleet-busy" })
      yield* minutes(2)
      expect(told(w)).toHaveLength(1)
      // The pace is asked before the agreement, so its hold does not say that the peer answered.
      w.held = Option.some(PACE)
      yield* minutes(2 * 60)
      expect(told(w)).toHaveLength(1)
      w.held = Option.none()
      yield* minutes(3)
      expect(told(w)).toHaveLength(2)
      expect(told(w)[1]).toContain("is over")
    }))

  it.effect("a root that refuses the notice is told at the next recheck, not an hour on", () =>
    Effect.gen(function* () {
      const w = world()
      const { model } = yield* server(w, DIR)
      yield* model.latch(ask(ROOT, 0))
      w.sessions.refusing.set(ROOT, "the host is busy")
      yield* minutes(13)
      expect(told(w)).toEqual([])
      w.sessions.refusing.delete(ROOT)
      yield* minutes(2)
      expect(told(w)).toHaveLength(1)
    }))
})
