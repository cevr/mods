// L1 and L2, a phone's panel row (panel.ts `narrowParts`, marquee.ts): on a phone-width terminal the rows of every
// tab — a job's and a shell's, an alarm's, a monitor's, and a subagent's as this tab lists them — keep their mark and
// their name put, and the rest of the row (its model, what it last did, its state, its time, its last-heard age), whole,
// moves through the room left: over one cycle every cell of it is read, the window keeps its width and never splits a
// wide glyph, and a row that fits never moves. A hand's step moves the same window by its cells, within [0, overflow].
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import type { JobEntry } from "./jobs.ts"
import { cellsOf, cycleOf, marqueeAt, nudged, overflowOf, windowOf } from "./marquee.ts"
import { alarmLine, jobLine, monitorLine, narrowAt, narrowParts, shellLine, subagentLine, type Cell, type Line } from "./panel.ts"
import { COMPACT_WIDTH } from "./rows.ts"
import type { ShellEntry } from "./shells.ts"
import type { WakeEntry } from "./wakes.ts"

/** 2026-11-12, in epoch ms: the rows read only differences from it. */
const NOW = 1_794_517_200_000
const MINUTE = 60_000
/** A wide glyph's cells (two each) among the row's own words. */
const WIDE = "読み込み中 日本語"

const job = (over: Partial<JobEntry>): JobEntry => ({
  id: "jb01",
  note: "Read the build's failures and retry the flaky suite",
  command: "bun run build --verbose --all-targets --fail-fast --no-bail",
  cwd: "/nonexistent/loop-probe-x",
  setAt: NOW - 60 * MINUTE,
  startedAt: Option.some(NOW - 65_000),
  endedAt: Option.none(),
  exitCode: Option.none(),
  logTail: "",
  state: "running",
  ...over,
})

const shell: ShellEntry = {
  id: "sh_1",
  status: "running",
  command: `bun test ${WIDE} --timeout 300000 --parallel`,
  metadata: { description: "run the suite" },
  time: { started: NOW - 65_000 },
}

const alarm: WakeEntry = { id: "w1", kind: "alarm", dueAt: NOW + 252_000, note: "Check CI then land the release", mode: "wake" }
const monitor: WakeEntry = {
  id: "m1",
  kind: "monitor",
  dueAt: NOW + 3_600_000,
  setAt: NOW - 12 * MINUTE,
  note: "watch",
  mode: "wake",
  command: "gh pr checks 12 --watch --interval 60 --required",
  intervalSeconds: 60,
  last: { at: NOW - 30_000, exitCode: 1, output: `build pending ${WIDE}` },
}

/** Every tab's rows, as the dock lays them out: a job's, a shell's, an alarm's, a monitor's and a subagent's. */
const LINES: ReadonlyArray<Line> = [
  jobLine(job({}), NOW, "◆"),
  jobLine(job({ id: "jb02", state: "exited", exitCode: Option.some(0), endedAt: Option.some(NOW - 5_000), note: `${WIDE} linted the tree` }), NOW, "●"),
  shellLine(shell, NOW, `ok 1 passed\n${WIDE}\n`, "◇"),
  alarmLine(alarm, NOW),
  monitorLine(monitor, NOW, "◆"),
  subagentLine(
    {
      id: "ses_child",
      depth: 0,
      role: "implementor",
      tone: "implementor",
      model: { name: "opus", version: "5.5" },
      unit: "Corpus HP",
      state: "working",
      update: "editing src/corpus.ts",
      since: NOW - 220 * MINUTE,
      heard: NOW - 13 * MINUTE,
    },
    NOW,
    "◆",
  ),
]

const textOf = (cells: ReadonlyArray<Cell>) => cells.map((cell) => cell.text).join("")
/** A row's words: the parts it says, none empty and none dropped. */
const words = (line: Line) => [line.role, line.model, line.status, line.state, line.time, line.stale].filter((word) => word !== "")

const graphemes = new Intl.Segmenter([], { granularity: "grapheme" })
/** Each cell of a run of text: the grapheme that starts there, or "" for the second cell of a wide one. */
const cellMap = (text: string): ReadonlyArray<string> =>
  Array.from(graphemes.segment(text)).flatMap(({ segment }) => [segment, ...Array.from({ length: Bun.stringWidth(segment) - 1 }, () => "")])

/** The phone widths the laws hold at: under rows.ts's COMPACT_WIDTH. */
const PHONE = Array.from({ length: COMPACT_WIDTH - 30 }, (_, at) => 30 + at)

describe("a phone's panel row", () => {
  test("says every word of the row: the mark and the name put, and the rest whole after them", () => {
    for (const width of PHONE)
      for (const line of LINES) {
        const parts = narrowParts(line, width)
        const lead = textOf(parts.lead)
        const rest = textOf(parts.rest)
        // The mark leads: the row's diamond and, where it has one, its kind word.
        expect([width, lead.startsWith(line.glyph)]).toEqual([width, true])
        if (line.role !== "") expect([width, lead.includes(line.role)]).toEqual([width, true])
        // The name is put too, whole or cut at its end: its first word is there, at one place in the lead.
        if (line.name !== "") expect([width, lead.includes(Array.from(line.name).slice(0, 1).join(""))]).toEqual([width, true])
        // Nothing the row says is dropped: the lead and the rest hold every word of it.
        for (const word of [...words(line), line.role]) expect([width, word, `${lead}${rest}`.includes(word)]).toEqual([width, word, true])
        // It never draws wider than the pane.
        expect([width, Bun.stringWidth(lead) + parts.room <= width]).toEqual([width, true])
      }
  })

  test("moves the rest a cell a step so every cell is read over one cycle, keeps the lead put, and never moves a row that fits", () => {
    let moving = 0
    for (const width of PHONE)
      for (const line of LINES) {
        const parts = narrowParts(line, width)
        const lead = textOf(parts.lead)
        // The moving part is the rest, in the room the marquee's law gives it.
        expect([width, parts.overflow]).toEqual([width, overflowOf(cellsOf(parts.rest), parts.room)])
        if (parts.overflow === 0) {
          // A row that fits: all of it, always in the same cells, never moving.
          expect(textOf(windowOf(parts.rest, 0, parts.room)).trimEnd()).toBe(textOf(parts.rest))
          expect(marqueeAt(7, parts.overflow)).toBe(0)
          expect(textOf(narrowAt(parts, 0))).toBe(lead + textOf(parts.rest))
          continue
        }
        moving++
        expect([width, parts.room]).toEqual([width, parts.room])
        expect([width, parts.room > 0]).toEqual([width, true])
        const source = cellMap(textOf(parts.rest))
        const seen = new Set<number>()
        for (let tick = 0; tick < cycleOf(parts.overflow); tick++) {
          const offset = marqueeAt(tick, parts.overflow)
          expect([width, offset >= 0 && offset <= parts.overflow]).toEqual([width, true])
          const drawn = narrowAt(parts, offset)
          const window = textOf(drawn)
          // The lead stays put: the same cells, then the window, then the row's end.
          expect(window.startsWith(lead)).toBe(true)
          expect([width, Bun.stringWidth(window)]).toEqual([width, Bun.stringWidth(lead) + parts.room])
          const inWindow = cellMap(window.slice(lead.length))
          inWindow.forEach((cell, at) => {
            const from = source[offset + at]
            // A glyph is drawn where it is in the row, whole; a blank stands for half a wide glyph at an edge.
            if (cell !== " " && cell !== "") expect([width, tick, at, cell]).toEqual([width, tick, at, from])
            if (cell === from || (cell === "" && from === "")) seen.add(offset + at)
          })
        }
        expect([width, line.name, source.length - seen.size]).toEqual([width, line.name, 0])
      }
    // The mixes hold rows that move at more than one width.
    expect(moving).toBeGreaterThan(50)
  })

  test("a hand's step moves the same window by its cells, within [0, overflow]", () => {
    for (const width of PHONE)
      for (const line of LINES) {
        const parts = narrowParts(line, width)
        for (let offset = 0; offset <= parts.overflow; offset++)
          for (const by of [-4, 4]) {
            const next = nudged(offset, by, parts.overflow)
            expect([width, offset, by, next >= 0 && next <= parts.overflow]).toEqual([width, offset, by, true])
            expect([width, offset, by, textOf(narrowAt(parts, next))]).toEqual([width, offset, by, textOf(narrowAt(parts, nudged(offset, by, parts.overflow)))])
          }
      }
  })
})
