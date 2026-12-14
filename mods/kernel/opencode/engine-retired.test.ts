// The engine of a session the store keeps on Luau, the retired engine, over restarts: its `kernel-engine:` row is
// never written (an earlier version reads the session as Luau's still), and its notice is told once. The model: one
// server holds a store at a time, each restart a new `enginesOf` over the same storage; a cell is `fix`, the run,
// `announce`, then its answer reaching the session. A process can end between any two of those steps.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { type EngineStore, enginesOf, ENGINE_PREFIX, retiredNotice, TOLD_PREFIX } from "../engine.ts"

const SESSION = "ses_luau"

/** The plugin's storage over `rows`. */
const storeOf = (rows: Map<string, unknown>): EngineStore => ({
  get: (key) => Effect.sync(() => rows.get(key)),
  set: (key, value) => Effect.sync(() => void rows.set(key, value)),
})

/** How far a process's one cell gets before the process ends: 0 not started, 1 fixed, 2 announced, 3 answered. */
type Reach = 0 | 1 | 2 | 3

/** One process's cell, cut at `reach`: the notices its answer carried to the session. */
const cell = (rows: Map<string, unknown>, reach: Reach, byAgent: Record<string, "bun" | "luau" | "psychoscript"> = {}) =>
  Effect.gen(function* () {
    const engines = enginesOf("bun", byAgent, storeOf(rows))
    if (reach === 0) return []
    yield* engines.fix(SESSION, "luau")
    if (reach === 1) return []
    const notice = yield* engines.announce(SESSION)
    if (reach === 2) return []
    return Option.toArray(notice)
  })

const REACHES: ReadonlyArray<Reach> = [0, 1, 2, 3]

describe("a session the store keeps on Luau, over restarts", () => {
  it.effect("over two cut processes and a third that answers, in every order of cuts: told at most once, and once unless a cut fell between the told mark and the answer; its Luau row never written", () =>
    Effect.gen(function* () {
      for (const first of REACHES)
        for (const second of REACHES) {
          const rows = new Map<string, unknown>([[ENGINE_PREFIX + SESSION, "luau"]])
          const told = [...(yield* cell(rows, first)), ...(yield* cell(rows, second)), ...(yield* cell(rows, 3))]
          const lost = first === 2 || (first !== 3 && second === 2)
          expect({ first, second, told }).toEqual({ first, second, told: Arr.filter([retiredNotice("bun")], () => !lost) })
          expect(rows.get(ENGINE_PREFIX + SESSION)).toBe("luau")
          // Any later process tells nothing: the mark is down whenever a notice could have been answered.
          expect(yield* cell(rows, 3)).toEqual([])
        }
    }))

  it.effect("cells of one process that end together: one of them carries the notice", () =>
    Effect.gen(function* () {
      const rows = new Map<string, unknown>([[ENGINE_PREFIX + SESSION, "luau"]])
      const engines = enginesOf("bun", {}, storeOf(rows))
      const notices = yield* Effect.all(
        Arr.makeBy(4, () => engines.fix(SESSION, "luau").pipe(Effect.andThen(engines.announce(SESSION)))),
        { concurrency: 4 },
      )
      expect(Arr.getSomes(notices)).toEqual([retiredNotice("bun")])
      expect(rows.get(TOLD_PREFIX + SESSION)).toBe("bun")
    }))

  it.effect("once told, it keeps the engine it was told of though the config moves its agent later", () =>
    Effect.gen(function* () {
      const rows = new Map<string, unknown>([[ENGINE_PREFIX + SESSION, "luau"]])
      expect(yield* cell(rows, 3)).toEqual([retiredNotice("bun")])
      const later = enginesOf("bun", { luau: "psychoscript" }, storeOf(rows))
      expect(yield* later.fix(SESSION, "luau")).toBe("bun")
      expect(later.moved(SESSION)).toBe(true)
      expect(yield* later.announce(SESSION)).toEqual(Option.none())
    }))
})
