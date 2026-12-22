// The family read for a TUI that draws it with Solid: `read` from
// opencode/view.ts, kept in memos and shared by every view that reads it.
//
// Read bare inside a computation, `read` walks every field of every part of
// every message in the family, so a token streamed into one message re-read
// the whole family, again in each computation that reads it (the rows, the
// dock's count, the hints, the queue's marks). Through this reader:
// - each message item's reading is a memo of its own, so a token re-reads its
//   own message alone;
// - each session's transcript and `Session` are memos of their own, so a token
//   in one child rebuilds that child's `Session` and the family keeps every
//   other session's object (and its `messages` array) as it was;
// - the family of a root is one memo, shared by every computation in the
//   process that reads it, and disposed once none reads it.
import { batch, createComputed, createMemo, createRoot, createSignal, getOwner, onCleanup, untrack, type Accessor, type Signal } from "solid-js"
import { Effect, Option } from "effect"
import type { Family, Latch, Lifecycle, Message, OwnedRow, Session, Shell } from "../family.ts"
import { familyOf, message, ownedSessionOf, read, sessionOf, shellsBySession, transcript, type Reads, type Registry, type Transcript } from "../opencode/view.ts"
import { fields, is, list } from "../same.ts"
import { keptMemo } from "./kept.ts"

/**
 * `convert` kept per item: each object item gets one memo, which reads it
 * again only when a field it read changes. A memo lives as long as its item:
 * the host's store drops both together.
 */
export function perItem<T>(convert: (item: unknown) => T): (item: unknown) => T {
  const memos = new WeakMap<object, Accessor<T>>()
  return (item) => {
    if (item === null || typeof item !== "object") return convert(item)
    let memo = memos.get(item)
    if (memo === undefined) {
      // An unowned root: the memo outlives the computation that first read it.
      memo = createRoot(() => createMemo(() => convert(item)))
      memos.set(item, memo)
    }
    return memo()
  }
}

/** The family of `sessionID`, as `read` gives it, read through one cache of message readings. */
export type FamilyReader = <Location>(reads: Reads<Location>, sessionID: string, location?: Location) => Family

const sameList = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>) => a.length === b.length && a.every((value, index) => value === b[index])
const sameTranscript = (a: Transcript, b: Transcript) => a.model === b.model && sameList<Message>(a.messages, b.messages)
const NONE: ReadonlyArray<Shell> = []

const sameLatch = fields<Latch>({ hold: is(), reason: is(), opensAt: is(), recheckAt: is(), at: is(), cancelledAt: is(), failed: is() })
const sameLifecycle = fields<Lifecycle>({ kind: is(), revision: is(), at: is(), sinceReload: is(), waitingOn: is(), diagnostic: is() })

/**
 * Whether two readings of a session say the same: every field of the
 * `Session` equal, the messages the same array (the transcript memo keeps it
 * while no item changes). A host update to a field the `Session` does not
 * carry (its cost, its tokens) then keeps the family as it was, and nothing
 * that reads it runs. The comparisons are a `Fields` record, so a field added
 * to `Session`, `time`, `Latch` or `Shell` fails typecheck here until it is
 * compared too.
 */
export const sameSession = fields<Session>({
  id: is(),
  parentID: is(),
  title: is(),
  agent: is(),
  model: is(),
  outcome: is(),
  shellsRead: is(),
  time: fields<Session["time"]>({ created: is(), busy: is(), idle: is(), updated: is() }),
  running: is(),
  wakePending: is(),
  execution: (a, b) => a === b || Boolean(a && b && a.kind === b.kind && a.at === b.at),
  lifecycle: (a, b) => a === b || Boolean(a && b && sameLifecycle(a, b)),
  shells: list(fields<Shell>({ id: is(), command: is(), description: is() })),
  // Absent from both, or present in both and the same.
  latch: (a, b) => a === b || Boolean(a && b && sameLatch(a, b)),
  permissions: list(is()),
  questions: list(is()),
  messages: is(),
})

type Kept<T> = { readonly value: Accessor<T>; readonly dispose: () => void }
export type FollowRows = (
  reads: Reads,
  children: ReadonlyArray<string>,
  publish: (rows: ReadonlyArray<OwnedRow>) => void,
) => () => void
type SessionReader = (id: string, words: Transcript) => Session
type Location = Parameters<Reads["shell"]["list"]>[0]
type Source = (
  reads: Reads, root: string, location: Location, ids: Accessor<ReadonlyArray<string>>,
) => SessionReader

/** One session's memos: its transcript, read again only when one of its items changes, and its `Session`. */
function keepSession(
  reads: Reads<unknown>,
  id: string,
  convert: (item: unknown) => Message | undefined,
  session: SessionReader,
): Kept<Session> {
  return createRoot((dispose) => {
    const told = createMemo(() => transcript(reads.session.message.list(id), convert), undefined, { equals: sameTranscript })
    const value = keptMemo(() => session(id, told()), sameSession)
    return { value, dispose }
  })
}

/** `root`'s family as one memo over a memo per session; `dispose` ends them all. */
function keepFamily(reads: Reads<unknown>, root: string, location: unknown, convert: (item: unknown) => Message | undefined, source: Source): Kept<Family> {
  return createRoot((disposeRoot) => {
    const ids = createMemo(() => familyOf(reads, root), undefined, { equals: sameList })
    const session = source(reads, root, location, ids)
    const sessions = new Map<string, Kept<Session>>()
    const value = createMemo((): Family => {
      const wanted = ids()
      const present = new Set(wanted)
      for (const [id, kept] of sessions)
        if (!present.has(id)) {
          kept.dispose()
          sessions.delete(id)
        }
      return {
        root,
        sessions: wanted.map((id) => {
          let kept = sessions.get(id)
          if (kept === undefined) {
            kept = keepSession(reads, id, convert, session)
            sessions.set(id, kept)
          }
          return kept.value()
        }),
      }
    })
    const dispose = () => {
      for (const kept of sessions.values()) kept.dispose()
      sessions.clear()
      disposeRoot()
    }
    return { value, dispose }
  })
}

type Entry = Kept<Family> & { users: number }

/**
 * A family reader over its own caches. Read inside a computation, a family is
 * kept per host data, root and location while any computation reads it; read
 * outside one, it is read once, through the message cache alone.
 */
function cachedReader(source: Source, bare: (reads: Reads, root: string, location: Location, convert: typeof message) => Family): FamilyReader {
  const convert = perItem(message)
  const families = new WeakMap<object, Map<string, Entry>>()
  return (reads, sessionID, location) => {
    const root = reads.session.root(sessionID)
    if (getOwner() === null) return bare(reads, root, location, convert)
    let byKey = families.get(reads)
    if (byKey === undefined) {
      byKey = new Map()
      families.set(reads, byKey)
    }
    const kept = byKey
    const key = location === undefined ? root : `${root}\n${JSON.stringify(location)}`
    let entry = kept.get(key)
    if (entry === undefined) {
      entry = { ...keepFamily(reads, root, location, convert, source), users: 0 }
      kept.set(key, entry)
    }
    const used = entry
    used.users++
    // A computation that runs again lets go and takes it again in the same tick; dispose only once none took it back.
    onCleanup(() => {
      used.users--
      if (used.users === 0)
        queueMicrotask(() => {
          if (used.users !== 0 || kept.get(key) !== used) return
          kept.delete(key)
          used.dispose()
        })
    })
    return used.value()
  }
}

/** An owner's answer and the shells the registry listed for its child when the answer first arrived. */
type Answered = { readonly row: OwnedRow; readonly listed: ReadonlyArray<Shell> }
const sameAnswer = (a: Option.Option<Answered>, b: Option.Option<Answered>) =>
  Option.match(a, { onNone: () => Option.isNone(b), onSome: (was) => Option.exists(b, (now) => was === now) })

export const readerWithOwner = (follow: FollowRows): FamilyReader => cachedReader((reads, root, location, ids) => {
  // A signal per child: an answer for one child runs that child's session again and no other's.
  const slots = new Map<string, Signal<Option.Option<Answered>>>()
  const slotOf = (id: string) =>
    Option.getOrElse(Option.fromUndefinedOr(slots.get(id)), () => {
      const slot = createSignal<Option.Option<Answered>>(Option.none(), { equals: sameAnswer })
      slots.set(id, slot)
      return slot
    })
  const registry = registryOf(reads, location)
  const native = nativeSource(reads, registry)
  // Each answer keeps the registry as it stood when it first arrived; a republished answer (its revision the same)
  // keeps what its first arrival saw.
  const answered = (held: Option.Option<Answered>, row: OwnedRow): Answered =>
    Option.getOrElse(
      Option.filter(held, (kept) => kept.row.lifecycle?.revision === row.lifecycle?.revision),
      () => ({ row, listed: untrack(() => registry(row.child).shells) }),
    )
  /** Shows `rows` as the owner's whole answer: a child it does not name has none. */
  const publish = (rows: ReadonlyArray<OwnedRow>) =>
    batch(() => {
      const named = new Set(rows.map((row) => row.child))
      for (const [id, [, setAnswer]] of slots) if (!named.has(id)) setAnswer(Option.none())
      for (const row of rows) slotOf(row.child)[1]((held) => Option.some(answered(held, row)))
    })
  createComputed(() => {
    const children = ids().filter((id) => id !== root)
    publish([])
    if (children.length === 0) return
    onCleanup(follow(reads, children, publish))
  })
  return (id, told) => Option.match(slotOf(id)[0](), {
    onNone: () => native(id, told),
    onSome: ({ row, listed }) => ownedSessionOf(id, told, reads.session.get(id), row, standing(registry(id), listed)),
  })
}, read)

/**
 * The registry an owner's answer is judged by: the shells it lists now, and those it listed when the answer arrived.
 * A shell that leaves the registry after the answer is the answer's until a newer one replaces it (the answer shown
 * stays through a refetch); one missing then and now is gone, once the registry is read.
 */
const standing = (now: Registry, listed: ReadonlyArray<Shell>): Registry => ({
  shells: [...now.shells, ...listed.filter((shell) => !now.shells.some((current) => current.id === shell.id))],
  read: now.read,
})

/**
 * The registry's running shells by session, read once for the native rows and the owned ones alike, and `read` once
 * the host has answered a read of it (`shell.sync`, which the host's data answers at once when it already holds
 * the registry). Reads with no `sync`, or a read that fails, leave it unread: an unread list is no answer.
 */
const registryOf = (reads: Reads, location: Location): ((id: string) => Registry) => {
  const [read, setRead] = createSignal(false)
  const sync = reads.shell.sync
  if (sync) Effect.runFork(Effect.tryPromise(() => sync.call(reads.shell, location)).pipe(Effect.tap(() => Effect.sync(() => setRead(true))), Effect.ignore))
  const shells = createMemo(() => shellsBySession(reads.shell.list(location)))
  return (id) => ({ shells: shells().get(id) || NONE, read: read() })
}

const nativeSource = (reads: Reads, registry: (id: string) => Registry): SessionReader => {
  return (id, told) => sessionOf(reads, id, registry(id), told)
}
const shared = cachedReader((reads, _root, location) => nativeSource(reads, registryOf(reads, location)), read)

/**
 * Host snapshot without an owner. The owner reader uses this same source while
 * no owner answer is available, and doesn't join its facts into owner rows.
 */
export function familyReader(): FamilyReader {
  return shared
}
