// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers cmd/kernel/server.ts imports; shell-end.fixture.ts provides stand-in Workers and starts no worker
// Law (shell-end-near-turn-end-still-wakes): a background shell that ends just before its session's turn wakes the
// session once, and the session never sits idle on a shell that ended untold. The measured loss (2026-12-21, twice on
// one worker): a cell's second look ended the turn (`turnEnds`), its later `.wait()` took the shell's end on itself, so
// no notice followed, and the turn ended 2 to 3 s after with no request that read the answer. The rules are
// ../../mods/wake/ShellEnd.tla's.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationTest } from "../../sim/seed.ts"
import { check, drawn, played, reads, SECOND, STARTS, type Step, wait } from "./shell-end.fixture.ts"

describe("a background shell's end near its turn's end", () => {
  for (const [start, from] of Object.entries(STARTS))
    for (const child of [true, false])
      for (const awaited of [true, false])
        simulationTest(
          `${start}, ${["in a root", "in a subagent"][Number(child)]}, ${["not awaited", "awaited with .wait()"][Number(awaited)]}: it ends 2 to 3 s before the turn, which a second look ended, and wakes the session once (20 seeds)`,
          Effect.gen(function* () {
            for (let seed = 1; seed <= 20; seed++) {
              const gap = drawn(seed, 1, 2_000, 3_001)
              const ending: ReadonlyArray<Step> = [[{ sleep: 6 * SECOND }, { sleep: gap }], [wait(9_000), { sleep: gap }]][Number(awaited)] ?? []
              const run = yield* played(seed, [[from(6)], [check, check, ...ending]], child)
              const label = `seed ${seed}, gap ${gap} ms`
              expect({ label, told: run.told(), read: reads(run.requests().at(-1)?.text ?? "") }).toEqual({ label, told: 1, read: true })
              // Nothing is told again: not by a reload, nor in the next turn (one seed in four).
              if (seed % 4 !== 0) continue
              yield* run.world.restart
              yield* run.world.prompt(run.session, "and now?")
              yield* run.world.advance(60 * SECOND)
              expect({ label, told: run.told() }).toEqual({ label, told: 1 })
            }
          }),
          simulationBudget(120_000),
        )
})
