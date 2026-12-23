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
// - what those sessions give together (who works, the rows) is kept from one
//   change to the next (kept-family.ts), so that token walks no other session;
// - the family of a root is kept once, shared by every computation in the
//   process that reads it, and disposed once none reads it.
import { batch, createComputed, createMemo, createRoot, createSignal, getOwner, onCleanup, untrack, type Accessor } from "solid-js"
import { Effect, Option } from "effect"
import type { Family, Latch, Lifecycle, Message, OwnedRow, Session, Shell } from "../family.ts"
import { familyOf, message, ownedSessionOf, read, sessionOf, shellsBySession, transcript, type Reads, type Registry, type Transcript } from "../opencode/view.ts"
import { keptFamily, type Change } from "../kept-family.ts"
import { fields, is, list } from "../same.ts"
import { keptMemo } from "./kept.ts"
import { slots } from "./slots.ts"

/** `createRoot` owned by no computation: what it makes lives until disposed, and holds no computation that read it first. */
const detached = <T>(make: (dispose: () => void) => T): T => createRoot(make, null)

/**
 * `compute` kept per item: each item gets one memo, which computes again only when a field it read changes, and gives
 * its last value back while `same` holds. A memo lives as long as its item: the host's store drops both together. An
 * item no store holds is computed once, so it must not change in place.
 */
export function keptPer<K extends object, T>(compute: (item: K) => T, same: (last: T, next: T) => boolean): (item: K) => T {
  const memos = new WeakMap<K, Accessor<T>>()
  // An unowned root: the memo outlives the computation that first read it.
  // Nor does it hold that computation, which ends long before the item does.
  const make = (item: K) => {
    const memo = detached(() => keptMemo(() => compute(item), same))
    memos.set(item, memo)
    return memo
  }
  return (item) => Option.getOrElse(Option.fromUndefinedOr(memos.get(item)), () => make(item))()
}

/** `convert` kept per object item (`keptPer`); any other item is converted when asked. */
export function perItem<T>(convert: (item: unknown) => T): (item: unknown) => T {
  const kept = keptPer<object, T>(convert, Object.is)
  return (item) => {
    if (item === null || typeof item !== "object") return convert(item)
    return kept(item)
  }
}

/**
 * The family of `sessionID`, as `read` gives it, read through one cache of message readings. Called, it gives the
 * family as a value, another one at each change of any session; `follow` gives its parts, for a view that draws them.
 */
export type FamilyReader = {
  <Location>(reads: Reads<Location>, sessionID: string, location?: Location): Family
  readonly follow: <Location>(reads: Reads<Location>, sessionID: string, location?: Location) => LiveFamily
}

const sameList = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>) => a.length === b.length && a.every((value, index) => value === b[index])
const sameTranscript = (a: Transcript, b: Transcript) => a.model === b.model && sameList<Message>(a.messages, b.messages)
const NONE: ReadonlyArray<Shell> = []

const sameShells = list(fields<Shell>({ id: is(), command: is(), description: is() }))
const sameLatch = fields<Latch>({ hold: is(), reason: is(), reasonCode: is(), opensAt: is(), recheckAt: is(), at: is(), cancelledAt: is(), failed: is() })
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
  shells: sameShells,
  // Absent from both, or present in both and the same.
  latch: (a, b) => a === b || Boolean(a && b && sameLatch(a, b)),
  permissions: list(is()),
  questions: list(is()),
  messages: is(),
})

/** A message as the family reads it, of one item of the host's data. */
type Convert = typeof message

/** A value and what ends it. */
type Kept<T> = { readonly value: T; readonly dispose: () => void }
/** Shows an owner's whole answer, where a child it does not name has none; or a `part` of it, some children's newer rows. */
export type PublishRows = (rows: ReadonlyArray<OwnedRow>, part?: boolean) => void
export type FollowRows = (
  reads: Reads,
  children: ReadonlyArray<string>,
  publish: PublishRows,
) => () => void
type SessionReader = (id: string, words: Transcript) => Session
type Location = Parameters<Reads["shell"]["list"]>[0]
/** Where a family's sessions are read from, and what it holds for one let go once the session leaves. */
type SessionSource = { readonly session: SessionReader; readonly forget: (id: string) => void }
type Source = (
  reads: Reads, root: string, location: Location, ids: Accessor<ReadonlyArray<string>>,
) => SessionSource

/**
 * A family as the computations that read it share it. Each part runs what reads it only when that part changes, and
 * one session's change costs that session's reading and what it decides (kept-family.ts), not a walk over the family.
 */
export interface LiveFamily {
  readonly root: string
  /** The subagents that work now, in the family's order: the same list while the same ones do. */
  readonly working: Accessor<ReadonlyArray<string>>
  /** The newest change to the subagents' rows, and through it the rows. */
  readonly rows: Accessor<Change>
}

/**
 * `make`'s value while any computation reads it: made at the first read, ended once none holds it. A computation that
 * runs again lets go and takes it again in the same tick, so it ends only once none took it back.
 */
function whileRead<T>(make: () => Kept<T>, ended: () => void = () => {}): () => T {
  let users = 0
  let held: Option.Option<Kept<T>> = Option.none()
  return () => {
    const kept = Option.getOrElse(held, make)
    held = Option.some(kept)
    users++
    onCleanup(() => {
      users--
      if (users > 0) return
      queueMicrotask(() => {
        if (users > 0 || !Option.exists(held, (each) => each === kept)) return
        held = Option.none()
        ended()
        kept.dispose()
      })
    })
    return kept.value
  }
}

/**
 * One session's computations: its transcript, read again only when one of its items changes, and its `Session`, handed
 * to `tell` when it says something new.
 */
function followSession(
  reads: Reads<unknown>,
  id: string,
  convert: Convert,
  session: SessionReader,
  tell: (session: Session) => void,
): () => void {
  return detached((dispose) => {
    const told = createMemo(() => transcript(reads.session.message.list(id), convert), undefined, { equals: sameTranscript })
    const value = keptMemo(() => session(id, told()), sameSession)
    createComputed(() => tell(value()))
    return dispose
  })
}

type Shared = { readonly live: LiveFamily; readonly whole: () => Accessor<Family> }

/** `root`'s family kept over the computations of each session; `dispose` ends them all. */
function keepFamily(reads: Reads<unknown>, root: string, location: unknown, convert: Convert, source: Source): Kept<Shared> {
  // Owned by no computation: the first view that read the family does not stay for the others.
  return detached((disposeRoot) => {
    // A plain copy: the host's own list is a store, and each later read of it would subscribe to every place in it.
    const ids = createMemo((): ReadonlyArray<string> => [...familyOf(reads, root)], undefined, { equals: sameList })
    const from = source(reads, root, location, ids)
    const family = keptFamily(root)
    const followed = new Map<string, () => void>()
    const changed = new Map<string, Session>()
    const [told, tell] = createSignal(0, { equals: false })
    createComputed(() => {
      const wanted = ids()
      untrack(() => {
        const present = new Set(wanted)
        for (const [id, dispose] of followed)
          if (!present.has(id)) {
            dispose()
            followed.delete(id)
            changed.delete(id)
            from.forget(id)
          }
        for (const id of wanted)
          if (!followed.has(id))
            followed.set(id, followSession(reads, id, convert, from.session, (session) => {
              changed.set(id, session)
              tell(0)
            }))
      })
    })
    // Every session told of in one update is taken together: each is told before what it told runs.
    const [taken, take] = createSignal(0, { equals: false })
    const [working, setWorking] = createSignal(family.working())
    const [rows, setRows] = createSignal(family.change())
    createComputed(() => {
      told()
      const wanted = ids()
      batch(() => {
        family.take(wanted, changed)
        changed.clear()
        setWorking(family.working)
        setRows(family.change)
        take(0)
      })
    })
    const whole = whileRead(() =>
      detached((dispose) => {
        const value = createMemo(() => {
          taken()
          return family.family()
        })
        return { value, dispose }
      }),
    )
    const dispose = () => {
      for (const end of followed.values()) end()
      followed.clear()
      disposeRoot()
    }
    return { value: { live: { root, working, rows }, whole }, dispose }
  })
}

/** The family `read` gives, as `LiveFamily`, for a read outside a computation: it does not change. */
const still = (family: Family): LiveFamily => {
  const kept = keptFamily(family.root)
  kept.take(family.sessions.map((session) => session.id), new Map(family.sessions.map((session) => [session.id, session])))
  return { root: family.root, working: kept.working, rows: kept.change }
}

/**
 * A family reader over its own caches. Read inside a computation, a family is
 * kept per host data, root and location while any computation reads it; read
 * outside one, it is read once, through the message cache alone.
 */
function cachedReader(source: Source, bare: (reads: Reads, root: string, location: Location, convert: typeof message) => Family): FamilyReader {
  const convert = perItem(message)
  const families = new WeakMap<object, Map<string, () => Shared>>()
  const shared = (reads: Reads, root: string, location: Location): Shared => {
    const byKey = Option.getOrElse(Option.fromUndefinedOr(families.get(reads)), () => new Map<string, () => Shared>())
    families.set(reads, byKey)
    const key = location === undefined ? root : `${root}\n${JSON.stringify(location)}`
    const held = Option.getOrElse(Option.fromUndefinedOr(byKey.get(key)), () => whileRead(() => keepFamily(reads, root, location, convert, source), () => byKey.delete(key)))
    byKey.set(key, held)
    return held()
  }
  const whole = <L>(reads: Reads<L>, sessionID: string, location?: L): Family => {
    const root = reads.session.root(sessionID)
    if (getOwner() === null) return bare(reads, root, location, convert)
    return shared(reads, root, location).whole()()
  }
  const follow = <L>(reads: Reads<L>, sessionID: string, location?: L): LiveFamily => {
    const root = reads.session.root(sessionID)
    if (getOwner() === null) return still(bare(reads, root, location, convert))
    return shared(reads, root, location).live
  }
  return Object.assign(whole, { follow })
}

/** An owner's answer and the shells the registry listed for its child when the answer first arrived. */
type Answered = { readonly row: OwnedRow; readonly listed: ReadonlyArray<Shell> }
const sameAnswer = (a: Option.Option<Answered>, b: Option.Option<Answered>) =>
  Option.match(a, { onNone: () => Option.isNone(b), onSome: (was) => Option.exists(b, (now) => was === now) })

export const readerWithOwner = (follow: FollowRows): FamilyReader => cachedReader((reads, root, location, ids) => {
  // A slot per child: an answer for one child runs that child's session again and no other's.
  const answers = slots<Option.Option<Answered>>(Option.none(), sameAnswer)
  const registry = registryOf(reads, location)
  const native = nativeSource(reads, registry)
  // Each answer keeps the registry as it stood when it first arrived; a republished answer (its revision the same)
  // keeps what its first arrival saw.
  const answered = (held: Option.Option<Answered>, row: OwnedRow): Answered =>
    Option.getOrElse(
      Option.filter(held, (kept) => kept.row.lifecycle?.revision === row.lifecycle?.revision),
      () => ({ row, listed: untrack(() => registry.of(row.child).shells) }),
    )
  const publish: PublishRows = (rows, part = false) =>
    batch(() => {
      if (!part) {
        const named = new Set(rows.map((row) => row.child))
        for (const id of answers.keys()) if (!named.has(id)) answers.set(id, () => Option.none())
      }
      for (const row of rows) answers.set(row.child, (held) => Option.some(answered(held, row)))
    })
  createComputed(() => {
    const children = ids().filter((id) => id !== root)
    publish([])
    if (children.length === 0) return
    onCleanup(follow(reads, children, publish))
  })
  return {
    session: (id, told) => Option.match(answers.read(id), {
      onNone: () => native.session(id, told),
      onSome: ({ row, listed }) => ownedSessionOf(id, told, reads.session.get(id), row, standing(registry.of(id), listed)),
    }),
    forget: (id) => {
      answers.forget(id)
      native.forget(id)
    },
  }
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

type Registries = { readonly of: (id: string) => Registry; readonly forget: (id: string) => void }

/**
 * The registry's running shells by session, for the native rows and the owned ones alike, and `read` once the host has
 * answered a read of it (`shell.sync`, which the host's data answers at once when it already holds the registry).
 * Reads with no `sync`, or a read that fails, leave it unread: an unread list is no answer. A change to the registry
 * runs only the sessions whose shells it changed.
 */
const registryOf = (reads: Reads, location: Location): Registries => {
  const [read, setRead] = createSignal(false)
  const sync = reads.shell.sync
  if (sync) Effect.runFork(Effect.tryPromise(() => sync.call(reads.shell, location)).pipe(Effect.tap(() => Effect.sync(() => setRead(true))), Effect.ignore))
  const shells = slots<ReadonlyArray<Shell>>(NONE, sameShells)
  createComputed((was: ReadonlyMap<string, ReadonlyArray<Shell>>) => {
    const now = shellsBySession(reads.shell.list(location))
    batch(() => {
      for (const id of was.keys()) if (!now.has(id)) shells.set(id, () => NONE)
      for (const [id, listed] of now) shells.set(id, () => listed)
    })
    return now
  }, new Map<string, ReadonlyArray<Shell>>())
  return { of: (id) => ({ shells: shells.read(id), read: read() }), forget: shells.forget }
}

const nativeSource = (reads: Reads, registry: Registries): SessionSource => ({
  session: (id, told) => sessionOf(reads, id, registry.of(id), told),
  forget: registry.forget,
})
const shared = cachedReader((reads, _root, location) => nativeSource(reads, registryOf(reads, location)), read)

/**
 * Host snapshot without an owner. The owner reader uses this same source while
 * no owner answer is available, and doesn't join its facts into owner rows.
 */
export function familyReader(): FamilyReader {
  return shared
}
