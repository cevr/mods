// Each account owns its weekly cycle and any refund its own claim observed.
import { Option } from "effect"
import { plannedShare } from "./working-time.ts"

export const WEEK = 7 * 86400000
/** Stop at 99% of the provider's weekly limit; the even line has five points of leeway. */
export const TARGET = 0.99
const LEEWAY = 0.05

/**
 * Approved cadence-preserving stock schedules existing quota faster. A refund
 * is usable only after a claim's fresh observation; its line then starts at
 * the observed usage and spends the remaining capacity to the same deadline.
 */
export interface PacePlan {
  /** Cadence-preserving credits schedule existing quota faster, without bypassing a limit. */
  readonly capacity?: { readonly extra: number; readonly expiresAt?: number }
  readonly rebase?: {
    readonly at: number
    readonly from: number
    /** The claim whose room it is (`Spend.claim`). */
    readonly key?: string
    /** The share of the week reserved on that room by requests admitted on it (resets.ts `Spend`). */
    readonly spent?: number
    /**
     * A peer of the fleet cannot be read, so not every request admitted on this
     * room is known (fleet-plans.ts): the ones known still count as spent
     * (`usedOf`), but the room is not lent (`lineOf` keeps the week's own line),
     * so this host is never looser than the fleet's shared line.
     */
    readonly withheld?: true
  }
}

/** Ordinary scheduling retains known credits, but not a claimed refund's reservations. */
export const ordinaryPlan = (plan?: PacePlan): PacePlan => Option.match(
  Option.flatMap(Option.fromUndefinedOr(plan), (plan) => Option.fromUndefinedOr(plan.capacity)),
  { onNone: () => ({}), onSome: (capacity) => ({ capacity }) },
)

/**
 * The share of its week an account has used as far as the pace may know: the
 * reading's, plus, on a claim's room, every request admitted on that room
 * (`spent`) that the reading does not yet show: only the week's rise since
 * the claim's observation covers them. A reading that lags the requests sent
 * never gives their reservation back; one that shows the week risen past them
 * has covered them; one lower than the observation (more given back since)
 * covers none.
 */
export const usedOf = (reading: number, plan?: PacePlan): number =>
  Option.match(Option.flatMap(Option.fromUndefinedOr(plan), (plan) => Option.fromUndefinedOr(plan.rebase)), {
    onNone: () => reading,
    onSome: (rebase) => reading + Math.max(0, Option.getOrElse(Option.fromUndefinedOr(rebase.spent), () => 0) - Math.max(0, reading - rebase.from)),
  })

interface Origin {
  readonly at: number
  readonly from: number
}

/** Where a claim the plan observed this week starts the line again, when it does. */
const rebasedOrigin = (resetAt: number, now: number, plan?: PacePlan): Option.Option<Origin> =>
  Option.flatMap(Option.fromUndefinedOr(plan), (plan) => Option.fromUndefinedOr(plan.rebase)).pipe(
    Option.filter((rebase) => rebase.withheld !== true && rebase.at <= now && rebase.at > resetAt - WEEK && resetAt > rebase.at),
    Option.map((rebase) => ({ at: rebase.at, from: rebase.from })),
  )

/** An expiring credit needs the current allowance exhausted before its last-call deadline. */
const expiryLine = (origin: { readonly at: number; readonly from: number }, now: number, deadline: number): number => {
  if (deadline <= origin.at) return TARGET + LEEWAY
  const progress = plannedShare(origin.at, deadline, now)
  return origin.from + (TARGET - origin.from) * progress + LEEWAY
}

/** The line from `origin` to the reset, with the plan's capacity. */
const lineFrom = (origin: Origin, resetAt: number, now: number, plan?: PacePlan): number => {
  const capacity = Option.flatMap(Option.fromUndefinedOr(plan), (plan) => Option.fromUndefinedOr(plan.capacity))
  const target = TARGET + Option.match(capacity, { onNone: () => 0, onSome: (capacity) => capacity.extra })
  const paced = origin.from + (target - origin.from) * plannedShare(origin.at, resetAt, now) + LEEWAY
  const expires = Option.flatMap(capacity, (capacity) => Option.filter(Option.fromUndefinedOr(capacity.expiresAt), (at) => at < resetAt))
  return Option.match(expires, { onNone: () => paced, onSome: (deadline) => Math.max(paced, expiryLine(origin, now, deadline)) })
}

/**
 * An account's spend-evenly line now: the share of its week it may have used.
 * A claimed reset only ever adds room: the line a claim's observation starts
 * again is taken only where it is above the week's own line, never below it
 * (the pace-hit diagnosis, law 2: a claim observed at 75% when the week's line
 * stood at 85.4% had held a login every other host admitted).
 */
export const lineOf = (resetAt: number, now: number, plan?: PacePlan): number => {
  const natural = lineFrom({ at: resetAt - WEEK, from: 0 }, resetAt, now, plan)
  return Option.match(rebasedOrigin(resetAt, now, plan), {
    onNone: () => natural,
    onSome: (origin) => Math.max(natural, lineFrom(origin, resetAt, now, plan)),
  })
}

/** The start of the calendar month that ends at `resetAt` (UTC): one month before it, the day clamped to that month's last. */
export const monthBefore = (resetAt: number): number => {
  const end = new Date(resetAt)
  const start = new Date(resetAt)
  start.setUTCDate(1)
  start.setUTCMonth(end.getUTCMonth() - 1)
  const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()
  start.setUTCDate(Math.min(end.getUTCDate(), last))
  return start.getTime()
}

/**
 * A month's spend-evenly line now (OpenCode Go's `monthly` limit): the share of it an account may have used, the
 * week's rule over the month before `resetAt`. No reset can move a month, so no plan lends it room.
 */
export const monthLineOf = (resetAt: number, now: number): number =>
  lineFrom({ at: monthBefore(resetAt), from: 0 }, resetAt, now)

/** The first millisecond the month's line is above `used`; its reset when none before it. */
export const monthCatchUpAt = (used: number, resetAt: number, now: number): number => {
  if (monthLineOf(resetAt, resetAt) <= used) return resetAt
  let before = now
  let after = resetAt
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2)
    if (monthLineOf(resetAt, middle) > used) after = middle
    else before = middle
  }
  return after
}

/** A usable account's observed cycle; `used` includes any unobserved refund reservations. */
export interface Cycle {
  readonly credentialID: string
  readonly used: number
  readonly resetAt: number
  readonly plan?: PacePlan
}

/** Ordinary readiness reads the week's own line; a claim's line is never below it (`lineOf`), so it takes no min of the two. */
const lineAt = (cycle: Cycle, at: number, ordinary: boolean): number =>
  lineOf(cycle.resetAt, at, Option.getOrElse(Option.map(Option.liftPredicate(cycle.plan, () => ordinary), ordinaryPlan), () => cycle.plan))
const roomAt = (cycles: ReadonlyArray<Cycle>, at: number, ordinary: boolean) =>
  cycles.reduce((sum, cycle) => sum + Math.max(0, lineAt(cycle, at, ordinary) - cycle.used), 0)
const readyAt = (cycles: ReadonlyArray<Cycle>, at: number, ordinary: boolean) =>
  cycles.filter((cycle) => cycle.used <= lineAt(cycle, at, ordinary) + 1e-9)

/** Earliest millisecond with enough positive room, bounded by the first reset. */
const catchUpAt = (cycles: ReadonlyArray<Cycle>, now: number, charged: number): number => {
  let before = now
  let after = Math.min(...cycles.map((cycle) => cycle.resetAt))
  const enough = (at: number) => cycles.some((cycle) => cycle.used <= lineAt(cycle, at, false)) && roomAt(cycles, at, false) >= charged
  if (!enough(after)) return after
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2)
    if (enough(middle)) after = middle
    else before = middle
  }
  return after + 1
}

/** Positive room only: an ahead-of-pace account contributes no debt to another. */
export const weeklyPace = (cycles: ReadonlyArray<Cycle>, now: number, charged: number) => {
  const ordinary = readyAt(cycles, now, true)
  const withinOrdinary = ordinary.length > 0 && charged <= roomAt(cycles, now, true) + 1e-9
  const backed = readyAt(cycles, now, false).length > 0 && charged <= roomAt(cycles, now, false) + 1e-9
  const retry = Option.filter(Option.some(cycles), () => !backed && cycles.length > 0)
  return {
    ordinary: withinOrdinary,
    backed,
    eligible: ordinary.map((cycle) => cycle.credentialID),
    retryAt: Option.map(retry, (cycles) => catchUpAt(cycles, now, charged)),
  }
}
