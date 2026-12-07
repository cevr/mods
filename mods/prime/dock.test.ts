// The dock's keyboard state: where Down, Up, ←/→ and Escape take the caret,
// and, over random key sequences with tabs and rows coming and going, that the
// keys are always in exactly one place that exists.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { caretRow, enter, follow, opened, position, RESTING, rowsShown, settle, step, type DockKey, type DockState, type DockView } from "./dock.ts"

const view = (rows: Record<string, number>): DockView => ({ tabs: Object.keys(rows), rows: (tab) => rows[tab] ?? 0 })
const SIX = view({ subagents: 3, shells: 0, queue: 10, jobs: 1, wakes: 2, monitors: 0 })
const press = (state: DockState, keys: ReadonlyArray<DockKey>, shown = SIX) => keys.reduce((at, key) => step(at, key, shown), state)

describe("the dock's caret", () => {
  test("Down from the composer puts it on the tab line, on the active tab; Up or Escape there goes back", () => {
    const tabs = enter(RESTING, SIX)
    expect(tabs).toEqual({ focus: { at: "tabs" }, tab: "subagents" })
    expect(step(tabs, "up", SIX).focus).toEqual({ at: "composer" })
    expect(step(tabs, "escape", SIX).focus).toEqual({ at: "composer" })
    expect(enter(RESTING, view({}))).toEqual(RESTING)
  })

  test("Down again after Escape starts on the subagents, the rows the dock showed meanwhile, whatever tab was left", () => {
    const left = press(enter(RESTING, SIX), ["left", "escape"])
    expect(left.tab).toBe("monitors")
    expect(enter(left, SIX)).toEqual({ focus: { at: "tabs" }, tab: "subagents" })
  })

  test("←/→ walk the tabs, round from either end; the rows below are the tab's", () => {
    expect(press(enter(RESTING, SIX), ["right", "right"]).tab).toBe("queue")
    expect(press(enter(RESTING, SIX), ["left"]).tab).toBe("monitors")
  })

  test("Down goes down the rows and stops at the last; Up goes back up to the tab line", () => {
    const on = press(enter(RESTING, SIX), ["down", "down", "down", "down", "down"])
    expect(on.focus).toEqual({ at: "row", row: 2 })
    expect(press(on, ["up", "up", "up"]).focus).toEqual({ at: "tabs" })
    // A tab with no rows keeps the caret on the tab line.
    expect(press(enter(RESTING, SIX, "shells"), ["down"]).focus).toEqual({ at: "tabs" })
  })

  test("on a row, ←/→ switch tabs and the caret keeps its place, or the next tab's last row, or its tab line", () => {
    const row = press(enter(RESTING, SIX, "queue"), ["down", "down", "down", "down", "down"])
    expect(row.focus).toEqual({ at: "row", row: 4 })
    expect(step(row, "right", SIX)).toEqual({ focus: { at: "row", row: 0 }, tab: "jobs" })
    expect(step(row, "left", SIX)).toEqual({ focus: { at: "tabs" }, tab: "shells" })
  })

  test("a tab or a row that leaves takes the caret to the nearest one still there", () => {
    const row: DockState = { focus: { at: "row", row: 5 }, tab: "queue" }
    expect(settle(row, view({ subagents: 3, queue: 2 }))).toEqual({ focus: { at: "row", row: 1 }, tab: "queue" })
    expect(settle(row, view({ subagents: 3 }))).toEqual({ focus: { at: "row", row: 2 }, tab: "subagents" })
    expect(settle(row, view({}))).toEqual({ focus: { at: "composer" }, tab: "subagents" })
  })

  test("collapsed, the caret on a tab shows that tab's rows, as on one of its rows; Up or Escape from the tab line hides them", () => {
    const walk = (from: DockState, keys: ReadonlyArray<DockKey>) => keys.reduce((at, key) => step(at, key, SIX), from)
    const shown = (state: DockState) => rowsShown(true, opened(state))
    // At rest the dock is its tab line alone.
    expect(shown(RESTING)).toBe(false)
    // Down onto the tab line, or a click on a count (`enter` on its tab): that tab's rows show, without Down into them.
    expect(walk(enter(RESTING, SIX), [])).toEqual({ focus: { at: "tabs" }, tab: "subagents" })
    expect(shown(enter(RESTING, SIX))).toBe(true)
    expect(shown(enter(RESTING, SIX, "queue"))).toBe(true)
    // ←/→ along the tab line: each tab's rows as the caret reaches it.
    expect(shown(walk(enter(RESTING, SIX), ["right"]))).toBe(true)
    expect(shown(walk(enter(RESTING, SIX), ["right", "left"]))).toBe(true)
    // The tab's rows are the ones Down shows: the caret's tab is the same either way.
    expect(walk(enter(RESTING, SIX), ["right", "down"]).tab).toBe(walk(enter(RESTING, SIX), ["right"]).tab)
    // Up from the first row goes back to the tab line, still showing; Up or Escape from the tab line hides them.
    expect(shown(walk(enter(RESTING, SIX), ["down", "up"]))).toBe(true)
    expect(shown(walk(enter(RESTING, SIX), ["down", "up", "up"]))).toBe(false)
    expect(shown(walk(enter(RESTING, SIX), ["escape"]))).toBe(false)
    // A terminal with room draws them whatever the caret did.
    expect(rowsShown(false, false)).toBe(true)
  })

  test("the window follows the caret and says where it is", () => {
    expect(follow(0, 5, 10, 6)).toBe(0)
    expect(follow(0, 6, 10, 6)).toBe(1)
    expect(follow(4, 2, 10, 6)).toBe(2)
    expect(follow(9, 9, 10, 6)).toBe(4)
    expect(position(6, 10)).toBe("7 of 10")
  })
})

/** A small seeded generator (mulberry32), so a failing sequence names its seed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const KEYS: Arr.NonEmptyReadonlyArray<DockKey | "enter" | "change"> = ["down", "up", "left", "right", "escape", "enter", "change"]
const ALL_TABS = ["subagents", "shells", "queue", "jobs", "wakes", "monitors"]

/** One place for the keys that exists: the composer, a shown tab's line, or a row of it that is drawn; a collapsed dock in the composer is its tab line again. */
function expectInPlace(drawn: DockState, shown: DockView, rowsDrawn: boolean, collapsed: boolean, at: string) {
  const where = drawn.focus
  const context = `${at}: ${where.at} ${String(caretRow(drawn))} on ${drawn.tab} of [${shown.tabs.join(", ")}]`
  expect(["composer", "tabs", "row"], context).toContain(where.at)
  if (where.at !== "composer") expect(shown.tabs, context).toContain(drawn.tab)
  if (where.at === "composer") expect(rowsDrawn, context).toBe(!collapsed)
  // The caret on a tab shows its rows, collapsed or not.
  if (where.at === "tabs") expect(rowsDrawn, context).toBe(true)
  if (where.at !== "row") return
  expect(where.row, context).toBeGreaterThanOrEqual(0)
  expect(where.row, context).toBeLessThan(shown.rows(drawn.tab))
  expect(rowsDrawn, context).toBe(true)
}

describe("the dock's caret over random key sequences", () => {
  test("is always in exactly one of the composer, the tab line of a tab that shows, or a row that exists and is drawn, wide or collapsed", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed)
      const pick = <T,>(items: Arr.NonEmptyReadonlyArray<T>): T => Option.getOrElse(Arr.get(items, Math.floor(next() * items.length)), () => Arr.headNonEmpty(items))
      const entry = (tab: string): ReadonlyArray<readonly [string, number]> =>
        Option.match(Option.liftPredicate(tab, () => next() < 0.7), { onNone: () => [], onSome: (shown) => [[shown, Math.floor(next() * 12)]] })
      const fresh = () => view(Object.fromEntries(ALL_TABS.flatMap(entry)))
      let shown = fresh()
      let state = RESTING
      // Half the seeds on a phone, where the dock collapses to its tab line.
      const collapsed = seed % 2 === 0
      for (let move = 0; move < 60; move++) {
        const key = pick(KEYS)
        if (key === "change") shown = fresh()
        else if (key === "enter") state = enter(state, shown)
        else state = step(state, key, shown)
        // What the dock draws is the state put right against what it shows now; a key never needs putting right.
        const drawn = settle(state, shown)
        if (key !== "change") expect(drawn, `seed ${seed} move ${move} ${key}`).toEqual(state)
        expectInPlace(drawn, shown, rowsShown(collapsed, opened(drawn)), collapsed, `seed ${seed} move ${move}`)
        state = drawn
      }
    }
  })
})
