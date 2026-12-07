import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { automationEntries, span, wakeDetail, wakeRow, type WakeEntry, type Wakes } from "./wakes.ts"

const NOW = new Date(2026, 10, 5, 13, 0).getTime()
/** An entry with a placeholder id, note and mode. */
const entry = (over: Pick<WakeEntry, "kind" | "dueAt"> & Partial<WakeEntry>): WakeEntry => ({ id: "w000000", note: "a note", mode: "wake", ...over })
const wakes = (entries: ReadonlyArray<Pick<WakeEntry, "kind" | "dueAt"> & Partial<WakeEntry>>, notices = 0): Wakes => ({
  now: NOW,
  entries: entries.map(entry),
  notices,
})

const alarm = entry({ id: "walpha1", kind: "alarm", dueAt: NOW + 600_000, note: "ALPHA: check the deploy\nthen report" })
const monitor = entry({
  id: "wgamma1",
  kind: "monitor",
  dueAt: NOW + 1_800_000,
  note: "GAMMA: the service is up",
  command: "echo still-waiting",
  intervalSeconds: 1,
  until: "^READY$",
  last: { at: NOW - 1000, exitCode: 0, output: "booting\nstill-waiting\n" },
})

describe("the composer panel's Automations tab", () => {
  test("lists alarms and monitors in one list, soonest next time first", () => {
    const later = entry({ id: "wlater1", kind: "alarm", dueAt: NOW + 7_200_000 })
    const reading = wakes([later, monitor, alarm])
    expect(automationEntries(Option.some(reading)).map((each) => each.id)).toEqual(["walpha1", "wgamma1", "wlater1"])
  })

  test("nothing pending lists nothing, before the first reading too", () => {
    expect(automationEntries(Option.none())).toEqual([])
    expect(automationEntries(Option.some(wakes([])))).toEqual([])
  })

  test("an alarm's row: when it is due, its note's first line, its mode, its repeat", () => {
    expect(wakeRow(alarm, NOW)).toBe("13:10 in 10m · ALPHA: check the deploy · wake · once")
    expect(wakeRow({ ...alarm, mode: "notify", everySeconds: 3600 }, NOW)).toBe("13:10 in 10m · ALPHA: check the deploy · notify · every 1h")
  })

  test("an alarm on another day names the day; one past its time is due now", () => {
    expect(wakeRow({ ...alarm, dueAt: NOW + 25 * 3_600_000 }, NOW)).toStartWith("Nov 6 14:00 in 1d 1h · ")
    expect(wakeRow({ ...alarm, dueAt: NOW - 5000 }, NOW)).toStartWith("12:59 due now · ")
  })

  test("a monitor's row: its command, its period, what it stops on, its newest output line", () => {
    expect(wakeRow(monitor, NOW)).toBe("echo still-waiting · every 1s · until /^READY$/ · still-waiting")
    expect(wakeRow({ ...monitor, until: undefined, last: undefined }, NOW)).toBe("echo still-waiting · every 1s · until exit 0 · not checked yet")
    expect(wakeRow({ ...monitor, last: { at: NOW, exitCode: 1, output: "" } }, NOW)).toEndWith(" · exit 1, no output")
  })

  test("long free text is clipped to keep the row on one line", () => {
    expect(wakeRow({ ...alarm, note: "x".repeat(80) }, NOW)).toBe(`13:10 in 10m · ${"x".repeat(47)}… · wake · once`)
  })

  test("Enter's detail holds the whole entry: the full note, the full output", () => {
    expect(wakeDetail(alarm, NOW)).toEqual({
      title: "Wake walpha1",
      message: "Due: 13:10 in 10m\nRepeat: once\nMode: wake: its fire starts a turn\n\nALPHA: check the deploy\nthen report",
    })
    expect(wakeDetail(monitor, NOW)).toEqual({
      title: "Monitor wgamma1",
      message: [
        "Command: echo still-waiting",
        "Checks: every 1s, until /^READY$/",
        "Gives up: 13:30 in 30m",
        "Mode: wake: its fire starts a turn",
        "",
        "Last check: 12:59, exit 0",
        "booting\nstill-waiting\n",
        "",
        "GAMMA: the service is up",
      ].join("\n"),
    })
  })

  test("a span reads in its two largest units", () => {
    expect([span(45), span(600), span(605), span(3600), span(7500), span(90_000), span(86_400)]).toEqual(["45s", "10m", "10m 05s", "1h", "2h 05m", "1d 1h", "1d"])
  })
})
