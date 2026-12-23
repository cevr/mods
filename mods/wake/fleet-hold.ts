// Telling a root that its subagents' starts wait on a silent peer. The pool holds a start while a peer of the fleet's
// launch agreement gives no answer (its code `fleet-unavailable`): no time opens that hold, only the peer answering or
// the owner's yes, so a session that waits on such a start can wait for ever unless it is told. Each latch so held keeps
// `stuck` (latch.ts): since when, the root session above it, and when the root was last told. The latches of one root
// are told of together: once when the first has been held NOTICE_AFTER_MS, at most once each NOTICE_EVERY_MS after, and
// once when a start opens. A shorter hold, and any other, tells nothing. Pure: no clock, no I/O.
import { FLEET_UNAVAILABLE } from "@dotfiles/decider/hold-reason"
import { Array as Arr, Option, Struct } from "effect"
import type { Latch, Opened, Stuck } from "./latch.ts"
import type { Entry } from "./wake.ts"

/** How long a start is held on a silent peer before its root is told. */
export const NOTICE_AFTER_MS = 10 * 60_000
/** The least time between two notices to one root while the hold lasts. */
export const NOTICE_EVERY_MS = 60 * 60_000

/** A latch held on the fleet's agreement, now or before the hold it waits on now. */
export type StuckLatch = Latch & { readonly stuck: Stuck }

/** The latches of `root`'s tree with a hold on the fleet's agreement that has not ended. */
export const stuckOf = (entries: ReadonlyArray<Entry>, root: string): ReadonlyArray<StuckLatch> =>
  entries.flatMap((entry) => {
    if (entry.kind !== "latch") return []
    return Option.toArray(Option.fromUndefinedOr(entry.stuck).pipe(
      Option.filter((stuck) => stuck.root === root),
      Option.map((stuck) => ({ ...entry, stuck })),
    ))
  })

/** `stuck` with its last notice at `toldAt`, or never told. */
export const toldAs = ({ toldAt: _was, ...stuck }: Stuck, toldAt: Option.Option<number>): Stuck =>
  ({ ...stuck, ...Option.match(toldAt, { onNone: () => ({}), onSome: (at) => ({ toldAt: at }) }) })

/** When the group's root was last told. */
export const toldAtOf = (group: ReadonlyArray<StuckLatch>): Option.Option<number> =>
  Arr.match(group.flatMap((latch) => Option.toArray(Option.fromUndefinedOr(latch.stuck.toldAt))), {
    onEmpty: () => Option.none(),
    onNonEmpty: (told) => Option.some(Math.max(...told)),
  })

/**
 * A latch decided held on the fleet's agreement at `now`. It is held since it first was, unless it waited on another
 * hold for NOTICE_AFTER_MS or more in between; one that joins a group already told keeps the time of that notice.
 */
export const heldOn = (was: Option.Option<Stuck>, group: ReadonlyArray<StuckLatch>, held: { readonly root: string; readonly reason: string }, now: number): Stuck => {
  const kept = Option.filter(was, (stuck) => now - stuck.lastAt < NOTICE_AFTER_MS)
  const toldAt = Option.orElse(Option.flatMap(was, (stuck) => Option.fromUndefinedOr(stuck.toldAt)), () => toldAtOf(group))
  return toldAs({ ...held, since: Option.match(kept, { onNone: () => now, onSome: (stuck) => stuck.since }), lastAt: now }, toldAt)
}

/** Whether an answer holds its start on the fleet's agreement. */
export const heldOnFleet = (opened: Opened): boolean => opened.outcome === "held" && opened.reasonCode === FLEET_UNAVAILABLE

/**
 * A latch held again: its new words, code and times. A hold on the agreement (`root`, the session to tell) sets
 * `stuck`; any other keeps it, for none says that the peer answered: the pace and the Sabbath are asked first.
 */
export const heldAgain = (current: Latch, opened: Extract<Opened, { readonly outcome: "held" }>, root: Option.Option<string>, entries: ReadonlyArray<Entry>, now: number): Latch => {
  const { unasked: _answered, reasonCode: _code, ...asked } = current
  const stuck = Option.match(root, {
    onNone: () => ({}),
    onSome: (root) => ({ stuck: heldOn(Option.fromUndefinedOr(current.stuck), stuckOf(entries, root), { root, reason: opened.reason }, now) }),
  })
  return { ...asked, ...Struct.pick(opened, ["hold", "reason", "reasonCode", "opensAt", "recheckAt"]), ...stuck }
}

/** What a notice says: how many starts are held, since when, and in which words (each peer named once). */
export interface HeldStarts {
  readonly latch: Latch
  readonly count: number
  readonly since: number
  readonly reasons: ReadonlyArray<string>
}

/** The end of a hold a root knew of: what is told, and to whom. */
export interface Over {
  readonly root: string
  readonly held: HeldStarts
}

export const heldStarts = (group: Arr.NonEmptyReadonlyArray<StuckLatch>): HeldStarts => ({
  latch: group[0],
  count: group.length,
  since: Math.min(...group.map((latch) => latch.stuck.since)),
  reasons: Arr.dedupe(group.map((latch) => latch.stuck.reason)),
})

/** The notice `group`'s root is owed at `now` for the starts the agreement holds now: old enough, and the last notice is too. */
export const noticeDue = (group: ReadonlyArray<StuckLatch>, now: number): Option.Option<HeldStarts> => {
  const holding: ReadonlyArray<StuckLatch> = group.filter((latch) => latch.reasonCode === FLEET_UNAVAILABLE)
  return Option.liftPredicate(holding, Arr.isReadonlyArrayNonEmpty).pipe(
    Option.map(heldStarts),
    Option.filter((held) => now - held.since >= NOTICE_AFTER_MS && Option.match(toldAtOf(group), { onNone: () => true, onSome: (at) => now - at >= NOTICE_EVERY_MS })),
  )
}

/** What the root is told when `latch`, once held on the agreement, opens, which ends the hold for `others` too: only a root told of it. */
export const endedFor = (latch: StuckLatch, others: ReadonlyArray<StuckLatch>): Option.Option<Over> => {
  const group: Arr.NonEmptyReadonlyArray<StuckLatch> = [latch, ...others]
  return Option.as(toldAtOf(group), { root: latch.stuck.root, held: heldStarts(group) })
}
