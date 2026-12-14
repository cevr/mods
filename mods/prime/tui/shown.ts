// Which call groups are on screen, so a shell's stop notice joins only a
// group the reader can see (notice.ts `noticeHost`). At the low verbosity
// the host folds each stretch of work into one activity row, which mounts
// none of Prime's groups until opened: a notice in that stretch is counted in
// the row (notices.ts `activityWords`) and draws among its rows once it opens.
import { Option } from "effect"
import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"

/** How many of each group's header slots are mounted, by session and first call. */
const [mounted, setMounted] = createSignal<ReadonlyMap<string, number>>(new Map())

const name = (sessionID: string, key: string) => `${sessionID} ${key}`

const count = (id: string, by: number) =>
  setMounted((current) => {
    const next = new Map(current)
    const total = Option.getOrElse(Option.fromUndefinedOr(next.get(id)), () => 0) + by
    if (total > 0) next.set(id, total)
    else next.delete(id)
    return next
  })

/** Marks the group whose first call is `key` (none: no group) as on screen while the calling component lives. */
export function useGroupShown(sessionID: Accessor<string>, key: Accessor<Option.Option<string>>) {
  createEffect(() =>
    Option.map(key(), (first) => {
      const id = name(sessionID(), first)
      count(id, 1)
      onCleanup(() => count(id, -1))
    }),
  )
}

/** Whether the group whose first call is `key` is on screen in session `sessionID`. */
export function groupShown(sessionID: string, key: string): boolean {
  return mounted().has(name(sessionID, key))
}

