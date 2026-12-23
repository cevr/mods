// @reads all
// @reads-reason subprocess reads at mods/prime/tui/answer-cost.test.ts: answer-cost.count.ts and what it mounts
// The law of the owner's answer letters: a row measurement, a pass over the notices, a learn of the prompts and a
// streamed token read no part of the transcript, however long it is and however many letters it holds, and a new part
// costs one decode, its own; and the answers kept that way are the ones a walk over the whole transcript finds,
// whatever arrives in whatever order. Counted, never timed (answer-cost.count.ts), each case in a process of its own:
// Bun's tests resolve Solid's server build, which never re-runs a computation.
import { describe, expect } from "bun:test"
import { Effect, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"

const Cost = Schema.Struct({ visits: Schema.Number, decodes: Schema.Number })
const Passes = Schema.Struct({
  own: Schema.Number,
  choices: Schema.Array(Schema.Number),
  learned: Schema.Number,
  reads: Schema.Record(Schema.String, Cost),
  asking: Cost,
  calling: Cost,
})
const Arrivals = Schema.Array(Schema.Struct({ seed: Schema.Number, choices: Schema.Number, differed: Schema.Array(Schema.String) }))

const counted = Effect.fn("AnswerCost.counted")(function* <A, I>(says: Schema.Codec<A, I>, ...words: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const script = yield* path.fromFileUrl(new URL("answer-cost.count.ts", import.meta.url))
  const out = yield* spawner.string(
    ChildProcess.make("bun", ["--conditions=browser", script, ...words], { stdin: "ignore", stderr: "inherit", forceKillAfter: "5 seconds" }),
  )
  return yield* Schema.decodeEffect(Schema.fromJsonString(says))(out)
})

const NOTHING = { visits: 0, decodes: 0 }

describe("the owner's answer letters in a long transcript", () => {
  for (const parts of [200, 2_000, 20_000])
    for (const letters of [1, 5, 25])
      platformTest(`${letters} letters over ${parts} parts: the rows read no part, and a new part costs its own decode`, Effect.gen(function* () {
        const found = yield* counted(Passes, "passes", String(parts), String(letters))
        expect(found).toMatchObject({ own: letters, choices: Array.from({ length: letters }, () => 2), learned: letters + 1 })
        expect(found.reads).toEqual({ measure: NOTHING, notices: NOTHING, learn: NOTHING, token: NOTHING, message: NOTHING })
        expect(found.asking.decodes).toBe(1)
        expect(found.calling.decodes).toBe(0)
        // The parts of the step that took it, never another's.
        expect(Math.max(found.asking.visits, found.calling.visits)).toBeLessThanOrEqual(4)
      }), hangGuard("process-fixture"))

  platformTest("whatever arrives in whatever order, the rows read what a walk over the transcript finds", Effect.gen(function* () {
    const seeds = yield* counted(Arrivals, "arrivals", "40")
    expect(seeds.filter((each) => each.differed.length > 0)).toEqual([])
    expect(seeds.reduce((sum, each) => sum + each.choices, 0)).toBeGreaterThan(100)
  }), hangGuard("process-fixture"))
})
