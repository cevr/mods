// Launches that reopen together go one at a time. A pool that holds new work
// answers every held start with the same reopening (a window's reset, the even
// line's catch-up); a hundred latched starts asking again at that instant would
// all be admitted on one reading. So the pool notes each reopening it gave a
// held start's pace (`hold`; the answer itself is unchanged, so asking again
// changes nothing), and a held launch reservation takes the first free slot at
// or after its reopening (`settle`), slots LAUNCH_SPACING_MS apart. From a
// reopening on (and while slots are out), a launch within MIN_GAP_MS of the last
// one admitted takes the next free slot and waits for it (`turnAt`, `take`): the
// latch that keeps it wakes at that slot, so the slots are released one by one by
// their own timers, never polled. None is lost or admitted twice, and no two go
// within MIN_GAP_MS. A pool that holds nothing has no reopening and hands out no
// slot, and its launches go as before. Pure: the model keeps one queue per pool.
import { Array as Arr, Match, Option, Order } from "effect"
import type { Pace } from "./pace.ts"

/** How far apart launches go once they reopen together. */
export const LAUNCH_SPACING_MS = 1_000

/** The least time between two admissions while slots are out: a slot's wake may come a little late or early. */
export const MIN_GAP_MS = LAUNCH_SPACING_MS / 2

/** How long a slot stays out after its time: a latch may wake late, and its launch still keeps the others spaced. */
export const SLOT_LINGER_MS = 60_000

export interface LaunchQueue {
  /** When the last launch was admitted. */
  readonly admittedAt: number
  /** The slots handed out (each a time), in order; none older than SLOT_LINGER_MS. */
  readonly slots: ReadonlyArray<number>
  /** The reopenings held starts were given, each once; none older than SLOT_LINGER_MS. */
  readonly reopenings: ReadonlyArray<number>
}

export const EMPTY: LaunchQueue = { admittedAt: Number.NEGATIVE_INFINITY, slots: [], reopenings: [] }

/** Whether launches at `now` are spaced: a slot is out, or a held start's reopening has come and not long passed. */
const spaced = (queue: LaunchQueue, now: number) =>
  outAt(queue, now).length > 0 || queue.reopenings.some((at) => at <= now + MIN_GAP_MS && at > now - SLOT_LINGER_MS)

/** The slots still out at `now`. */
const outAt = (queue: LaunchQueue, now: number): ReadonlyArray<number> => queue.slots.filter((slot) => slot > now - SLOT_LINGER_MS)

/** The first time at or after `at` that no slot handed out is within a spacing of. */
const freeFrom = (slots: ReadonlyArray<number>, at: number): number =>
  slots.reduce((free, slot) => Match.value(slot > free - LAUNCH_SPACING_MS && slot < free + LAUNCH_SPACING_MS).pipe(
    Match.when(true, () => slot + LAUNCH_SPACING_MS),
    Match.orElse(() => free),
  ), at)

/** The queue with `slot` handed out, the slots past their linger at `now` dropped. */
const taken = (queue: LaunchQueue, slot: number, now: number): LaunchQueue =>
  ({ ...queue, slots: Arr.sort([...outAt(queue, now), slot], Order.Number) })

/** The turn a launch at `now` waits for before the pace is asked: some when slots are out and the last admitted one is too recent. */
export const turnAt = (queue: LaunchQueue, now: number): Option.Option<number> =>
  Option.map(
    Option.liftPredicate(queue, (held) => spaced(held, now) && now < held.admittedAt + MIN_GAP_MS),
    (held) => freeFrom(outAt(held, now), Math.max(now, held.admittedAt + LAUNCH_SPACING_MS)),
  )

/** The queue after the pace answered a launch at `now`, and the answer with a held launch's retry moved to its slot. */
export const settle = <P extends Pace>(queue: LaunchQueue, answer: P, now: number): readonly [P, LaunchQueue] => {
  if (answer.ok) return [answer, { ...queue, admittedAt: now }]
  const slot = freeFrom(outAt(queue, now), answer.retryAt)
  return [{ ...answer, retryAt: slot }, taken(queue, slot, now)]
}

/** The queue after a start's pace answered at `now`: a held start's reopening noted, the answer as it was. */
export const hold = (queue: LaunchQueue, answer: Pace, now: number): LaunchQueue =>
  Match.value(answer).pipe(
    Match.when({ ok: false }, (held) => ({
      ...queue,
      reopenings: Arr.dedupe([...queue.reopenings.filter((at) => at > now - SLOT_LINGER_MS), held.retryAt]),
    })),
    Match.orElse(() => queue),
  )

/** The queue after a launch at `now` took the slot `slot` without asking the pace. */
export const take = (queue: LaunchQueue, slot: number, now: number): LaunchQueue => taken(queue, slot, now)
