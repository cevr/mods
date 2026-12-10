// L1, the dock's column priority (owner, 2026-12-07, by a phone recording): on a narrow row the owner reads the name,
// the track and the model with its effort; the stage word (plan, implement, verify) says what the track already says,
// so it is the first column to give way. For every mix of rows at every width: while the stage word shows, so do the
// name, the track and the model with its effort as the widest row draws them; at the widest width where the stage word
// has gone, the track and the model still show. Wide, every line is today's, byte for byte.
import { describe, expect, test } from "bun:test"
import type { Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Option } from "effect"
import { shownUnits, textOf, unitColumns, unitLine, unitsOf, type UnitSegment } from "./units.ts"

const NOW = 10_000_000

/** A seeded generator, so a failure replays. */
const draws = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state % below
  }
}

const MODELS = ["claude-opus-5-5:high", "claude-fable-5-2:medium", "gemini-4-neon-high", "gpt-6", ""]
const UNITS = ["dock-routes", "NB2-FRONT-SHELL", "a-very-long-unit-name-that-runs-on", "x"]

/** A mix of rows: working, waiting on a shell or a child, held, with or without a model, some under a parent. */
const mix = (seed: number): ReadonlyArray<Row> => {
  const next = draws(seed)
  return Array.from({ length: 2 + next(7) }, (_, at): Row => {
    const kind = next(4)
    const model = MODELS[next(MODELS.length)] ?? ""
    const base: Row = {
      id: `s${at}`,
      depth: 0,
      role: "implementor",
      tone: "other",
      unit: `${UNITS[next(UNITS.length)]}-${at} r1 (lane: /w/u${at})`,
      state: "working",
      update: "running tail +1 poly-gap-h4.log and more words than fit",
      since: NOW - next(5_000_000),
      ...Object.fromEntries([["modelID", model]].filter(() => model !== "")),
      ...Object.fromEntries([["parent", `s${at - 1}`]].filter(() => at > 0 && next(3) === 0)),
    }
    const waits: ReadonlyArray<Row> = [
      base,
      { ...base, state: "waiting", wait: { on: "shell" } },
      { ...base, state: "waiting", wait: { on: "child", id: `s${at + 1}` } },
      { ...base, state: "latched", wait: { on: "held", what: "rate limit", until: NOW + 7 * 60_000 } },
    ]
    return waits[kind] ?? base
  })
}


const lines = (rows: ReadonlyArray<Row>, width: number) => {
  const shown = shownUnits(unitsOf(rows, [], NOW), false)
  const cols = unitColumns(shown, width)
  return shown.map((unit) => unitLine(unit, width, cols, Option.none()))
}

/** The text of a line's segments of `kinds`. */
const partOf = (line: ReadonlyArray<UnitSegment>, kinds: ReadonlyArray<UnitSegment["kind"]>) => textOf(line.filter((segment) => kinds.includes(segment.kind)))
const NAME: ReadonlyArray<UnitSegment["kind"]> = ["branch", "name"]
const TRACK: ReadonlyArray<UnitSegment["kind"]> = ["done", "now", "ahead", "rail"]
const hasStage = (line: ReadonlyArray<UnitSegment>) => line.some((segment) => segment.kind === "stage")

describe("the dock's column priority", () => {
  test("for any mix of rows at widths 20 to 220: while the stage word shows, the name, the track and the model with its effort show whole; just below, the track and the model still do", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rows = mix(seed)
      const full = lines(rows, 400)
      let lowest = Number.POSITIVE_INFINITY
      for (let width = 20; width <= 220; width++) {
        const drawn = lines(rows, width)
        drawn.forEach((line, at) => {
          if (!hasStage(line)) return
          lowest = Math.min(lowest, width)
          const whole = full[at] ?? []
          expect([seed, width, partOf(line, NAME), partOf(line, TRACK), partOf(line, ["model"])]).toEqual([seed, width, partOf(whole, NAME), partOf(whole, TRACK), partOf(whole, ["model"])])
        })
      }
      // The widest width without the stage word keeps the track and the model with its effort.
      const below = lines(rows, lowest - 1)
      below.forEach((line, at) => {
        const whole = full[at] ?? []
        expect([seed, lowest - 1, hasStage(line), partOf(line, TRACK), partOf(line, ["model"])]).toEqual([seed, lowest - 1, false, partOf(whole, TRACK), partOf(whole, ["model"])])
      })
    }
  })

  test("wide (100 to 220 columns), every line of every mix is today's, byte for byte", () => {
    // Wide: every column shows, the stage word too.
    for (let seed = 1; seed <= 200; seed++) for (const line of lines(mix(seed), 100)) expect([seed, partOf(line, ["stage"]) !== ""]).toEqual([seed, true])
    // The hash of these lines as the base (mods origin/main before the dock's narrow rows) drew them.
    const all = Array.from({ length: 200 }, (_, at) => [100, 120, 140, 160, 200, 220].map((width) => lines(mix(at + 1), width).map(textOf).join("\n")).join("\n")).join("\n")
    expect(new Bun.CryptoHasher("sha256").update(all).digest("hex")).toBe("fa46756edd7dc385c7e8d2995b96c6d7b884c740c3a52cee1914cf5a946dc0db")
  })
})
