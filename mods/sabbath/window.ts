// The notice window and its words, and which sessions are active when it opens: pure, on the one rest definition.
// One hour before the rest starts (75 minutes before Friday's sunset) every active root session gets one notice.
import { Option } from "effect"
import { Place, rest } from "@dotfiles/decider/sabbath"
import type { SessionView } from "./service.ts"

/** How long before the rest starts the notice is due: one hour. */
export const NOTICE_LEAD_MS = 60 * 60e3
/** The longest the scheduler ever sleeps: one minute, so the cutoff and the opening wait at most that. */
export const TICK_MS = 60_000
/** A root with a turn in this long is active for the notice. */
export const ACTIVE_WINDOW_MS = 24 * 60 * 60e3

const clockFormats = new Map<string, Intl.DateTimeFormat>()
const clockFormat = (timeZone: string) => {
  const had = clockFormats.get(timeZone)
  if (had) return had
  const made = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  clockFormats.set(timeZone, made)
  return made
}
const partsOf = (t: number, timeZone: string, withDay: boolean) => {
  let format: Intl.DateTimeFormat
  if (withDay) format = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  else format = clockFormat(timeZone)
  return Object.fromEntries(format.formatToParts(t).map((part) => [part.type, part.value]))
}

/** The time at the place as HH:MM (24-hour). */
export const clock = (t: number, place: Place): string => {
  const parts = partsOf(t, place.timeZone, false)
  return `${parts.hour}:${parts.minute}`
}

/** The day and time at the place as `Sat HH:MM`. */
export const dayClock = (t: number, place: Place): string => {
  const parts = partsOf(t, place.timeZone, true)
  return `${parts.weekday} ${parts.hour}:${parts.minute}`
}

/** What the notice says: the hour to work stop and resume, at the configured place. */
export const noticeText = (restStart: number, restEnd: number, place: Place): string =>
  `The Sabbath begins in an hour (${clock(restStart, place)} at ${place.name}): work stops at ${clock(restStart, place)} and resumes ${dayClock(restEnd, place)}.`

/** One rest's notice: when the rest starts and ends, when the notice is due, and its text. */
export interface Notice {
  readonly restStart: number
  readonly restEnd: number
  readonly noticeAt: number
  readonly text: string
}

/** The notice of the rest window [restStart, restEnd). */
export const noticeOf = (restStart: number, restEnd: number, place: Place): Notice => ({
  restStart,
  restEnd,
  noticeAt: restStart - NOTICE_LEAD_MS,
  text: noticeText(restStart, restEnd, place),
})

/** The next rest's notice from `t`: the coming one, or next week's while today's rest is on. */
export const upcomingNotice = (t: number, place: Place): Notice => {
  const now = rest(t, place)
  if (!now.on) return noticeOf(now.start, now.end, place)
  const next = rest(now.end, place)
  return noticeOf(next.start, next.end, place)
}

/** Whether the session's turn runs now (`busy` later than `idle`). */
export const running = (session: SessionView): boolean => {
  const busy = Option.fromUndefinedOr(session.time.busy)
  if (Option.isNone(busy)) return false
  const idle = Option.fromUndefinedOr(session.time.idle)
  if (Option.isNone(idle)) return true
  return busy.value > idle.value
}

/** When a session last had a turn: its newest update, start or idle. */
const lastTurn = (session: SessionView): number =>
  Math.max(
    session.time.updated,
    Option.getOrElse(Option.fromUndefinedOr(session.time.busy), () => -Infinity),
    Option.getOrElse(Option.fromUndefinedOr(session.time.idle), () => -Infinity),
  )

/** The roots (sessions with no parent) active at `now`: a turn in the last 24 hours, or a running child below them. */
export const activeRoots = (sessions: ReadonlyArray<SessionView>, now: number): ReadonlyArray<SessionView> => {
  const byParent = new Map<string, SessionView[]>()
  for (const session of sessions) {
    const parent = Option.fromUndefinedOr(session.parentID)
    if (Option.isNone(parent)) continue
    const children = byParent.get(parent.value) ?? []
    children.push(session)
    byParent.set(parent.value, children)
  }
  const busyBelow = (sessionID: string): boolean => {
    const children = byParent.get(sessionID) ?? []
    return children.some((child) => running(child) || busyBelow(child.id))
  }
  return sessions.filter((session) => {
    const parent = Option.fromUndefinedOr(session.parentID)
    if (Option.isSome(parent)) return false
    if (session.archived === true) return false
    return now - lastTurn(session) <= ACTIVE_WINDOW_MS || busyBelow(session.id)
  })
}

/** How long the scheduler may sleep from `now`: the next event, never past one minute. */
export const nextDelay = (now: number, place: Place): number => {
  const window = rest(now, place)
  const upcoming = upcomingNotice(now, place)
  const events = [window.start, window.end, upcoming.noticeAt, upcoming.restStart, upcoming.restEnd].filter((at) => at > now)
  let wait = TICK_MS
  if (events.length > 0) wait = Math.min(...events.map((at) => at - now))
  return Math.max(1, Math.min(TICK_MS, wait))
}
