// The Sabbath rest at the configured place: 15 minutes before Friday's sunset to 15 minutes after Saturday's.
import { afterEach, describe, expect, test } from "bun:test"
import { configurePlace, KNOWLTON, resetPlace, rest } from "@dotfiles/decider/sabbath"
import { explain, resumesAt, why } from "./sabbath.ts"

/** Friday 30 October 2026, 19:00 in Knowlton (EDT): inside the Sabbath rest. */
const FRIDAY_EVENING = "2026-10-30T23:00:00Z"
/** Wednesday 4 November 2026, 10:00 in Knowlton. */
const WEDNESDAY = "2026-11-04T15:00:00Z"
const SABBATH = /^It is the Sabbath; agent work resumes at Oct 31, 2026, 5:\d{2}:\d{2} PM EDT \(15 min after sunset, Knowlton, QC\)\.$/

afterEach(() => resetPlace())

describe("the Sabbath", () => {
  test("the resumption notice names the date, AM/PM and the configured place's time zone, from the margin constant", () => {
    expect(explain(Date.parse("2026-11-25T19:00:00Z"), { ...KNOWLTON, name: "Denver", timeZone: "America/Denver" })).toBe(
      "It is the Sabbath; agent work resumes at Nov 25, 2026, 12:00:00 PM MST (15 min after sunset, Denver).",
    )
  })

  test("Friday evening is in it, and the message says when work resumes; Wednesday is not", () => {
    expect(why(Date.parse(FRIDAY_EVENING), KNOWLTON)).toMatch(SABBATH)
    expect(why(Date.parse(WEDNESDAY), KNOWLTON)).toBeUndefined()
    // Friday afternoon, before the rest starts 15 minutes before sunset, is not yet; its last 15 minutes after Saturday's sunset still are.
    const span = rest(Date.parse(FRIDAY_EVENING), KNOWLTON)
    expect(why(Date.parse("2026-10-30T20:00:00Z"), KNOWLTON)).toBeUndefined()
    expect(why(span.end - 1, KNOWLTON)).toMatch(SABBATH)
    expect(why(span.end, KNOWLTON)).toBeUndefined()
  })

  test("work resumes 15 minutes after Saturday's sunset and stops 15 minutes before Friday's", () => {
    const span = rest(Date.parse(FRIDAY_EVENING), KNOWLTON)
    const end = resumesAt(Date.parse(FRIDAY_EVENING), KNOWLTON)!
    expect(end).toBe(span.end)
    expect(resumesAt(span.start - 1, KNOWLTON)).toBeUndefined()
    expect(resumesAt(span.start, KNOWLTON)).toBe(end)
    expect(resumesAt(end - 1, KNOWLTON)).toBe(end)
    expect(resumesAt(end, KNOWLTON)).toBeUndefined()
  })

  test("with no place passed, the configured place is read through the one accessor", () => {
    const place = { name: "Lisbon", lat: 38.7, lon: -9.1, timeZone: "Europe/Lisbon" }
    configurePlace(place)
    const t = Date.parse(FRIDAY_EVENING)
    expect(resumesAt(t)).toBe(rest(t, place).end)
    expect(why(t)).toBe(explain(rest(t, place).end, place))
  })
})
