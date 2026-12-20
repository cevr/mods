// Quiet wakes on the Sabbath (acceptance law A): an alarm or a monitor of
// mode "wake" whose session is idle does not start a turn over the rest; what
// came due is kept and fires as one coalesced wake a minute after the rest.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { configurePlace, KNOWLTON, type Place, resetPlace, rest } from "@dotfiles/decider/sabbath"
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

const DIR = "/work/app"
const SECOND = 1000
const MINUTE = 60 * SECOND
const SABBATH = Date.parse("2026-10-30T23:00:00Z")
const SPAN = rest(SABBATH, KNOWLTON)
const RELEASE = SPAN.end + MINUTE
const VANCOUVER: Place = { name: "Vancouver, BC", lat: 49.2827, lon: -123.1207, timeZone: "America/Vancouver" }
const AT_VANCOUVER = Date.parse("2026-12-26T22:00:00Z")
const AT_KNOWLTON = Date.parse("2026-12-26T00:00:00Z")

const withVancouver = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.sync(() => configurePlace(VANCOUVER)).pipe(Effect.andThen(body), Effect.ensuring(Effect.sync(resetPlace)))

/** Lets the fibers a clock move woke run to their next wait. */
const settle = Effect.forEach(Array.from({ length: 8 }), () => Effect.yieldNow, { discard: true })

const nowOf = TestClock.testClockWith((clock) => Effect.sync(() => clock.currentTimeMillisUnsafe()))

/** Moves the test clock to `at`, letting each timer due on the way fire. */
const until = (at: number) =>
  Effect.gen(function* () {
    const current = yield* nowOf
    if (at > current) yield* TestClock.adjust(at - current)
    yield* settle
  })

const world = (...sessionIDs: ReadonlyArray<string>) => {
  const changed: Array<string> = []
  return {
    store: MemoryStore.empty(),
    sessions: MemoryCourier.empty(...sessionIDs),
    jobs: MemoryBackstop.empty(),
    checks: MemoryChecks.empty(),
    opener: MemoryOpener.empty(),
    runner: MemoryRunner.empty(),
    automations: MemoryAutomations.empty(),
    changed,
  }
}
type World = ReturnType<typeof world>

const server = (w: World, directory = DIR) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const layer = Model.layer({ directory, settleMs: 5 * SECOND }).pipe(
      Layer.provide(MemoryStore.layer(w.store)),
      Layer.provide(MemoryCourier.layer(w.sessions)),
      Layer.provide(MemoryChecks.layer(w.checks)),
      Layer.provide(MemoryBackstop.layer(w.jobs)),
      Layer.provide(MemoryOpener.layer(w.opener)),
      Layer.provide(MemoryRunner.layer(w.runner)),
      Layer.provide(MemoryAutomations.layer(w.automations)),
      Layer.provide(Layer.succeed(Changes, Changes.of({ changed: (sessionID) => Effect.sync(() => void w.changed.push(sessionID)) }))),
    )
    const model = Context.get(yield* Layer.buildWithScope(layer, scope), WakesModel)
    return { model, stop: Scope.close(scope, Exit.void) }
  })

const runAt = <A, E>(start: number, body: Effect.Effect<A, E, Scope.Scope>) =>
  TestClock.setTime(start).pipe(Effect.andThen(body), Effect.scoped)

const inbox = (w: World, sessionID = "ses_a") => w.sessions.inboxes.get(sessionID) ?? []
const texts = (w: World, sessionID = "ses_a") => inbox(w, sessionID).map((message) => message.letter.text)

describe("the Sabbath's rest (A)", () => {
  expect(SPAN.on).toBe(true)

  it.effect("an idle session's alarms and monitor due over the rest send nothing until rest end + 1 minute, then one coalesced wake", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const { model } = yield* server(w)
        const first = yield* model.wake("ses_a", { afterSeconds: 60, note: "check the first thing" })
        const second = yield* model.wake("ses_a", { afterSeconds: 120, note: "check the second thing" })
        w.checks.answers.set("ci", [MemoryChecks.check(0, "green")])
        const watching = yield* model.monitor("ses_a", { command: "ci", intervalSeconds: 15, until: "green", note: "the build is green" })
        yield* until(SABBATH + 3 * MINUTE)
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE - 1000)
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE)
        expect(inbox(w)).toHaveLength(1)
        expect(inbox(w)[0]?.resume).toBe(true)
        const text = texts(w)[0] ?? ""
        expect(text).toContain(first.entry.id)
        expect(text).toContain("check the first thing")
        expect(text).toContain(second.entry.id)
        expect(text).toContain("check the second thing")
        expect(text).toContain(watching.entry.id)
        expect(text).toContain("the build is green")
        // Each alarm and the monitor fired once and went.
        expect(w.store.entries.size).toBe(0)
        expect(w.store.batches?.size ?? 0).toBe(0)
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w)).toHaveLength(1)
      }),
    ))

  it.effect("an alarm the owner's session set with a due time inside the rest fires at rest end, once", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_owner")
        const { model } = yield* server(w)
        const placed = yield* model.wake("ses_owner", { afterSeconds: 30, note: "the one alarm" })
        yield* until(SABBATH + MINUTE)
        expect(inbox(w, "ses_owner")).toEqual([])
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w, "ses_owner")).toHaveLength(1)
        expect(inbox(w, "ses_owner")[0]?.resume).toBe(true)
        expect(texts(w, "ses_owner")[0]).toContain(placed.entry.id)
        expect(texts(w, "ses_owner")[0]).toContain("the one alarm")
        expect(w.store.entries.size).toBe(0)
      }),
    ))

  it.effect("a monitor or alarm of mode notify is not a wake and is left as it is over the rest", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_b")
        const { model } = yield* server(w)
        yield* model.wake("ses_b", { afterSeconds: 60, mode: "notify", note: "a notice" })
        yield* until(SABBATH + 2 * MINUTE)
        expect(inbox(w, "ses_b")).toHaveLength(1)
        expect(inbox(w, "ses_b")[0]?.resume).toBe(false)
      }),
    ))

  it.effect("a busy session's alarm due over the rest fires at its time: only an idle session's turn waits", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        w.sessions.busy.add("ses_a")
        const { model } = yield* server(w)
        yield* model.wake("ses_a", { afterSeconds: 60, note: "while busy" })
        yield* until(SABBATH + 2 * MINUTE)
        expect(inbox(w)).toHaveLength(1)
        expect(texts(w)[0]).toContain("while busy")
      }),
    ))

  it.effect("a keep over the rest is kept across a stop and start, and still fires once at rest end + 1 minute", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const first = yield* server(w)
        const placed = yield* first.model.wake("ses_a", { afterSeconds: 60, note: "across a stop" })
        yield* until(SABBATH + 2 * MINUTE)
        expect(inbox(w)).toEqual([])
        yield* first.stop
        const second = yield* server(w)
        yield* second.model.start
        yield* until(RELEASE - 1000)
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE)
        expect(inbox(w)).toHaveLength(1)
        expect(texts(w)[0]).toContain(placed.entry.id)
        expect(texts(w)[0]).toContain("across a stop")
        expect(w.store.entries.size).toBe(0)
        expect(w.store.batches?.size ?? 0).toBe(0)
      }),
    ))

  it.effect("with Vancouver configured, an idle wake inside Vancouver's rest and after Knowlton's is held", () =>
    withVancouver(
      runAt(
        AT_VANCOUVER,
        Effect.gen(function* () {
          expect(rest(AT_VANCOUVER, VANCOUVER).on).toBe(true)
          expect(rest(AT_VANCOUVER, KNOWLTON).on).toBe(false)
          const w = world("ses_a")
          const { model } = yield* server(w)
          yield* model.wake("ses_a", { afterSeconds: 60, note: "held in Vancouver's rest" })
          yield* until(AT_VANCOUVER + 2 * MINUTE)
          expect(inbox(w)).toEqual([])
        }),
      ),
    ))

  it.effect("with Vancouver configured, an idle wake inside Knowlton's rest and before Vancouver's is not held", () =>
    withVancouver(
      runAt(
        AT_KNOWLTON,
        Effect.gen(function* () {
          expect(rest(AT_KNOWLTON, KNOWLTON).on).toBe(true)
          expect(rest(AT_KNOWLTON, VANCOUVER).on).toBe(false)
          const w = world("ses_a")
          const { model } = yield* server(w)
          yield* model.wake("ses_a", { afterSeconds: 60, note: "not held before Vancouver's rest" })
          yield* until(AT_KNOWLTON + 2 * MINUTE)
          expect(inbox(w)).toHaveLength(1)
          expect(texts(w)[0]).toContain("not held before Vancouver's rest")
        }),
      ),
    ))
})
