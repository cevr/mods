// What a held row says on the dock (units.ts `waitText`): what holds it and how long is left until it opens, so the
// row counts down on the dock's tick as its elapsed column counts up, never a clock time (the row's detail keeps that,
// its update: `rate limit · opens 14:20`).
//
//   held: rate limit · 2h 05m left     held: Sabbath · 7m left     held: rate limit · 45s left
//   held: rate limit · due now         held: sign-in
import type { Held } from "@dotfiles/opencode-subagents/subagent-row"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * How long is left from `now` to `until`, in its two largest units: `45s left` under a minute (seconds rounded up), else whole minutes
 * rounded up (a row never reads `0m left` while time is left) `7m left`, `2h 05m left`, `1d 3h left`; `due now`
 * once the time came or passed, never a negative.
 */
export function left(until: number, now: number): string {
  const ms = until - now
  if (ms <= 0) return "due now"
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 60) return `${seconds}s left`
  const minutes = Math.ceil(ms / MINUTE)
  if (minutes < 60) return `${minutes}m left`
  const hours = Math.floor(minutes / 60)
  if (minutes < DAY / MINUTE) return minutes % 60 === 0 ? `${hours}h left` : `${hours}h ${String(minutes % 60).padStart(2, "0")}m left`
  const days = Math.floor(hours / 24)
  return hours % 24 === 0 ? `${days}d left` : `${days}d ${hours % 24}h left`
}

/** A held row's words at `now`: `held: rate limit · 7m left`, or `held: sign-in` for a hold no time opens. */
export function heldWords(held: Held, now: number): string {
  if (held.until === undefined) return `held: ${held.what}`
  return `held: ${held.what} · ${left(held.until, now)}`
}
