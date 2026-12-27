// The world the Sabbath's tests run a wake model in: every store and runner held in memory, on a test clock.
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { TestClock } from "effect/testing"
import { defaultPlace, rest } from "@dotfiles/decider/sabbath"
import * as Model from "../model.ts"
import { Changes, Runner } from "../service.ts"
import * as MemoryAutomations from "./automations.ts"
import * as MemoryBackstop from "./backstop.ts"
import * as MemoryChecks from "./checks.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryOpener from "./opener.ts"
import * as MemoryRunner from "./runner.ts"
import * as MemoryStore from "./store.ts"

export const DIR = "/work/app"
export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const SABBATH = Date.parse("2026-10-30T23:00:00Z")
export const SPAN = rest(SABBATH, defaultPlace())
export const RELEASE = SPAN.end + MINUTE

/** Lets the fibers a clock move woke run to their next wait. */
export const settle = Effect.forEach(Array.from({ length: 8 }), () => Effect.yieldNow, { discard: true })

export const nowOf = TestClock.testClockWith((clock) => Effect.sync(() => clock.currentTimeMillisUnsafe()))

/** Moves the test clock to `at`, letting each timer due on the way fire. */
export const until = (at: number) =>
  Effect.gen(function* () {
    const current = yield* nowOf
    if (at > current) yield* TestClock.adjust(at - current)
    yield* settle
  })

export const world = (...sessionIDs: ReadonlyArray<string>) => {
  const changed: Array<string> = []
  return {
    store: MemoryStore.empty(),
    sessions: MemoryCourier.empty(...sessionIDs),
    jobs: MemoryBackstop.empty(),
    checks: MemoryChecks.empty(),
    opener: MemoryOpener.empty(),
    runner: MemoryRunner.empty(),
    automations: MemoryAutomations.empty(),
    /** How many reads of a job's record fail from now on. */
    unreadable: { left: 0 },
    changed,
  }
}
export type World = ReturnType<typeof world>

/** The world's runner, whose next `unreadable` reads fail. */
export const runnerOf = (w: World) =>
  Layer.effect(
    Runner,
    Effect.map(Runner, (runner) =>
      Runner.of({
        ...runner,
        read: (id) =>
          Effect.suspend(() => {
            if (w.unreadable.left === 0) return runner.read(id)
            w.unreadable.left -= 1
            return Effect.die("the record could not be read")
          }),
      }),
    ),
  ).pipe(Layer.provide(MemoryRunner.layer(w.runner)))

export const server = (w: World, directory = DIR, from = Model) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const layer = from.layer({ directory, settleMs: 5 * SECOND }).pipe(
      Layer.provide(MemoryStore.layer(w.store)),
      Layer.provide(MemoryCourier.layer(w.sessions)),
      Layer.provide(MemoryChecks.layer(w.checks)),
      Layer.provide(MemoryBackstop.layer(w.jobs)),
      Layer.provide(MemoryOpener.layer(w.opener)),
      Layer.provide(runnerOf(w)),
      Layer.provide(MemoryAutomations.layer(w.automations)),
      Layer.provide(Layer.succeed(Changes, Changes.of({ changed: (sessionID) => Effect.sync(() => void w.changed.push(sessionID)) }))),
    )
    const model = Context.get(yield* Layer.buildWithScope(layer, scope), from.WakesModel)
    return { model, stop: Scope.close(scope, Exit.void) }
  })

export const runAt = <A, E>(start: number, body: Effect.Effect<A, E, Scope.Scope>) =>
  TestClock.setTime(start).pipe(Effect.andThen(body), Effect.scoped)

export const inbox = (w: World, sessionID = "ses_a") => w.sessions.inboxes.get(sessionID) ?? []
export const texts = (w: World, sessionID = "ses_a") => inbox(w, sessionID).map((message) => message.letter.text)

/** The notes each letter of the session's inbox tells, in the order it tells them. */
export const notes = (w: World) => texts(w).map((text) => [...text.matchAll(/Note: (\S+)/g)].map((match) => match[1]))

/** The job `id` ran and ended at `at`, as its runner records it. */
export const endAt = (w: World, id: string, at: number) => {
  MemoryRunner.running(w.runner, id, at - SECOND)
  MemoryRunner.ended(w.runner, id, 0, at)
}
