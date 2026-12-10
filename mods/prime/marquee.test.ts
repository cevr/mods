// L2 and L3, a phone's row that does not fit (marquee.ts, units.ts `unitParts`): the part after its name and track
// moves as a marquee, and the owner's horizontal scroll moves it by hand. For every mix of rows (wide glyphs in what
// they say) at every phone width: over one full cycle every cell of the row is seen; the window is always the same
// cells wide and never shows half of a wide glyph; the name and the track stay put; a row that fits never moves. A
// hand scroll moves the window a step of cells, within [0, overflow].
import { describe, expect, test } from "bun:test"
import type { Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Option } from "effect"
import { cellsOf, cycleOf, marqueeAt, MARQUEE_PAUSE, nudged, overflowOf, SCROLL_STEP, sidewaysOf, windowOf } from "./marquee.ts"
import { COMPACT_WIDTH } from "./rows.ts"
import { narrowColumns, shownUnits, textOf, unitParts, unitsOf } from "./units.ts"

const NOW = 10_000_000

/** A seeded generator, so a failure replays. */
const draws = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state % below
  }
}

/** What a row says: short, long, and with wide glyphs (two cells each) and an emoji. */
const SAYS = ["ok", "running tail +1 poly-gap-h4.log and more words than fit", "読み込み中 parser 日本語 の設定", "build 🚀 ship 🚀 done", ""]
const MODELS = ["claude-opus-5-5:high", "claude-fable-5-2:medium", "gemini-4-neon-high", "gpt-6", ""]
const UNITS = ["dock-routes", "NB2-FRONT-SHELL", "a-very-long-unit-name-that-runs-on", "x"]

/** A mix of rows: working, waiting on a shell or a child, held, with or without a model, some under a parent. */
const mix = (seed: number): ReadonlyArray<Row> => {
  const next = draws(seed)
  return Array.from({ length: 2 + next(7) }, (_, at): Row => {
    const kind = next(4)
    const model = Option.getOrElse(Arr.get(MODELS, next(MODELS.length)), () => "")
    const base: Row = {
      id: `s${at}`,
      depth: 0,
      role: "implementor",
      tone: "other",
      unit: `${UNITS[next(UNITS.length)]}-${at} r1 (lane: /w/u${at})`,
      state: "working",
      update: Option.getOrElse(Arr.get(SAYS, next(SAYS.length)), () => ""),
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
    return Option.getOrElse(Arr.get(waits, kind), () => base)
  })
}


const graphemes = new Intl.Segmenter([], { granularity: "grapheme" })
/** Each cell of a run of text: the grapheme that starts there, or "" for the second cell of a wide one. */
const cellMap = (text: string): ReadonlyArray<string> =>
  Array.from(graphemes.segment(text)).flatMap(({ segment }) => [segment, ...Array.from({ length: Bun.stringWidth(segment) - 1 }, () => "")])

/** Every phone row of every mix at the phone widths, as the dock draws it: its lead, its rest, the room the rest has. */
const phoneRows = function* () {
  for (let seed = 1; seed <= 40; seed++) {
    const units = shownUnits(unitsOf(mix(seed), [], NOW), false)
    for (let width = 30; width < COMPACT_WIDTH; width += 5) {
      const cols = narrowColumns(units, width)
      for (const unit of units) {
        const parts = unitParts(unit, cols, Option.none())
        const room = width - cellsOf(parts.lead)
        yield { context: `seed ${seed} width ${width} ${unit.name}`, parts, room, overflow: overflowOf(cellsOf(parts.rest), room) }
      }
    }
  }
}

describe("a phone's row that does not fit moves as a marquee", () => {
  test("over one cycle every cell of the row is seen, the window keeps its width and never splits a wide glyph, and the name and track stay put", () => {
    let moving = 0
    for (const { context, parts, room, overflow } of phoneRows()) {
      const lead = textOf(parts.lead)
      // The lead is the name and the track: the same text at every step, the part that moves after it.
      expect(parts.lead.some((segment) => segment.kind === "name"), context).toBe(true)
      expect(parts.lead.some((segment) => segment.kind === "rail"), context).toBe(true)
      expect(parts.rest.some((segment) => segment.kind === "stage"), context).toBe(false)
      if (overflow === 0) continue
      moving++
      const source = cellMap(textOf(parts.rest))
      const seen = new Set<number>()
      for (let tick = 0; tick < cycleOf(overflow); tick++) {
        const offset = marqueeAt(tick, overflow)
        expect(offset >= 0 && offset <= overflow, context).toBe(true)
        const window = windowOf(parts.rest, offset, room)
        const drawn = cellMap(textOf(window))
        expect([context, tick, Bun.stringWidth(lead + textOf(window))]).toEqual([context, tick, cellsOf(parts.lead) + room])
        drawn.forEach((cell, at) => {
          const from = source[offset + at]
          // A glyph is drawn where it is in the row, whole; a blank stands for half a wide glyph at an edge.
          if (cell !== " " && cell !== "") expect([context, tick, at, cell]).toEqual([context, tick, at, from])
          if (cell === "") expect([context, tick, at, Bun.stringWidth(Option.getOrElse(Arr.get(drawn, at - 1), () => "")) === 2]).toEqual([context, tick, at, true])
          if (cell === from || (cell === "" && from === "")) seen.add(offset + at)
        })
      }
      expect([context, source.length - seen.size]).toEqual([context, 0])
    }
    // The mixes hold rows that move, wide glyphs among them.
    expect(moving).toBeGreaterThan(50)
  })

  test("a row that fits never moves, and the marquee rests at either end before it turns", () => {
    for (let tick = 0; tick < 50; tick++) expect(marqueeAt(tick, 0)).toBe(0)
    expect(cycleOf(0)).toBe(0)
    const overflow = 5
    const offsets = Array.from({ length: cycleOf(overflow) }, (_, tick) => marqueeAt(tick, overflow))
    expect(offsets.slice(0, MARQUEE_PAUSE)).toEqual(Array(MARQUEE_PAUSE).fill(0))
    expect(offsets.filter((at) => at === overflow)).toHaveLength(MARQUEE_PAUSE)
    // A cell a step, never a jump: each step moves the window by at most one cell.
    offsets.forEach((at, tick) => expect(Math.abs(at - Option.getOrElse(Arr.get(offsets, (tick + 1) % offsets.length), () => 0))).toBeLessThanOrEqual(1))
  })
})

describe("the owner's horizontal scroll", () => {
  test("a sideways wheel step or shift with the wheel moves a row; a plain wheel step does not", () => {
    expect([sidewaysOf("left", false), sidewaysOf("right", false), sidewaysOf("up", true), sidewaysOf("down", true)]).toEqual([-SCROLL_STEP, SCROLL_STEP, -SCROLL_STEP, SCROLL_STEP])
    expect([sidewaysOf("up", false), sidewaysOf("down", false), sidewaysOf("", true)]).toEqual([0, 0, 0])
  })

  test("moves the window by its step of cells, within [0, overflow]", () => {
    for (let overflow = 0; overflow < 40; overflow++)
      for (let offset = 0; offset <= overflow; offset++)
        for (const by of [SCROLL_STEP, -SCROLL_STEP]) {
          const next = nudged(offset, by, overflow)
          expect([overflow, offset, by, next >= 0 && next <= overflow]).toEqual([overflow, offset, by, true])
          expect([overflow, offset, by, next]).toEqual([overflow, offset, by, Math.min(Math.max(0, offset + by), overflow)])
        }
  })
})
