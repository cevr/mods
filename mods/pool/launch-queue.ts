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

export interface LaunchReservation {
  /** The host-qualified launch identity. */
  readonly launchID: string
  /** The login admission reserved for this start. */
  readonly credentialID: string
  /** When it was admitted. */
  readonly at: number
  /** The child session the host bound to the launch, once named (`bindLaunch`). */
  readonly sessionID?: string
}

export interface LaunchQueue {
  /** When the last launch was admitted. */
  readonly admittedAt: number
  /** The slots handed out (each a time), in order; none older than SLOT_LINGER_MS. */
  readonly slots: ReadonlyArray<number>
  /** The reopenings held starts were given, each once; none older than SLOT_LINGER_MS. */
  readonly reopenings: ReadonlyArray<number>
  /** The logins admitted starts hold until their first request or their launch timeout. */
  readonly reservations: ReadonlyArray<LaunchReservation>
}

export const EMPTY: LaunchQueue = { admittedAt: Number.NEGATIVE_INFINITY, slots: [], reopenings: [], reservations: [] }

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

/** The admissions still reserved at `now`: their launch timeout has not passed. */
const liveReservations = (queue: LaunchQueue, now: number, timeoutMs: number): ReadonlyArray<LaunchReservation> =>
  queue.reservations.filter((reservation) => now - reservation.at < timeoutMs)

/** The reservations still out at `now` (accounts.ts counts them on their logins). */
export const pendingOn = (queue: LaunchQueue, now: number, timeoutMs: number): ReadonlyArray<LaunchReservation> =>
  liveReservations(queue, now, timeoutMs)

/** The reservation of a launch id, while it is out. */
export const reservedOn = (queue: LaunchQueue, launchID: string, now: number, timeoutMs: number): Option.Option<LaunchReservation> =>
  Arr.findFirst(liveReservations(queue, now, timeoutMs), (reservation) => reservation.launchID === launchID)

/** The reservation of a bound child session, while it is out. */
export const reservedFor = (queue: LaunchQueue, sessionID: string, now: number, timeoutMs: number): Option.Option<LaunchReservation> =>
  Arr.findFirst(liveReservations(queue, now, timeoutMs), (reservation) => reservation.sessionID === sessionID)

/** The queue with `reservation` out, the old ones past their timeout dropped. */
export const reserve = (queue: LaunchQueue, reservation: LaunchReservation, now: number, timeoutMs: number): LaunchQueue =>
  ({ ...queue, reservations: [...liveReservations(queue, now, timeoutMs).filter((each) => each.launchID !== reservation.launchID), reservation] })

/** The queue after the host named `launchID`'s child: its reservation now answers to that session. */
export const bind = (queue: LaunchQueue, launchID: string, sessionID: string, now: number, timeoutMs: number): LaunchQueue => {
  const active = liveReservations(queue, now, timeoutMs)
  const found = Arr.findFirst(active, (reservation) => reservation.launchID === launchID)
  return Option.match(found, {
    onNone: () => Match.value(active.length === queue.reservations.length).pipe(
      Match.when(true, () => queue),
      Match.orElse(() => ({ ...queue, reservations: active })),
    ),
    onSome: () => ({
      ...queue,
      reservations: active.map((reservation) => Match.value(reservation.launchID === launchID).pipe(
        Match.when(true, () => ({ ...reservation, sessionID })),
        Match.orElse(() => reservation),
      )),
    }),
  })
}

/** The queue after the bound child session `sessionID`'s reservation is released, at its first request or timeout. */
export const release = (queue: LaunchQueue, sessionID: string, now: number, timeoutMs: number): LaunchQueue =>
  ({ ...queue, reservations: liveReservations(queue, now, timeoutMs).filter((reservation) => reservation.sessionID !== sessionID) })
