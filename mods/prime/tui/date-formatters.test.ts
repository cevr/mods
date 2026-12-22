// Every function that writes a clock time keeps its formatters: building an Intl.DateTimeFormat costs about 180 times
// what formatting with it does, and a digest view formats every message. The words are the ones a formatter built
// per call gives (`fresh`, the oracle: each function as it was written before), and the formatters built do not grow
// with how often a function is called. Formatters are counted, never timed.
import * as DeciderFormat from "@dotfiles/decider/date-format"
import { describe, expect, test } from "bun:test"
import { Boolean as Bool, Option } from "effect"
import fc from "fast-check"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import * as DigestFormat from "../../digest/date-format.ts"
import { DigestEvent, VERSION } from "../../digest/event.ts"
import { EMPTY, fold } from "../../digest/fold.ts"
import { NO_MARKS } from "../../digest/marks.ts"
import { pageOf } from "../../digest/messages.ts"
import { viewOf } from "../../digest/view.ts"
import * as Digest from "../../digest/zone.ts"
import * as Orchestrate from "../../orchestrate/sabbath.ts"
import { jobRowLine } from "../panel.ts"
import * as Prime from "../turn-time.ts"
import * as Sabbath from "../../sabbath/window.ts"
import * as SubagentsFormat from "../../subagents/date-format.ts"
import type { Family, Session } from "../../subagents/family.ts"
import { heldOf, latchUpdate, subagents } from "../../subagents/subagent-row.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The most formatters any one law here may build, however many times it formats. */
const MOST = 64
const TIMES = 5_000

const Native = Intl.DateTimeFormat
type Options = Intl.DateTimeFormatOptions

/** Counts the formatters built until it is disposed, which puts the runtime's own constructor back. */
const counting = () => {
  const counter = {
    count: 0,
    [Symbol.dispose]: () => {
      Intl.DateTimeFormat = Native
    },
  }
  const build = (target: typeof Native, args: ReadonlyArray<unknown>) => {
    counter.count += 1
    return Reflect.construct(target, args)
  }
  Intl.DateTimeFormat = new Proxy(Native, { construct: build, apply: (target, _self, args) => build(target, args) })
  return counter
}

/** How many formatters `run` builds. */
const built = (run: () => void): number => {
  using counter = counting()
  run()
  return counter.count
}

// The oracle: a formatter built for each call.
/** The oracle's word for no zone: the host's own. */
const HOST = ""
const fresh = (locale: string, zone: string, options: Options) =>
  Option.match(Option.liftPredicate(zone, (each) => each !== HOST), {
    onNone: () => new Native(locale, options),
    onSome: (timeZone) => new Native(locale, { ...options, timeZone }),
  })
const us = (t: number, zone: string, options: Options) => fresh("en-US", zone, options).format(t)
const partIn = (t: number, zone: string, type: Intl.DateTimeFormatPartTypes, options: Options) => Option.getOrElse(Option.map(Option.fromUndefinedOr(fresh("en-US", zone, options).formatToParts(t).find((part) => part.type === type)), (part) => part.value), () => zone)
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

const rowClock = (t: number, zone: string) => fresh("en-GB", zone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t)
const rowDay = (t: number, zone: string) => us(t, zone, { weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" })
const opening = (opensAt: number, at: number, zone: string) =>
  [us(opensAt, zone, { weekday: "short" }), rowClock(opensAt, zone)].slice(Number(rowDay(opensAt, zone) === rowDay(at, zone))).join(" ")

const zoneLabel = (zone: string, t: number) => {
  const generic = partIn(t, zone, "timeZoneName", { timeZoneName: "shortGeneric" })
  if (/^[A-Z]{1,4}$/.test(generic)) return generic
  return partIn(t, zone, "timeZoneName", { timeZoneName: "short" })
}
const calendarDay = (t: number, zone: string) => fresh("en-CA", zone, { year: "numeric", month: "2-digit", day: "2-digit" }).format(t)
const offsetIn = (t: number, zone: string) => partIn(t, zone, "timeZoneName", { timeZoneName: "longOffset" })
const turnWords = (ended: number, now: number, owner: string, host: string) => {
  const date = Bool.match(calendarDay(ended, owner) === calendarDay(now, owner), { onTrue: () => "", onFalse: () => `${us(ended, owner, { month: "short", day: "numeric" })} ` })
  const shown = `${date}${us(ended, owner, { hour: "numeric", minute: "2-digit", hour12: true }).replaceAll("\u202f", " ")} ${zoneLabel(owner, ended)}`
  if (offsetIn(ended, owner) === offsetIn(ended, host)) return shown
  return `${shown} · ${fresh("en-GB", host, { hour: "2-digit", minute: "2-digit", hour12: false }).format(ended)} ${zoneLabel(host, ended)}`
}

const place = (timeZone: string) => ({ name: "the place", lat: 40.7, lon: -74, timeZone })
const latchOf = (opensAt: number, at: number) => ({ hold: "pace", reason: "the window is used", opensAt, at })
const started = (t: number, zone?: string) =>
  jobRowLine({ kind: "shell", id: "sh", running: true, startedAt: t, shell: { id: "sh", command: "true", status: "running", metadata: { sessionID: "s" }, time: { started: t } } }, t, "", "◐", zone).stale

/** One formatting of `t`, read at `now`, in `zone` (the host's own where a function takes none), beside the oracle's. */
interface Given {
  readonly t: number
  readonly now: number
  readonly zone: string
  readonly other: string
}
const moved = {
  "digest clock": [({ t, zone }) => Digest.clock(t, zone), ({ t, zone }) => digestClock(t, zone)],
  "digest hourLabel": [({ t, zone }) => Digest.hourLabel(t, zone), ({ t, zone }) => Bool.match(minuteOf(t, zone) === 0, { onTrue: () => us(t, zone, { hour: "numeric" }), onFalse: () => digestClock(t, zone) })],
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
  "a latched row": [({ t, now, zone }) => latchUpdate(latchOf(t, now), zone), ({ t, now, zone }) => `pace · opens ${opening(t, now, zone)}`],
  "a latched row, host zone": [({ t, now }) => latchUpdate(latchOf(t, now)), ({ t, now }) => `pace · opens ${opening(t, now, HOST)}`],
  "a held row's words": [({ t, now, zone }) => heldOf({ ...latchOf(t, now), hold: "sabbath" }, zone), ({ t, now, zone }) => `Sabbath until ${opening(t, now, zone)}`],
  "a job's start": [({ t, zone }) => started(t, zone), ({ t, zone }) => `started ${rowClock(t, zone)}`],
  "a job's start, host zone": [({ t }) => started(t), ({ t }) => `started ${rowClock(t, HOST)}`],
  "a turn's end": [({ t, now, zone, other }) => Prime.turnTime(t, now, zone, other), ({ t, now, zone, other }) => turnWords(t, now, zone, other)],
  "prime hostZone": [Prime.hostZone, hostZone],
} satisfies Readonly<Record<string, readonly [(given: Given) => string, (given: Given) => string]>>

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

describe.each([["decider", DeciderFormat], ["digest", DigestFormat], ["subagents", SubagentsFormat]] as const)("the %s copy of date-format.ts", (_name, copy) => {
  const { dateFormat, ZONES_KEPT } = copy
  const options: Options = { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }
  /** Fixed offsets, each its own zone: `+00:00`, `+00:01` and on. */
  const offsets = Array.from({ length: ZONES_KEPT + 1 }, (_, minutes) => `+00:${String(minutes).padStart(2, "0")}`)

  test("writes what a formatter built for the call writes, in a zone and in the host's own", () => {
    const format = dateFormat("en-US", options)
    fc.assert(fc.property(given, ({ t, zone }) => {
      expect(format(zone).format(t)).toBe(us(t, zone, options))
      expect(format().format(t)).toBe(us(t, HOST, options))
      expect(copy.hostZone()).toBe(hostZone())
    }))
  })

  test("builds one formatter per zone, however often it is asked", () => {
    const format = dateFormat("en-US", options)
    expect(built(() => Array.from({ length: TIMES }, (_, i) => format(ZONES[i % ZONES.length]).format(i)))).toBe(ZONES.length)
  })

  test("keeps at most ZONES_KEPT zones, and reads the same past them", () => {
    const format = dateFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    const ask = (zones: ReadonlyArray<string>) => () => expect(zones.map((zone) => format(zone).format(0))).toEqual(zones.map((zone) => zone.slice(1)))
    const full = offsets.slice(0, ZONES_KEPT)
    expect([built(ask(full)), built(ask(full))]).toEqual([ZONES_KEPT, 0])
    // One more zone starts the format again from none, so the first zone is built anew.
    expect([built(ask(offsets.slice(ZONES_KEPT))), built(ask(offsets.slice(0, 1)))]).toEqual([1, 1])
  })

  test("a zone the runtime does not know throws at every call", () => {
    const format = dateFormat("en-US", options)
    expect(() => format("Not/AZone")).toThrow(RangeError)
    expect(() => format("Not/AZone")).toThrow(RangeError)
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
