// A family's answers kept from one change to the next: who works, and each
// subagent's row. A change to one session is worked out from that session, the
// ones above it whose work it decides and the ones whose start its messages
// hold, however many others the family has. A session that starts, leaves or
// moves works the whole family out again (`subagents`, `worksNow`), and every
// answer is the one those give for the family as it stands
// (solid/kept-family.test.ts, over generated histories).
import type { Family, Message, Session } from "./family.ts"
import { launchesChanged, order, rowIn, sameRow, startIn, type Around, type Row } from "./subagent-row.ts"
import { activityOf, worksNow, type Works } from "./works.ts"

const NONE: ReadonlyArray<never> = []

/** A family's rows as they stand: reads of the newest, not a copy. */
export interface RowsNow {
  /** Every subagent's row, whatever its state, in the order they started; it reads them all. */
  readonly list: () => ReadonlyArray<Row>
  readonly get: ReadonlyMap<string, Row>["get"]
  /** How a session works now, nothing while it does not. */
  readonly works: ReadonlyMap<string, Works>["get"]
  /** Whether the root's messages read hold the start of `child` with its step. */
  readonly loaded: (child: string) => boolean
}

/**
 * One change to a family's rows. `replaced` names the subagents whose row or start is another, absent when rows
 * came, left or moved. Each change leads to the next, so a reader walks from the one it last saw (`changedSince`), and one
 * that every reader has passed is held by nothing.
 */
export type Change = { readonly rows: RowsNow; readonly replaced?: ReadonlyArray<string>; next?: Change }

/** What changed after a reader's last look: `every` row, for all it knows, or those of `ids` alone. */
export type Since = { readonly every: boolean; readonly ids: ReadonlySet<string> }

/** The subagents whose rows changed after `last`, up to `now`. */
export function changedSince(last: Change, now: Change): Since {
  const ids = new Set<string>()
  let at = last
  while (at !== now) {
    if (!at.next?.replaced) return { every: true, ids }
    at = at.next
    for (const id of at.replaced ?? NONE) ids.add(id)
  }
  return { every: false, ids }
}

export interface KeptFamily {
  /** Takes the family's sessions in the host's order, and those that are new or another object since the last take. */
  readonly take: (ids: ReadonlyArray<string>, changed: ReadonlyMap<string, Session>) => void
  /** The family as a value; it reads every session. */
  readonly family: () => Family
  /** The subagents that work now, in the family's order: the same list while the same ones do. */
  readonly working: () => ReadonlyArray<string>
  /** The newest change to the rows. */
  readonly change: () => Change
}

/** Whether some session is its own ancestor: who works then has no order to be worked out in. */
const loops = (sessions: ReadonlyMap<string, Session>): boolean => {
  const clear = new Set<string>()
  for (const start of sessions.keys()) {
    const path = new Set<string>()
    let at = sessions.get(start)
    while (at && !clear.has(at.id)) {
      if (path.has(at.id)) return true
      path.add(at.id)
      at = sessions.get(at.parentID ?? "")
    }
    for (const id of path) clear.add(id)
  }
  return false
}

export function keptFamily(root: string): KeptFamily {
  let ids: ReadonlyArray<string> = NONE
  let looped = false
  let working: ReadonlyArray<string> = NONE
  const sessions = new Map<string, Session>()
  /** Each session's place in the family's order. */
  const places = new Map<string, number>()
  const works = new Map<string, Works>()
  /** The sessions under each one that work now. */
  const busy = new Map<string, Set<string>>()
  const depths = new Map<string, number>()
  /** The rows, in the order the subagents started. */
  const rows = new Map<string, Row>()

  const placeOf = (id: string) => places.get(id) ?? 0
  const inOrder = (some: Iterable<string>) => [...some].sort((a, b) => placeOf(a) - placeOf(b))
  const messagesOf = (id: string): ReadonlyArray<Message> => sessions.get(id)?.messages ?? NONE
  const around: Around = {
    works: (id) => works.get(id),
    atWork: (id) => inOrder(busy.get(id) ?? NONE).flatMap((child) => sessions.get(child) ?? []),
    messages: messagesOf,
  }
  const now: RowsNow = {
    list: () => [...rows.values()],
    get: (id) => rows.get(id),
    works: (id) => works.get(id),
    loaded: (child) => startIn(messagesOf(root), child),
  }
  let change: Change = { rows: now }
  const tell = (next: Change) => {
    change.next = next
    change = next
  }

  const family = (): Family => ({ root, sessions: ids.flatMap((id) => sessions.get(id) ?? []) })
  const setWorks = (id: string, activity?: Works) => {
    if (!activity) works.delete(id)
    else works.set(id, activity)
    const parent = sessions.get(id)?.parentID
    if (!parent) return
    const under = busy.get(parent) ?? new Set<string>()
    if (!activity) under.delete(id)
    else under.add(id)
    if (under.size === 0) busy.delete(parent)
    else busy.set(parent, under)
  }
  /** Whether a subagent took up or ended its work since `list`. */
  let turned = false
  const list = () => {
    turned = false
    working = inOrder([...works.keys()].filter((id) => id !== root))
  }

  const whole = () => {
    for (const kept of [places, works, busy, depths, rows]) kept.clear()
    ids.forEach((id, at) => places.set(id, at))
    for (const id of sessions.keys()) if (!places.has(id)) sessions.delete(id)
    looped = loops(sessions)
    const stands = family()
    const activity = worksNow(stands)
    for (const id of ids) setWorks(id, activity(id))
    list()
    for (const placed of order(stands, root)) {
      depths.set(placed.session.id, placed.depth)
      rows.set(placed.session.id, rowIn(around, placed))
    }
    tell({ rows: now })
  }

  /** Works `id` out again, then what it decides above it; every session whose answer or whose child's changed is touched. */
  const rework = (id: string, touched: Set<string>) => {
    const session = sessions.get(id)
    if (!session) return
    const was = works.get(id)
    const next = activityOf(session, () => busy.has(id))
    if (next === was) return
    setWorks(id, next)
    touched.add(id)
    if (Boolean(next) === Boolean(was)) return
    turned = turned || id !== root
    if (!session.parentID) return
    touched.add(session.parentID)
    rework(session.parentID, touched)
  }

  const some = (changed: ReadonlyMap<string, readonly [was: Session, next: Session]>) => {
    const touched = new Set<string>()
    const started = new Set<string>()
    for (const [id, [was, next]] of changed) {
      touched.add(id)
      // A row that waits on this one says its title.
      if (was.title !== next.title && next.parentID) touched.add(next.parentID)
      // A row reads its start from its parent, and `loaded` from the root.
      for (const child of launchesChanged(was.messages, next.messages))
        if (id === root || sessions.get(child)?.parentID === id) started.add(child)
    }
    for (const id of changed.keys()) rework(id, touched)
    if (turned) list()
    const replaced = new Set([...started].filter((id) => rows.has(id)))
    for (const id of new Set([...touched, ...started])) {
      const session = sessions.get(id)
      const depth = depths.get(id) ?? 0
      if (!session || !depths.has(id)) continue
      const row = rowIn(around, { session, depth })
      const last = rows.get(id)
      if (last && sameRow(last, row)) continue
      rows.set(id, row)
      replaced.add(id)
    }
    if (replaced.size > 0) tell({ rows: now, replaced: [...replaced] })
  }

  return {
    take: (next, changed) => {
      const moved = next !== ids
      ids = next
      const pairs = new Map<string, readonly [Session, Session]>()
      let placed = !moved && !looped
      for (const [id, session] of changed) {
        const was = sessions.get(id)
        sessions.set(id, session)
        // One made under another parent or at another time takes another place.
        if (!was || was.parentID !== session.parentID || was.time.created !== session.time.created) placed = false
        else pairs.set(id, [was, session])
      }
      if (placed) some(pairs)
      else whole()
    },
    family,
    working: () => working,
    change: () => change,
  }
}
