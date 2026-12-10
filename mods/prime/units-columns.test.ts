// The dock's unit rows in fixed columns: name, track, stage, count, model, status. Each column starts at one x on
// every row the list shows, a row with nothing for one leaves it blank, and what a row waits on starts where the
// others' status does.
import { describe, expect, test } from "bun:test"
import type { Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Option } from "effect"
import { shownUnits, textOf, unitColumns, unitLine, unitsOf, type UnitSegment } from "./units.ts"

const NOW = 10_000_000
const STATUS: ReadonlyArray<UnitSegment["kind"]> = ["update", "wait"]

/** Where each kind of segment starts on a line. */
const startOf = (segments: ReadonlyArray<UnitSegment>, kinds: ReadonlyArray<UnitSegment["kind"]>) =>
  Option.map(
    Arr.findFirstIndex(segments, (segment) => kinds.includes(segment.kind)),
    (at) => segments.slice(0, at).reduce((sum, segment) => sum + Array.from(segment.text).length, 0),
  )

const lines = (rows: ReadonlyArray<Row>, width: number) => {
  const shown = shownUnits(unitsOf(rows, [], NOW), false)
  const cols = unitColumns(shown, width)
  return shown.map((unit) => unitLine(unit, width, cols, Option.none()))
}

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

describe("the dock's unit columns", () => {
  test("for any mix of rows at widths 60 to 200, every row's status starts at one column, so does the model column, and the time column before it", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rows = mix(seed)
      for (const width of [60, 72, 90, 120, 160, 200]) {
        const drawn = lines(rows, width)
        const status = new Set(drawn.map((line) => Option.getOrElse(startOf(line, STATUS), () => -1)))
        expect([seed, width, [...status]]).toEqual([seed, width, [Option.getOrElse(startOf(drawn[0] ?? [], STATUS), () => -1)]])
        expect(status.has(-1)).toBe(false)
        const model = new Set(drawn.flatMap((line) => Option.toArray(startOf(line, ["model"]))))
        expect([seed, width, model.size]).toEqual([seed, width, Math.min(1, model.size)])
        // Shown, the column is on every row, blank where a row has no model.
        expect([seed, width, new Set(drawn.map((line) => Option.isSome(startOf(line, ["model"])))).size]).toEqual([seed, width, 1])
        for (const line of drawn) expect(Array.from(textOf(line)).length).toBeLessThanOrEqual(width)
        // The time is its own column before the status: it starts and ends at one x on every row, the status after it.
        const times = new Set(drawn.flatMap((line) => Option.toArray(Option.map(startOf(line, ["time"]), (at) => `${at}+${Array.from(textOf(line.filter((segment) => segment.kind === "time"))).length}`))))
        expect([seed, width, times.size]).toEqual([seed, width, 1])
        for (const line of drawn)
          Option.map(Option.all([startOf(line, ["update", "wait"]), startOf(line, ["time"])]), ([status, time]) => {
            const long = Array.from(textOf(line.filter((segment) => segment.kind === "time"))).length
            expect([seed, width, status - time - long]).toEqual([seed, width, 2])
          })
      }
    }
  })

  test("the owner's dock at 120 columns: two working rows and two waiting on their shells, their status in one column, a model blank where none is known, each time right-aligned in its column before the status", () => {
    const row = (id: string, unit: string, extra: Partial<Row>): Row => ({ id, depth: 0, role: "implementor", tone: "other", unit: `${unit} r2 (lane: /w/${unit})`, state: "working", update: "", ...extra })
    const drawn = lines(
      [
        row("a", "NB2-FRONT-SHELL", { since: NOW - 461_000, update: "starting", modelID: "claude-fable-5-2:medium" }),
        row("b", "NB2-FRONT-POLY", { since: NOW - 4_080_000, update: "running tail +1 poly-gap-h4.log", modelID: "claude-opus-5-5:high" }),
        row("c", "ORCH-GRAPH", { state: "waiting", since: NOW - 14_000, wait: { on: "shell" }, modelID: "gemini-4-neon-high" }),
        row("d", "NB2-MIR", { state: "waiting", since: NOW - 1_140_000, wait: { on: "shell" } }),
      ],
      120,
    ).map(textOf)
    expect(drawn).toEqual([
      "NB2-MIR          ●──◆──○  implement                   19m  waits on its shell",
      "ORCH-GRAPH       ●──◆──○  implement  neon high        14s  waits on its shell",
      "NB2-FRONT-POLY   ●──◆──○  implement  opus high     1h 08m  running tail +1 poly-gap-h4.log",
      "NB2-FRONT-SHELL  ●──◆──○  implement  fable medium  7m 41s  starting",
    ])
  })
})
