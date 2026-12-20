// The weekly pace plans a login's week over the time the owner works. The rest (the Sabbath, 15 minutes before Friday's
// sunset to 15 minutes after Saturday's sunset; @dotfiles/decider/sabbath `rest`, the one definition) carries only a small
// reserve, SABBATH_RESERVE of the plan per whole rest, in case a question comes then. Every other millisecond of the
// window carries the remaining plan evenly. A window holding part of a rest reserves the matching part of the reserve.
import { currentPlace, type Place, rest } from "@dotfiles/decider/sabbath"
import { Option } from "effect"

/** The share of a window's plan one whole rest inside it carries (the owner: "1 to 2%"). */
export const SABBATH_RESERVE = 0.02

/** One rest, whole: [start, end). */
interface Rest {
  readonly start: number
  readonly end: number
}

const restsCache = new Map<string, ReadonlyArray<Rest>>()
const CACHE_MAX = 256

/** The rests that overlap [from, to), each whole. The rest's hours are read from the calendar once per window. */
export const restsBetween = (from: number, to: number, place: Place = currentPlace()): ReadonlyArray<Rest> => {
  const key = `${place.name}\u0000${from}\u0000${to}`
  const cached = Option.fromUndefinedOr(restsCache.get(key))
  if (Option.isSome(cached)) return cached.value
  const found: Array<Rest> = []
  let cursor = from
  while (cursor < to) {
    const next = rest(cursor, place)
    if (next.start >= to) break
    found.push({ start: next.start, end: next.end })
    cursor = Math.max(cursor + 1, next.end)
  }
  if (restsCache.size >= CACHE_MAX) restsCache.clear()
  restsCache.set(key, found)
  return found
}

const overlap = (a: number, b: number, rest: Rest) => Math.max(0, Math.min(b, rest.end) - Math.max(a, rest.start))

/**
 * The share of the plan of the window [from, to) due by `at` (0 at `from`, 1 at `to`, never falling): each rest's
 * millisecond carries SABBATH_RESERVE / its whole length; every working millisecond an even part of the rest.
 */
export const plannedShare = (from: number, to: number, at: number, place: Place = currentPlace()): number => {
  if (to <= from) return 1
  const now = Math.min(to, Math.max(from, at))
  const rests = restsBetween(from, to, place)
  const reserveOf = (end: number) => rests.reduce((sum, r) => sum + (SABBATH_RESERVE * overlap(from, end, r)) / (r.end - r.start), 0)
  const restingOf = (end: number) => rests.reduce((sum, r) => sum + overlap(from, end, r), 0)
  const working = to - from - restingOf(to)
  const reserve = reserveOf(to)
  // A window all rest: its plan follows the reserve alone.
  if (working <= 0) return reserveOf(now) / reserve
  return reserveOf(now) + ((1 - reserve) * (now - from - restingOf(now))) / working
}
