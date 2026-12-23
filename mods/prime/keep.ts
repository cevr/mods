// How the look keeps what it found in the host's transcript: a reading of one item (a part, a message, a whole
// transcript) worked out once per version of it. Only the TUI knows when an item of the host's store changed, so it
// hands each transcript out with its way to keep (`keepBy`, opencode/host.ts: a Solid memo per item). A list handed
// out with none, as in a test over plain messages, has every reading worked out when asked.
import { Option } from "effect"

/** Keeps `compute` per item until a field it read of that item changes, and its last value while `same` holds. */
export type Keep = <K extends object, T>(compute: (item: K) => T, same: (last: T, next: T) => boolean) => (item: K) => T

const unkept: Keep = (compute) => compute

/** How each transcript handed out keeps its readings. */
const keeps = new WeakMap<ReadonlyArray<unknown>, Keep>()

/** `messages`, whose readings are kept by `keep` from now on. */
export const keepBy = <A>(messages: ReadonlyArray<A>, keep: Keep): ReadonlyArray<A> => {
  if (keeps.get(messages) !== keep) keeps.set(messages, keep)
  return messages
}

/** How the readings of `messages`, and of what it holds, are kept. */
export const keepOf = (messages: ReadonlyArray<unknown>): Keep => Option.getOrElse(Option.fromUndefinedOr(keeps.get(messages)), () => unkept)

/** `compute` of an item, kept by the keep of the transcript it is read in, which `compute` hands to the readings under it. */
export const kept = <K extends object, T>(
  compute: (item: K, keep: Keep) => T,
  same: (last: T, next: T) => boolean = Object.is,
): ((item: K, keep: Keep) => T) => {
  const readings = new WeakMap<Keep, (item: K) => T>()
  const make = (keep: Keep) => {
    const reading = keep((item: K) => compute(item, keep), same)
    readings.set(keep, reading)
    return reading
  }
  return (item, keep) => Option.getOrElse(Option.fromUndefinedOr(readings.get(keep)), () => make(keep))(item)
}

/** Whether two lists hold the same items in the same order. */
export const sameItems = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>) => a.length === b.length && a.every((value, index) => value === b[index])
