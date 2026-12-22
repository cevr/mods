// Every function that writes a clock time keeps its formatters: building an Intl.DateTimeFormat costs about 180 times
// what formatting with it does, and a digest view formats every message. The words are the ones a formatter built
// per call gives (`fresh`, the oracle: each function as it was written before), and the formatters built do not grow
// with how often a function is called. Formatters are counted, never timed.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import fc from "fast-check"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { DigestEvent, VERSION } from "../digest/event.ts"
import { EMPTY, fold } from "../digest/fold.ts"
import { NO_MARKS } from "../digest/marks.ts"
import { pageOf } from "../digest/messages.ts"
import { viewOf } from "../digest/view.ts"
import * as Digest from "../digest/zone.ts"
import * as Orchestrate from "../orchestrate/sabbath.ts"
import { jobRowLine } from "./panel.ts"
import * as Prime from "./turn-time.ts"
import * as Sabbath from "../sabbath/window.ts"
import type { Family, Session } from "../subagents/family.ts"
import { latchUpdate, subagents } from "../subagents/subagent-row.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The most formatters any one law here may build, however many times it formats. */
const MOST = 64
const TIMES = 5_000

const Native = Intl.DateTimeFormat
type Options = Intl.DateTimeFormatOptions

/** How many formatters `run` builds. */
const built = (run: () => void): number => {
  let count = 0
  Intl.DateTimeFormat = new Proxy(Native, {
    construct: (target, args) => {
      count += 1
      return Reflect.construct(target, args)
    },
    apply: (target, self, args) => {
      count += 1
      return Reflect.apply(target, self, args)
    },
  })
  try {
    run()
  } finally {
    Intl.DateTimeFormat = Native
  }
  return count
}

// The oracle: a formatter built for each call.
const fresh = (locale: string, zone: string | undefined, options: Options) => new Native(locale, { ...options, ...(zone === undefined ? {} : { timeZone: zone }) })
const us = (t: number, zone: string | undefined, options: Options) => fresh("en-US", zone, options).format(t)
const partIn = (t: number, zone: string, type: Intl.DateTimeFormatPartTypes, options: Options) => fresh("en-US", zone, options).formatToParts(t).find((part) => part.type === type)?.value ?? zone
const hostZone = () => new Native().resolvedOptions().timeZone

const digestClock = (t: number, zone: string) => us(t, zone, { hour: "numeric", minute: "2-digit" })
const minuteOf = (t: number, zone: string) => Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO(zone).minute
const digestWhen = (t: number, now: number, zone: string) => {
  if (Digest.startOfDay(t, zone) === Digest.startOfDay(now, zone)) return digestClock(t, zone)
  if (now - t < 6 * DAY) return `${us(t, zone, { weekday: "short" })} ${digestClock(t, zone)}`
  return `${us(t, zone, { month: "short", day: "numeric" })}, ${digestClock(t, zone)}`
}

const notification = (t: number, zone: string) =>
  us(Math.ceil(t / 1000) * 1000, zone, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true, timeZoneName: "short" })
    .replace(" at ", ", ")
    .replaceAll("\u202f", " ")

const sabbathParts = (t: number, zone: string, options: Options) =>
  Object.fromEntries(fresh("en-US", zone, { ...options, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(t).map((part) => [part.type, part.value]))
const sabbathClock = (t: number, zone: string) => {
  const parts = sabbathParts(t, zone, {})
  return `${parts.hour}:${parts.minute}`
}
const sabbathDayClock = (t: number, zone: string) => {
  const parts = sabbathParts(t, zone, { weekday: "short" })
  return `${parts.weekday} ${parts.hour}:${parts.minute}`
}

const rowClock = (t: number, zone: string | undefined) => fresh("en-GB", zone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t)
const rowDay = (t: number, zone: string | undefined) => us(t, zone, { weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" })
const latchWords = (opensAt: number, at: number, zone: string | undefined) =>
  `pace · opens ${rowDay(opensAt, zone) === rowDay(at, zone) ? "" : `${us(opensAt, zone, { weekday: "short" })} `}${rowClock(opensAt, zone)}`

const zoneLabel = (zone: string, t: number) => {
  const generic = partIn(t, zone, "timeZoneName", { timeZoneName: "shortGeneric" })
  return /^[A-Z]{1,4}$/.test(generic) ? generic : partIn(t, zone, "timeZoneName", { timeZoneName: "short" })
}
const calendarDay = (t: number, zone: string) => fresh("en-CA", zone, { year: "numeric", month: "2-digit", day: "2-digit" }).format(t)
const offsetIn = (t: number, zone: string) => partIn(t, zone, "timeZoneName", { timeZoneName: "longOffset" })
const turnWords = (ended: number, now: number, owner: string, host: string) => {
  const date = calendarDay(ended, owner) === calendarDay(now, owner) ? "" : `${us(ended, owner, { month: "short", day: "numeric" })} `
  const shown = `${date}${us(ended, owner, { hour: "numeric", minute: "2-digit", hour12: true }).replaceAll("\u202f", " ")} ${zoneLabel(owner, ended)}`
  if (offsetIn(ended, owner) === offsetIn(ended, host)) return shown
  return `${shown} · ${fresh("en-GB", host, { hour: "2-digit", minute: "2-digit", hour12: false }).format(ended)} ${zoneLabel(host, ended)}`
}

const place = (timeZone: string) => ({ name: "the place", lat: 40.7, lon: -74, timeZone })
const latchOf = (opensAt: number, at: number) => ({ hold: "pace", reason: "the window is used", opensAt, at })
const started = (t: number, zone: string | undefined) =>
  jobRowLine({ kind: "shell", id: "sh", running: true, startedAt: t, shell: { id: "sh", command: "true", status: "running", metadata: { sessionID: "s" }, time: { started: t } } }, t, "", "◐", zone).stale

/** One formatting of `t`, read at `now`, in `zone` (the host's own where a function takes none), beside the oracle's. */
interface Given {
  readonly t: number
  readonly now: number
  readonly zone: string
  readonly other: string
}
const moved: Readonly<Record<string, readonly [(given: Given) => unknown, (given: Given) => unknown]>> = {
  "digest clock": [({ t, zone }) => Digest.clock(t, zone), ({ t, zone }) => digestClock(t, zone)],
  "digest hourLabel": [({ t, zone }) => Digest.hourLabel(t, zone), ({ t, zone }) => (minuteOf(t, zone) === 0 ? us(t, zone, { hour: "numeric" }) : digestClock(t, zone))],
  "digest weekday": [({ t, zone }) => Digest.weekday(t, zone), ({ t, zone }) => us(t, zone, { weekday: "short" })],
  "digest weekdayLong": [({ t, zone }) => Digest.weekdayLong(t, zone), ({ t, zone }) => us(t, zone, { weekday: "long" })],
  "digest when": [({ t, now, zone }) => Digest.when(t, now, zone), ({ t, now, zone }) => digestWhen(t, now, zone)],
  "digest hostZone": [Digest.hostZone, hostZone],
  "a notification's time": [({ t, zone }) => formatNotificationTime(t, zone), ({ t, zone }) => notification(t, zone)],
  "orchestrate local": [
    ({ t, zone }) => Orchestrate.local(t, place(zone)),
    ({ t, zone }) => us(t, zone, { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }),
  ],
  "orchestrate explain": [
    ({ t, zone }) => Orchestrate.explain(t, place(zone)),
    ({ t, zone }) => `It is the Sabbath; agent work resumes at ${notification(t, zone)} (15 min after sunset, the place).`,
  ],
  "sabbath clock": [({ t, zone }) => Sabbath.clock(t, place(zone)), ({ t, zone }) => sabbathClock(t, zone)],
  "sabbath dayClock": [({ t, zone }) => Sabbath.dayClock(t, place(zone)), ({ t, zone }) => sabbathDayClock(t, zone)],
  "a latched row": [({ t, now, zone }) => latchUpdate(latchOf(t, now), zone), ({ t, now, zone }) => latchWords(t, now, zone)],
  "a latched row, host zone": [({ t, now }) => latchUpdate(latchOf(t, now)), ({ t, now }) => latchWords(t, now, undefined)],
  "a job's start": [({ t, zone }) => started(t, zone), ({ t, zone }) => `started ${rowClock(t, zone)}`],
  "a job's start, host zone": [({ t }) => started(t, undefined), ({ t }) => `started ${rowClock(t, undefined)}`],
  "a turn's end": [({ t, now, zone, other }) => Prime.turnTime(t, now, zone, other), ({ t, now, zone, other }) => turnWords(t, now, zone, other)],
  "prime hostZone": [Prime.hostZone, hostZone],
}

const ZONES = ["America/New_York", "Europe/London", "Australia/Lord_Howe", "Asia/Kolkata", "Pacific/Apia", "UTC"] as const
/** Days a clock changes: New York's two in 2026, London's spring one, Lord Howe's half-hour one. */
const CHANGES = ["2026-03-08", "2026-11-01", "2026-03-29", "2026-04-05"].map((day) => Date.parse(`${day}T00:00:00Z`))
const time = fc.oneof(
  fc.integer({ min: Date.UTC(2000, 0), max: Date.UTC(2035, 0) }),
  fc.record({ day: fc.constantFrom(...CHANGES), after: fc.integer({ min: -DAY / 2, max: 1.5 * DAY }) }).map(({ day, after }) => day + after),
  // On the hour, which a label shortens.
  fc.integer({ min: 0, max: 40 }).map((hours) => CHANGES[0]! + hours * HOUR),
)
const given = fc
  .record({ t: time, ahead: fc.integer({ min: 0, max: 9 * DAY }), zone: fc.constantFrom(...ZONES), other: fc.constantFrom(...ZONES) })
  .map(({ t, ahead, zone, other }): Given => ({ t, now: t + ahead, zone, other }))

describe.each(Object.entries(moved))("%s", (_name, [write, oracle]) => {
  test("reads as a formatter built for the call writes it", () => {
    fc.assert(fc.property(given, (each) => expect(write(each)).toEqual(oracle(each))), { numRuns: 200 })
  })

  test(`builds a constant number of formatters over ${TIMES} calls`, () => {
    const start = CHANGES[0]!
    const count = built(() => {
      for (let i = 0; i < TIMES; i++) write({ t: start + i * 7 * 60_000, now: start + i * 11 * 60_000, zone: ZONES[i % ZONES.length]!, other: "UTC" })
    })
    expect(count).toBeLessThanOrEqual(MOST)
  })
})

describe("whole reads", () => {
  const NOW = Date.UTC(2026, 10, 5, 15)
  const none = Option.none()

  test("a digest view of a log of 8,000 events builds a constant number of formatters", () => {
    const runs = Array.from({ length: 20 }, (_, i) =>
      DigestEvent.cases.Run.make({ v: VERSION, t: NOW - 60 * DAY, root: `run-${i}`, host: "host", repo: `repo-${i}`, dir: none, name: none }))
    const items = Array.from({ length: 8_000 - runs.length }, (_, i) =>
      DigestEvent.cases.Item.make({
        v: VERSION, t: NOW - i * 5 * 60_000, root: `run-${i % 20}`, id: `item-${i}`, text: `Item ${i} stands.`, state: "done", owner: "mine",
        who: none, level: none, unit: none, answer: none, choices: none,
      }))
    const count = built(() => {
      const view = viewOf(pageOf(fold(EMPTY, [...runs, ...items]), { names: new Map() }), NO_MARKS, NOW, "America/New_York")
      expect(view.projects.flatMap((project) => [...project.inbox, ...project.later]).length).toBe(items.length)
    })
    expect(count).toBeLessThanOrEqual(MOST)
  })

  test("the rows of 300 latched children build a constant number of formatters", () => {
    const session = (id: string, more: Partial<Session>): Session => ({
      id, title: id, time: { created: NOW }, running: false, permissions: [], questions: [], messages: [], shells: [], shellsRead: true, ...more,
    })
    const children = Array.from({ length: 300 }, (_, i) => session(`child-${i}`, { parentID: "root", latch: latchOf(NOW + i * HOUR, NOW) }))
    const family: Family = { root: "root", sessions: [session("root", {}), ...children] }
    const count = built(() => {
      expect(subagents(family, "root").filter((row) => row.state === "latched").length).toBe(children.length)
    })
    expect(count).toBeLessThanOrEqual(MOST)
  })
})
