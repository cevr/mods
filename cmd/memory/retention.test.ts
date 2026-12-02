// The retention pass loop (./retention.ts): a pass every period until the server begins to shut down, and none after.
import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer, Option, Ref } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as MemoryRetention from "@dotfiles/opencode-memory/memory/retention"
import { DAY_MS } from "@dotfiles/opencode-memory/retention"
import * as SqliteStore from "@dotfiles/opencode-memory/sqlite/store"
import { loop } from "./retention.ts"

const NOW = 100 * DAY_MS
const SETTINGS = { on: true, days: 30, trees: 1, busy: 3, leaseMs: 3_000 }

describe("the retention pass loop", () => {
  it.effect("runs a pass each period, and none once the server begins to shut down", () => {
    const w = MemoryRetention.world(["ses_a", "ses_b", "ses_c", "ses_d"].map((id) => ({ id, parentID: Option.none(), activity: 0, running: false, archived: false })))
    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW)
        const services = yield* Layer.build(Layer.merge(MemoryRetention.layer(w), SqliteStore.layer(":memory:")))
        const closing = yield* Ref.make(false)
        const fiber = yield* Effect.forkScoped(loop(SETTINGS, 1_000, services, Ref.get(closing)))
        yield* TestClock.adjust(1_000)
        yield* TestClock.adjust(1_000)
        expect(w.removes).toHaveLength(2)
        yield* Ref.set(closing, true)
        yield* TestClock.adjust(5_000)
        expect(w.removes).toHaveLength(2)
        expect(w.sessions.size).toBe(2)
        // The loop ended: joining it returns (a loop still running would hold the test until its timeout).
        expect(yield* Fiber.join(fiber)).toBe(true)
      }),
    )
  })
})
