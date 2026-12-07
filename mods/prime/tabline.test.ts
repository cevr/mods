// The dock's tab line at every width: every tab that has rows is one count of
// it, in the order the dock has always taken (subagents, jobs, automations),
// the selected one whole, each number its own; a tab the line cuts away is
// marked by an arrow at that edge, and the hints only ever take what the
// counts leave. Full words while they fit, the short ones next, a window last.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { HOME_TAB } from "./dock.ts"
import { JOBS_TAB } from "./jobs.ts"
import { cellsOfPieces, FULL_SEP, LEFT_MARK, NOTICE_SEP, RIGHT_MARK, SHORT_SEP, TAB_LINE_MIN, tabLine, type Piece, type TabCounts } from "./tabline.ts"
import { AUTOMATIONS_TAB } from "./wakes.ts"

const TABS: ReadonlyArray<string> = [HOME_TAB, JOBS_TAB, AUTOMATIONS_TAB]

/** The number each tab that has rows counts. */
const numbers = (counts: TabCounts): ReadonlyMap<string, number> => {
  const map = new Map<string, number>()
  map.set(HOME_TAB, counts.subagents)
  if (Option.isSome(counts.jobs)) map.set(JOBS_TAB, counts.jobs.value)
  if (counts.automations > 0) map.set(AUTOMATIONS_TAB, counts.automations)
  return map
}

/** The tabs that have rows, in the line's one order. */
const wantedOrder = (counts: TabCounts) => TABS.filter((tab) => numbers(counts).has(tab))

/** The tab pieces the line draws, in order. */
const drawnTabs = (pieces: ReadonlyArray<Piece>) =>
  pieces.flatMap((piece) => {
    if (piece.kind !== "tab") return []
    return [piece.tab]
  })

/** The arrow for a cut edge, its side's. */
function arrowOf(side: "left" | "right"): string {
  if (side === "left") return LEFT_MARK
  return RIGHT_MARK
}

/** The line's cells as a frame reads them: a mark as its arrow, a tab's count after its lead. */
const shownText = (pieces: ReadonlyArray<Piece>) =>
  pieces
    .map((piece) => {
      if (piece.kind === "mark") return arrowOf(piece.side)
      if (piece.kind === "tab") return `${piece.lead}${piece.text}`
      return piece.text
    })
    .join("")

const hasMark = (pieces: ReadonlyArray<Piece>, side: "left" | "right") => pieces.some((piece) => piece.kind === "mark" && piece.side === side)

/** The drawn count of `tab`, lead and all; empty when the line cut it away. */
const countOf = (pieces: ReadonlyArray<Piece>, tab: string) =>
  Option.match(Option.fromUndefinedOr(pieces.find((piece) => piece.kind === "tab" && piece.tab === tab)), {
    onNone: () => "",
    onSome: (piece) => {
      if (piece.kind !== "tab") return ""
      return `${piece.lead}${piece.text}`
    },
  })

/** The line at a width, and the words a frame would read from it. */
function lineAt(counts: TabCounts, width: number, selected: string) {
  const shown = tabLine(counts, width, selected)
  const text = shownText(shown.pieces)
  return { shown, text, context: `width ${width} selected ${selected}: ${text}` }
}

/** Never wider than the line, every cell counted, and the hints' room exactly what the counts leave. */
function expectFits(counts: TabCounts, width: number, selected: string) {
  const { shown, context } = lineAt(counts, width, selected)
  expect(cellsOfPieces(shown.pieces), context).toBe(shown.used)
  expect(shown.used, context).toBeLessThanOrEqual(width)
  expect(shown.room, context).toBe(Math.max(0, width - shown.used))
}

/** The tabs drawn are the wanted ones, each once, in order; every tab cut away has its edge's arrow. */
function expectOrderAndMarks(counts: TabCounts, width: number, selected: string) {
  const { shown, context } = lineAt(counts, width, selected)
  const wanted = wantedOrder(counts)
  const drawn = drawnTabs(shown.pieces)
  expect(new Set(drawn).size, context).toBe(drawn.length)
  expect(drawn, context).toEqual(wanted.filter((tab) => drawn.includes(tab)))
  for (const tab of wanted) {
    if (drawn.includes(tab)) continue
    const first = drawn[0] ?? wanted[0] ?? HOME_TAB
    const side = (() => {
      if (wanted.indexOf(tab) < wanted.indexOf(first)) return "left"
      return "right"
    })()
    expect(hasMark(shown.pieces, side), `${context}: ${tab} cut, no ${side} arrow`).toBe(true)
  }
}

/** Each count drawn keeps its number, none cut where a count fits; the selected tab reads whole. */
function expectNumbers(counts: TabCounts, width: number, selected: string) {
  const { shown, context } = lineAt(counts, width, selected)
  const wanted = numbers(counts)
  for (const tab of drawnTabs(shown.pieces)) {
    const text = countOf(shown.pieces, tab)
    expect(text, context).toContain(`${wanted.get(tab)}`)
    expect(text, context).not.toContain("…")
  }
  if (!wanted.has(selected)) return
  const selectedText = countOf(shown.pieces, selected)
  expect(selectedText, context).not.toBe("")
  expect(selectedText, context).not.toContain("…")
}

/** A seeded generator (mulberry32), so a failing line names its seed. */
const random = (seed: number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe("the dock's tab line", () => {
  test("at every width from 20 to 140 and over generated counts, each tab is a whole count, in order, marked where cut, the selected one whole", () => {
    for (let seed = 1; seed <= 120; seed++) {
      const next = random(seed)
      const noJobs = Math.floor(next() * 4) === 0
      const jobs = (() => {
        if (noJobs) return Option.none<number>()
        return Option.some(Math.floor(next() * 120))
      })()
      const counts: TabCounts = { subagents: Math.floor(next() * 120), jobs, automations: Math.floor(next() * 25), notices: Math.floor(next() * 6) }
      for (let width = TAB_LINE_MIN; width <= 140; width += 2) {
        for (const selected of TABS) {
          expectFits(counts, width, selected)
          expectOrderAndMarks(counts, width, selected)
          expectNumbers(counts, width, selected)
        }
      }
    }
  })

  test("full words while they fit, the short ones next, a window last", () => {
    const counts: TabCounts = { subagents: 12, jobs: Option.some(10), automations: 5, notices: 3 }
    const wide = tabLine(counts, 140, HOME_TAB)
    expect(wide.labels).toBe("full")
    expect(shownText(wide.pieces)).toBe(`◆ 12 subagents${FULL_SEP}10 jobs${FULL_SEP}5 automations${NOTICE_SEP}3 notices`)
    const phone = tabLine(counts, 45, HOME_TAB)
    expect(phone.labels).toBe("short")
    expect(shownText(phone.pieces)).toBe(`◆ 12 sub${SHORT_SEP}10 job${SHORT_SEP}5 auto${NOTICE_SEP}3 notices`)
    const crowded: TabCounts = { subagents: 120, jobs: Option.some(40), automations: 25, notices: 5 }
    const window = tabLine(crowded, 30, HOME_TAB)
    expect(window.labels).toBe("window")
    expect(shownText(window.pieces)).toBe(`◆ 120 sub${SHORT_SEP}40 job${SHORT_SEP}25 auto${RIGHT_MARK}`)
    expect(hasMark(window.pieces, "left")).toBe(false)
  })

  test("the window follows the selected tab, so every tab is shown whole by ←/→", () => {
    const counts: TabCounts = { subagents: 120, jobs: Option.some(40), automations: 25, notices: 5 }
    const at = (selected: string, width: number) => tabLine(counts, width, selected)
    // At 30 the window holds all three tabs and cuts only the notices.
    expect(countOf(at(AUTOMATIONS_TAB, 30).pieces, AUTOMATIONS_TAB)).toBe("25 auto")
    expect(hasMark(at(AUTOMATIONS_TAB, 30).pieces, "left")).toBe(false)
    expect(hasMark(at(AUTOMATIONS_TAB, 30).pieces, "right")).toBe(true)
    // At 20 it holds the jobs and the automations, the arrow on the left saying the subagents are cut away.
    expect(countOf(at(AUTOMATIONS_TAB, 20).pieces, AUTOMATIONS_TAB)).toBe("25 auto")
    expect(hasMark(at(AUTOMATIONS_TAB, 20).pieces, "left")).toBe(true)
    expect(drawnTabs(at(AUTOMATIONS_TAB, 20).pieces)).toEqual([JOBS_TAB, AUTOMATIONS_TAB])
    // The subagents' window starts at the line's first tab and cuts the rest to the right.
    expect(drawnTabs(at(HOME_TAB, 20).pieces)).toEqual([HOME_TAB, JOBS_TAB])
    expect(hasMark(at(HOME_TAB, 20).pieces, "left")).toBe(false)
    expect(hasMark(at(HOME_TAB, 20).pieces, "right")).toBe(true)
  })
})
