// What a held row says on the dock (units.ts `waitText`): what holds it and how long is left until it opens, so the
// row counts down on the dock's tick as its elapsed column counts up, never a clock time (the row's detail keeps that,
// its update: `rate limit · opens 14:20`).
//
//   held: rate limit · 2h 05m left     held: Sabbath · 7m left     held: rate limit · 45s left
//   held: rate limit · due now         held: sign-in
import type { Held } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Option } from "effect"

const MINUTE = 60_000
const DAY_MINUTES = 24 * 60

/** `big` of its unit, then `small` of its own when there is any: `2h 05m`, `1h`, `1d 3h`. */
const pair = (big: string, small: number, unit: string, width: number) =>
  [big, ...Arr.filter([`${String(small).padStart(width, "0")}${unit}`], () => small > 0)].join(" ")

/**
 * How long is left from `now` to `until`, in its two largest units: `45s left` under a minute (seconds rounded up), else
 * whole minutes rounded up (a row never reads `0m left` while time is left) `7m left`, `2h 05m left`, `1d 3h left`;
 * `due now` once the time came or passed, never a negative.
 */
export function left(until: number, now: number): string {
  const ms = until - now
  if (ms <= 0) return "due now"
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 60) return `${seconds}s left`
  const minutes = Math.ceil(ms / MINUTE)
  if (minutes < 60) return `${minutes}m left`
  const hours = Math.floor(minutes / 60)
  if (minutes < DAY_MINUTES) return `${pair(`${hours}h`, minutes % 60, "m", 2)} left`
  return `${pair(`${Math.floor(hours / 24)}d`, hours % 24, "h", 1)} left`
}

/** A held row's words at `now`: `held: rate limit · 7m left`, or `held: sign-in` for a hold no time opens. */
export function heldWords(held: Held, now: number): string {
  return Option.match(Option.fromUndefinedOr(held.until), {
    onNone: () => `held: ${held.what}`,
    onSome: (until) => `held: ${held.what} · ${left(until, now)}`,
  })
}
