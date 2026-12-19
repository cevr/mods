// The Sabbath rest: 15 minutes before Friday's sunset to 15 minutes after Saturday's sunset, at the configured place.
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import {
  AFTER_MS,
  BEFORE_MS,
  configurePlace,
  currentPlace,
  KNOWLTON,
  Place,
  resetPlace,
  rest,
  sabbath,
  sunset,
} from "./sabbath.ts"

const DENVER: Place = { name: "Denver", lat: 39.7392, lon: -104.9903, timeZone: "America/Denver" }
const ANCHORAGE: Place = { name: "Anchorage", lat: 61.2181, lon: -149.9003, timeZone: "America/Anchorage" }
const PLACES: ReadonlyArray<Place> = [KNOWLTON, DENVER, ANCHORAGE]

const DAY = 864e5
const WEEK = 7 * DAY

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const dayOf = (t: number, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", weekday: "short" })
      .formatToParts(t)
      .map((part) => [part.type, part.value]),
  )
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), weekday: weekdays.indexOf(parts.weekday!) }
}
const shift = (y: number, m: number, d: number, k: number) => {
  const at = new Date(Date.UTC(y, m - 1, d + k))
  return [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate()] as const
}
/** The rest window of the Sabbath belonging to t's week, computed straight from the two sunsets. */
const expected = (t: number, place: Place) => {
  const { y, m, d, weekday } = dayOf(t, place.timeZone)
  const friday = shift(y, m, d, weekday === 6 ? -1 : 5 - weekday)
  const saturday = shift(...friday, 1)
  const friSunset = sunset(...friday, place)
  const satSunset = sunset(...saturday, place)
  const start = friSunset - BEFORE_MS
  const end = satSunset + AFTER_MS
  return { start, end, on: t >= start && t < end }
}

describe("the one rest window", () => {
  test("the margins are named constants: 15 minutes before Friday's sunset and 15 minutes after Saturday's", () => {
    expect(BEFORE_MS).toBe(15 * 60e3)
    expect(AFTER_MS).toBe(15 * 60e3)
  })

  test("for every sampled time of a year, at three places, rest.on is exactly sunset Fri - 15 min <= t < sunset Sat + 15 min", () => {
    const from = Date.UTC(2026, 0, 1)
    const to = Date.UTC(2027, 0, 1)
    for (const place of PLACES) {
      // Every 30 minutes through the year, plus every exact boundary and its millisecond neighbours.
      for (let t = from; t < to; t += 30 * 60e3) {
        const want = expected(t, place)
        const got = rest(t, place)
        expect([place.name, t, got.on]).toEqual([place.name, t, want.on])
        if (got.on) expect([got.start, got.end]).toEqual([want.start, want.end])
      }
      for (let day = from; day < to; day += DAY) {
        const midday = day + 12 * 3600e3
        const want = expected(midday, place)
        for (const t of [want.start - 1, want.start, want.start + 1, want.end - 1, want.end, want.end + 1]) {
          const got = rest(t, place)
          expect([place.name, t, got.on]).toEqual([place.name, t, t >= want.start && t < want.end])
          if (got.on) expect([got.start, got.end]).toEqual([want.start, want.end])
        }
      }
    }
  })

  test("start and end are continuous across the Friday and Saturday boundaries and across a daylight-saving change", () => {
    // Toronto falls back 2026-11-01 02:00 and springs forward 2026-03-08 02:00; the window of each week is straight from the sun.
    const around = [
      Date.parse("2026-03-06T12:00:00Z"),
      Date.parse("2026-03-13T12:00:00Z"),
      Date.parse("2026-10-30T12:00:00Z"),
      Date.parse("2026-11-06T12:00:00Z"),
    ]
    for (const place of PLACES) {
      for (const fridayWeek of around) {
        const wanted = expected(fridayWeek, place)
        const inside = wanted.start + 60e3
        const span = rest(inside, place)
        expect([place.name, span.on, span.start, span.end]).toEqual([place.name, true, wanted.start, wanted.end])
        // Just before the rest starts, the same window is the next one.
        const before = rest(wanted.start - 1, place)
        expect([place.name, before.on, before.start, before.end]).toEqual([place.name, false, wanted.start, wanted.end])
        // Just after it ends, the next Sabbath's window is the one named.
        const after = rest(wanted.end, place)
        expect([place.name, after.on, after.start, after.end]).toEqual([
          place.name,
          false,
          expected(wanted.end + 2 * DAY, place).start,
          expected(wanted.end + 2 * DAY, place).end,
        ])
        expect(Math.abs(after.start - (wanted.start + WEEK))).toBeLessThanOrEqual(3600e3)
        // Every millisecond at the two edges agrees.
        expect(rest(wanted.start - 1, place).on).toBe(false)
        expect(rest(wanted.start, place).on).toBe(true)
        expect(rest(wanted.end - 1, place).on).toBe(true)
        expect(rest(wanted.end, place).on).toBe(false)
      }
    }
  })

  test("the configured place is what a call with no place reads, and Knowlton is the default", () => {
    resetPlace()
    expect(currentPlace()).toEqual(KNOWLTON)
    const t = Date.parse("2026-10-30T23:00:00Z")
    configurePlace(DENVER)
    try {
      expect(currentPlace()).toEqual(DENVER)
      expect(rest(t)).toEqual(rest(t, DENVER))
      expect(rest(t)).not.toEqual(rest(t, KNOWLTON))
      expect(sabbath(t)).toEqual(sabbath(t, DENVER))
    } finally {
      resetPlace()
    }
  })
})

describe("no consumer holds its own Knowlton place", () => {
  const root = path.resolve(import.meta.dir, "..")
  const dirs = ["decider", "mods", "cmd", "scripts", "scenarios", "sim", "sim-tui"]
  const files = (dir: string): ReadonlyArray<string> => {
    const full = path.join(root, dir)
    let names: ReadonlyArray<string> = []
    try {
      names = readdirSync(full)
    } catch {
      return []
    }
    return names.flatMap((name) => {
      if (name === "node_modules" || name === ".git" || name === ".work") return []
      const file = path.join(full, name)
      const stat = statSync(file)
      if (stat.isDirectory()) return files(path.join(dir, name))
      return /\.(ts|md)$/.test(name) ? [path.join(dir, name)] : []
    })
  }

  test("KNOWLTON appears only in the one definition (and tests), never as a default at a call site", () => {
    const offenders = dirs.flatMap(files)
      .filter((file) => !file.endsWith(".test.ts") && file !== "decider/sabbath.ts")
      .flatMap((file) => {
        const text = readFileSync(path.join(root, file), "utf8")
        return text.split("\n").some((line) => line.includes("KNOWLTON")) ? [file] : []
      })
    expect(offenders).toEqual([])
  })

  test("no source still says work resumes half an hour (30 minutes) after sunset", () => {
    const offenders = dirs.flatMap(files)
      .filter((file) => !file.endsWith(".test.ts") && file !== "decider/sabbath.ts")
      .filter((file) => {
        const text = readFileSync(path.join(root, file), "utf8")
        return /half an hour after (it|sunset|Saturday)|30 min(?:utes)? after (sunset|Saturday)|30 minutes after Saturday|30 min after sunset/.test(text)
      })
    expect(offenders).toEqual([])
  })
})
