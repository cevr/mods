// Launches that reopen together go one at a time. A pool that holds new work
// answers every held start with the same reopening (a window's reset, the even
// line's catch-up); a hundred latched starts asking again at that instant would
// all be admitted on one reading. So each held start takes the next slot from
// its reopening, LAUNCH_SPACING_MS apart, whether the start's pace held it
// (`hold`) or its launch reservation did (`settle`): the latch that keeps it
// wakes at its slot, so the slots are released one by one by their own timers,
// never polled. While slots are out, a launch within MIN_GAP_MS of the last one
// admitted waits for the next free slot (`turnAt`, `take`): none is lost or
// admitted twice, and no two go within MIN_GAP_MS. A pool that holds nothing
// hands out no slot, and its launches go as before. Pure: the model keeps one
// queue per pool.
import { Match, Option } from "effect"
import type { Pace } from "./pace.ts"

/** How far apart launches go once they reopen together. */
export const LAUNCH_SPACING_MS = 1_000

/** The least time between two admissions while slots are out: a slot's wake may come a little late or early. */
export const MIN_GAP_MS = LAUNCH_SPACING_MS / 2

export interface LaunchQueue {
  /** When the last launch was admitted. */
  readonly admittedAt: number
  /** The first slot not yet handed to a held launch. */
  readonly nextSlot: number
}

export const EMPTY: LaunchQueue = { admittedAt: Number.NEGATIVE_INFINITY, nextSlot: Number.NEGATIVE_INFINITY }

/** The turn a launch at `now` waits for before the pace is asked: some when slots are out and the last admitted one is too recent. */
export const turnAt = (queue: LaunchQueue, now: number): Option.Option<number> =>
  Option.map(
    Option.liftPredicate(queue, (held) => held.nextSlot > now && now < held.admittedAt + MIN_GAP_MS),
    (held) => Math.max(held.nextSlot, held.admittedAt + LAUNCH_SPACING_MS),
  )

/** The queue after the pace answered a launch at `now`, and the answer with a held launch's retry moved to its slot. */
export const settle = <P extends Pace>(queue: LaunchQueue, answer: P, now: number): readonly [P, LaunchQueue] => {
  if (answer.ok) return [answer, { ...queue, admittedAt: now }]
  const slot = Math.max(answer.retryAt, queue.nextSlot)
  return [{ ...answer, retryAt: slot }, { ...queue, nextSlot: slot + LAUNCH_SPACING_MS }]
}

/** The queue after a start's pace answered, and a held start's retry moved to its slot; an admitted start's pace takes nothing (its launch is reserved next). */
export const hold = <P extends Pace>(queue: LaunchQueue, answer: P, now: number): readonly [P, LaunchQueue] =>
  Match.value(answer.ok).pipe(
    Match.when(true, (): readonly [P, LaunchQueue] => [answer, queue]),
    Match.orElse(() => settle(queue, answer, now)),
  )

/** The queue after a launch took the slot `slot` without asking the pace. */
export const take = (queue: LaunchQueue, slot: number): LaunchQueue => ({ ...queue, nextSlot: Math.max(queue.nextSlot, slot + LAUNCH_SPACING_MS) })
