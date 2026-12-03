// The retention pass loop (./retention.ts): a pass every period until the server begins to shut down, and none after.
import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as MemoryRetention from "@dotfiles/opencode-memory/memory/retention"
import { DAY_MS } from "@dotfiles/opencode-memory/retention"
import * as SqliteStore from "@dotfiles/opencode-memory/sqlite/store"
import { loop, stopped, stopTold, watchStop } from "./retention.ts"

const NOW = 100 * DAY_MS
const SETTINGS = { on: true, days: 30, trees: 1, busy: 3, leaseMs: 3_000 }

describe("the retention pass loop", () => {
  it.effect("runs no pass in the quiet after a start, then one each period, and none once the server begins to shut down", () => {
    const w = MemoryRetention.world(["ses_a", "ses_b", "ses_c", "ses_d"].map((id) => ({ id, parentID: Option.none(), activity: 0, running: false, archived: false })))
    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW)
        const services = yield* Layer.build(Layer.merge(MemoryRetention.layer(w), SqliteStore.layer(":memory:")))
        const closing = yield* Deferred.make<void>()
        const fiber = yield* Effect.forkScoped(loop(SETTINGS, { everyMs: 1_000, startQuietMs: 10_000 }, services, { wait: Deferred.await(closing), now: Deferred.isDone(closing) }))
        yield* TestClock.adjust(10_000)
        expect(w.removes).toHaveLength(0)
        yield* TestClock.adjust(1_000)
        yield* TestClock.adjust(1_000)
        expect(w.removes).toHaveLength(2)
        yield* Deferred.complete(closing, Effect.void)
        yield* TestClock.adjust(5_000)
        expect(w.removes).toHaveLength(2)
        expect(w.sessions.size).toBe(2)
        // The loop ended: joining it returns (a loop still running would hold the test until its timeout).
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true)
      }),
    )
  })

  it.effect("an instance started after the process was told to stop runs no pass", () => {
    const w = MemoryRetention.world(["ses_a", "ses_b"].map((id) => ({ id, parentID: Option.none(), activity: 0, running: false, archived: false })))
    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW)
        const services = yield* Layer.build(Layer.merge(MemoryRetention.layer(w), SqliteStore.layer(":memory:")))
        yield* watchStop
        // The signal, as the host's process gets it; then a plugin instance starts (a location opened during teardown).
        process.emit("SIGTERM")
        const fiber = yield* Effect.forkScoped(loop(SETTINGS, { everyMs: 1_000, startQuietMs: 0 }, services, { wait: stopped, now: stopTold }))
        yield* TestClock.adjust(5_000)
        expect(w.removes).toHaveLength(0)
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true)
      }),
    )
  })
})
