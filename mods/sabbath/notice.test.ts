// The hour-before notice: one per active root session per week, across restarts, through the wakes' notify mode.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { configurePlace, Place, resetPlace, rest } from "@dotfiles/decider/sabbath"
import { activeRoots, upcomingNotice } from "./window.ts"
import { tick } from "./model.ts"
import { layer, empty, type MemoryState } from "./test-support.ts"
import { wakeNotifyAsk } from "./opencode/host.ts"
import type { SessionView } from "./service.ts"

const LISBON: Place = { name: "Lisbon", lat: 38.7167, lon: -9.1333, timeZone: "Europe/Lisbon" }
const HOUR = 60 * 60e3
const MINUTE = 60e3

const withPlace = <A, E>(place: Place, body: Effect.Effect<A, E>) =>
  Effect.sync(() => configurePlace(place)).pipe(Effect.andThen(body), Effect.ensuring(Effect.sync(resetPlace)))

const tickAt = (state: MemoryState, now: number) => {
  state.now = now
  return tick(now).pipe(Effect.provide(layer(state)))
}

describe("the notice window and its words", () => {
  test("a notice is due one hour before the rest starts, which is 75 minutes before Friday's sunset", () => {
    const wednesday = Date.parse("2026-10-28T12:00:00Z")
    const upcoming = upcomingNotice(wednesday, LISBON)
    expect(upcoming.noticeAt).toBe(upcoming.restStart - HOUR)
    const span = rest(upcoming.restStart - 1, LISBON)
    expect([span.start, span.end]).toEqual([upcoming.restStart, upcoming.restEnd])
    expect(upcoming.noticeAt).toBe(span.start - HOUR)
    // Friday's sunset is 15 minutes after work stops.
    expect(upcoming.restStart).toBe(span.start)
    expect(upcoming.text).toBe(`The Sabbath begins in an hour (${clockText(upcoming.restStart, LISBON)} at Lisbon): work stops at ${clockText(upcoming.restStart, LISBON)} and resumes ${dayClockText(upcoming.restEnd, LISBON)}.`)
    expect(upcoming.text).toMatch(/^The Sabbath begins in an hour \(\d{2}:\d{2} at Lisbon\): work stops at \d{2}:\d{2} and resumes Sat \d{2}:\d{2}\.$/)
  })

  test("the wake notify path asks for mode notify: it starts no turn", () => {
    const ask = wakeNotifyAsk("ses_1", "The Sabbath begins in an hour.")
    expect(ask).toEqual({ sessionID: "ses_1", wake: { mode: "notify", afterSeconds: 0, note: "The Sabbath begins in an hour." } })
  })

  test("active roots: a root with a turn in the last 24 hours or a running child; no child and no old idle root", () => {
    const now = Date.parse("2026-10-30T18:00:00Z")
    const view = (id: string, time: { updated: number; busy?: number; idle?: number }, archived?: boolean, parentID?: string): SessionView => ({
      id,
      parentID,
      archived: archived === true,
      time: { created: time.updated - HOUR, updated: time.updated, busy: time.busy, idle: time.idle },
    })
    const sessions = [
      view("recent", { updated: now - 2 * HOUR }),
      view("old", { updated: now - 25 * HOUR }),
      view("oldWithRunningChild", { updated: now - 25 * HOUR }),
      view("runningChild", { updated: now - 25 * HOUR, busy: now - MINUTE, idle: now - 2 * HOUR }, false, "oldWithRunningChild"),
      view("oldWithIdleChild", { updated: now - 25 * HOUR }),
      view("idleChild", { updated: now - 25 * HOUR, busy: now - 2 * HOUR, idle: now - HOUR }, false, "oldWithIdleChild"),
      view("childRecent", { updated: now - MINUTE }, false, "old"),
      view("archivedRoot", { updated: now - MINUTE }, true),
    ]
    expect(activeRoots(sessions, now).map((s) => s.id).sort()).toEqual(["oldWithRunningChild", "recent"])
  })
})

describe("tick: the notice, once per session per week across restarts", () => {
  const friday = Date.parse("2026-10-30T12:00:00Z")
  const base = (() => {
    configurePlace(LISBON)
    const span = rest(friday, LISBON)
    resetPlace()
    return { restStart: span.start, restEnd: span.end, noticeAt: span.start - HOUR }
  })()

  const active = (at: number): MemoryState => {
    const state = empty()
    state.now = at
    state.sessions.set("s1", { id: "s1", time: { created: at - HOUR, updated: at - HOUR } })
    state.sessions.set("s2", { id: "s2", time: { created: at - HOUR, updated: at - 30 * HOUR } })
    state.sessions.set("s3", { id: "s3", time: { created: at - 4 * HOUR, updated: at - 30 * HOUR } })
    state.sessions.set("s4", { id: "s4", parentID: "s3", time: { created: at - HOUR, updated: at - MINUTE, busy: at - MINUTE, idle: at - 2 * HOUR } })
    return state
  }

  it.effect("before the hour nothing is sent; at the hour both active roots get one notice; after it, none again", () =>
    withPlace(
      LISBON,
      Effect.gen(function* () {
        const state = active(base.restStart)
        let report = yield* tickAt(state, base.noticeAt - MINUTE)
        expect(report.noticed).toEqual([])
        expect(state.notices).toEqual([])
        expect(report.nextInMs).toBeLessThanOrEqual(60_000)
        // A restart between the tick and the hour keeps the durable state; the new instance ticks at the hour.
        report = yield* tickAt(state, base.noticeAt)
        expect([...report.noticed].sort()).toEqual(["s1", "s3"])
        expect(state.notices.map((n) => n.sessionID).sort()).toEqual(["s1", "s3"])
        expect(state.notices.every((n) => n.mode === "notify")).toBe(true)
        expect(state.notices.every((n) => n.text === upcomingNotice(base.noticeAt, LISBON).text)).toBe(true)
        // Restart again and tick through the rest: no second notice.
        yield* tickAt(state, base.noticeAt + MINUTE)
        yield* tickAt(state, base.restStart - 1)
        yield* tickAt(state, base.restStart + MINUTE)
        expect(state.notices.length).toBe(2)
      }),
    ),
  )

  it.effect("property: any sequence of ticks with restarts across the hour before sends exactly one notice per active root", () =>
    withPlace(
      LISBON,
      Effect.gen(function* () {
        const offsets = [-30 * MINUTE, -MINUTE, 0, 30e3, 5 * MINUTE, 20 * MINUTE, 45 * MINUTE, HOUR - 1]
        for (let start = 0; start < offsets.length; start++) {
          for (const skip of [0, 1, 2, 3]) {
            const state = active(base.restStart)
            // The restarts are fresh model instances over the same durable storage: tick keeps no memory of its own.
            for (const offset of offsets.slice(start)) {
              const at = base.noticeAt + offset
              if (at >= base.restStart) continue
              if (skip > 0 && at < base.noticeAt + 15 * MINUTE) continue
              yield* tickAt(state, at)
            }
            expect(state.notices.map((n) => n.sessionID).sort()).toEqual(["s1", "s3"])
            expect(state.notices.every((n) => n.text === upcomingNotice(base.noticeAt, LISBON).text)).toBe(true)
          }
        }
      }),
    ),
  )

  it.effect("each week is its own: the next Sabbath's hour sends one notice again", () =>
    withPlace(
      LISBON,
      Effect.gen(function* () {
        const state = active(base.restStart)
        yield* tickAt(state, base.noticeAt)
        expect(state.notices.length).toBe(2)
        const next = rest(base.restStart + 7 * 24 * HOUR, LISBON)
        // The same two roots are active again the next week.
        state.sessions.set("s1", { id: "s1", time: { created: next.start - HOUR, updated: next.start - HOUR } })
        state.sessions.set("s4", { id: "s4", parentID: "s3", time: { created: next.start - HOUR, updated: next.start - MINUTE, busy: next.start - MINUTE, idle: next.start - 2 * HOUR } })
        yield* tickAt(state, next.start - HOUR)
        expect(state.notices.length).toBe(4)
        expect(state.notices.map((n) => n.sessionID).sort()).toEqual(["s1", "s1", "s3", "s3"])
      }),
    ),
  )
})

const partsOf = (t: number, place: Place, withDay: boolean) => {
  let format: Intl.DateTimeFormat
  if (withDay) format = new Intl.DateTimeFormat("en-US", { timeZone: place.timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  else format = new Intl.DateTimeFormat("en-US", { timeZone: place.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  return Object.fromEntries(format.formatToParts(t).map((part) => [part.type, part.value]))
}
const clockText = (t: number, place: Place) => {
  const parts = partsOf(t, place, false)
  return `${parts.hour}:${parts.minute}`
}
const dayClockText = (t: number, place: Place) => {
  const parts = partsOf(t, place, true)
  return `${parts.weekday} ${parts.hour}:${parts.minute}`
}
