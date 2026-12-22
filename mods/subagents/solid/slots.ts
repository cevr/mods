// A signal per key: a new value for one key runs what read that key and
// nothing that read another. For a list the host gives whole (its registry's
// shells, an owner's answers) that each session of a family reads one part of.
import { Option } from "effect"
import { createSignal, type Signal } from "solid-js"

export interface Slots<T> {
  /** `key`'s value, tracked. */
  readonly read: (key: string) => T
  readonly set: (key: string, next: (held: T) => T) => void
  /** Lets go of a key nothing reads any more. */
  readonly forget: (key: string) => void
  /** The keys held. */
  readonly keys: () => ReadonlyArray<string>
}

/** Slots that hold `none` until set; a value that says the `same` runs nothing. */
export function slots<T>(none: T, same: (a: T, b: T) => boolean): Slots<T> {
  const held = new Map<string, Signal<T>>()
  const slotOf = (key: string): Signal<T> =>
    Option.getOrElse(Option.fromUndefinedOr(held.get(key)), () => {
      const slot = createSignal(none, { equals: same })
      held.set(key, slot)
      return slot
    })
  return {
    read: (key) => slotOf(key)[0](),
    set: (key, next) => void slotOf(key)[1]((last) => next(last)),
    forget: (key) => void held.delete(key),
    keys: () => [...held.keys()],
  }
}
