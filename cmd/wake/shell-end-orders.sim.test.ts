// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers cmd/kernel/server.ts imports; shell-end.fixture.ts provides stand-in Workers and starts no worker
// Law (shell-end-near-turn-end-still-wakes), over the orders of steps: whatever a session's cells do with a background
// shell, and whenever it ends, the model reads its end, and no notice of it comes twice (../../mods/wake/ShellEnd.tla).
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationTest } from "../../sim/seed.ts"
import { check, drawn, encodeJson, played, reads, STARTS, type Step, wait } from "./shell-end.fixture.ts"

describe("a background shell's end, whatever its session's cells do", () => {
  simulationTest(
    "any order: a shell of any length, looks, waits, kills and pauses in any order; its end is read by the model, told at most once beside the answer that gave it (60 seeds)",
    Effect.gen(function* () {
      const steps: ReadonlyArray<(seed: number, salt: number) => Step> = [
        () => check,
        (seed, salt) => wait(drawn(seed, salt, 100, 6_000)),
        (seed, salt) => ({ sleep: drawn(seed, salt, 0, 5_000) }),
        () => check,
        () => ({ shell: { action: "kill" } }),
      ]
      for (let seed = 1; seed <= 60; seed++) {
        const cells = Array.from({ length: drawn(seed, 2, 1, 4) }, (_, cell) =>
          Array.from({ length: drawn(seed, 10 + cell, 1, 6) }, (_, step) => {
            const salt = 100 + cell * 10 + step
            return (steps[drawn(seed, salt, 0, steps.length)] ?? (() => check))(seed, salt + 1_000)
          }),
        )
        const start = Object.values(STARTS)[seed % 2] ?? STARTS.background
        const run = yield* played(seed, [[start(drawn(seed, 3, 2, 12))], ...cells], seed % 3 === 0)
        const label = `seed ${seed}: ${encodeJson(cells)}`
        expect({ label, read: reads(run.requests().at(-1)?.text ?? "") }).toEqual({ label, read: true })
        expect(run.told(), label).toBeLessThanOrEqual(1)
      }
    }),
    simulationBudget(180_000),
  )
})
