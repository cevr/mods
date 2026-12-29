// The entries, notices, handles and batches in the plugin's storage: `wake:<id>`,
// `notice:<delivery>`, `handle:<id>` and `batch:<delivery>`. `layer` reads them through a plain view of the storage,
// so the laws run it over a stand-in; `fromContext` takes the view from the
// plugin context.
//
// Where it lives, in the fork: `ctx.storage` (packages/plugin/src/effect/storage.ts)
// is the global database's key-value table under a namespace made from the
// plugin id (packages/core/src/plugin/host.ts `storage`), so the entries
// outlive a restart and every directory's server reads the same ones; each
// entry names its directory, and only that directory's server arms it. Its
// get, set, remove and scan never fail; `scan` pages by `next`.
//
// What a read costs: the lists (`entries`, `ids`, `notices`, `handles`, `batches`) are asked on every session
// event, tool call and dock row, and the handles are kept until their session is deleted, so a list read from the
// storage grows with the host's history (measured in the simulated host: 28,000 key reads for one call opened and
// settled at 3,000 kept handles, each one a query of the fork's key-value table). Where the storage has `setIf`, each
// instance keeps the four kinds in memory, decoded, and reads only what changed: every write here moves the stamp
// (`stamp:changes`, written by compare-and-set: its `rev`, and the keys of its last RECENT changes), and a list reads
// the stamp (one row) and then only the keys changed since the rev it last saw. An instance that fell further behind,
// or a stamp it cannot follow, reads every key again, a page at a time; so does a list RECONCILE_MS after the last
// such read, for a writer that moves no stamp (a build from before the stamp, in a handoff). Each whole read logs one
// line with its rows, bytes and time. A storage with no `setIf` (a stand-in) is read whole each time.
import type { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Clock, Effect, Layer, Option, Schema, Semaphore } from "effect"
import { ServerRecord, WakeStore } from "../service.ts"
import { dropped, Handle, put, type State, stateOf } from "../handle.ts"
import { Batch, Entry, Notice } from "../wake.ts"

/** The plugin's storage, as the plugin context provides it. */
export interface Storage {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Schema.Json) => Effect.Effect<void>
  /** Write only over the stored `rev` (none: only into an absent key); whether it was written. The fork's `ctx.storage` has it. */
  readonly setIf?: (key: string, value: Schema.Json, rev?: number) => Effect.Effect<boolean>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (options: {
    readonly prefix: string
    readonly after?: string
    readonly limit?: number
  }) => Effect.Effect<{ readonly entries: ReadonlyArray<{ readonly key: string; readonly value?: unknown }>; readonly next?: string }>
}

export const ENTRY = "wake:"
export const NOTICE = "notice:"
export const HANDLE = "handle:"
export const BATCH = "batch:"
/** How many keys one scan asks for. */
export const PAGE = 200
/** The key every write here moves: its `rev` and the keys of its last RECENT changes. */
export const STAMP = "stamp:changes"
/** How many changes the stamp names: an instance further behind than this reads every key again. */
export const RECENT = 256
/** How long a kept copy serves before a list reads every key again (a writer that moves no stamp). */
export const RECONCILE_MS = 5 * 60_000
/** How many times a write tries to move the stamp over other writers' before it forces every copy to read again. */
const STAMP_TRIES = 8

const decodeEntry = Schema.decodeUnknownOption(Entry)
const decodeNotice = Schema.decodeUnknownOption(Notice)
const encodeEntry = Schema.encodeSync(Schema.toCodecJson(Entry))
const encodeNotice = Schema.encodeSync(Schema.toCodecJson(Notice))
const decodeHandle = Schema.decodeUnknownOption(Handle)
const encodeHandle = Schema.encodeSync(Schema.toCodecJson(Handle))
const decodeBatch = Schema.decodeUnknownOption(Batch)
const encodeBatch = Schema.encodeSync(Schema.toCodecJson(Batch))
const asText = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const Stamp = Schema.Struct({ rev: Schema.Int, recent: Schema.Array(Schema.Struct({ n: Schema.Int, key: Schema.String })) })
export type Stamp = typeof Stamp.Type
const decodeStamp = Schema.decodeUnknownOption(Stamp)
const NO_STAMP: Stamp = { rev: 0, recent: [] }

/** The stamp stored; none, or one that does not read, counts as rev 0. */
const stampIn = (stored: Option.Option<unknown>): Stamp => Option.getOrElse(Option.flatMap(stored, decodeStamp), () => NO_STAMP)
const moved = (before: Stamp, key: string): Stamp => ({ rev: before.rev + 1, recent: [...before.recent, { n: before.rev + 1, key }].slice(-RECENT) })

/** The stamp after a write of `key` over the stamp stored: what a writer of this build stores. */
export const stamped = (stored: Option.Option<unknown>, key: string): Stamp => moved(stampIn(stored), key)

/** One kind's keys, each with its stored value decoded once (none: it does not read), and the keys in order once asked. */
const rowsOf = <A>(prefix: string, decode: (stored: Option.Option<unknown>) => Option.Option<A>) => {
  const values = new Map<string, Option.Option<A>>()
  const order = { sorted: Option.none<ReadonlyArray<string>>() }
  return {
    prefix,
    clear: () => {
      values.clear()
      order.sorted = Option.none()
    },
    /** Take what `key` holds now: a value, or none once removed. */
    take: (key: string, stored: Option.Option<unknown>) => {
      if (Option.isNone(stored)) {
        if (values.delete(key)) order.sorted = Option.none()
        return
      }
      if (!values.has(key)) order.sorted = Option.none()
      values.set(key, decode(stored))
    },
    /** What `key` holds, decoded; none when it is not there or does not read. */
    value: (key: string): Option.Option<A> => Option.flatten(Option.fromUndefinedOr(values.get(key))),
    /** Every key with its decoded value, in key order. */
    rows: (): ReadonlyArray<readonly [string, Option.Option<A>]> => {
      const sorted = Option.getOrElse(order.sorted, () => [...values.keys()].sort())
      order.sorted = Option.some(sorted)
      return sorted.map((key) => [key, Option.flatten(Option.fromUndefinedOr(values.get(key)))] as const)
    },
  }
}

export const layer = (storage: Storage) =>
  Layer.effect(
    WakeStore,
    Effect.sync(() => {
      const setIf = Option.fromUndefinedOr(storage.setIf)
      const valueOf = (key: string) => Effect.map(storage.get(key), Option.fromUndefinedOr)
      /** Every key under `prefix` with its value, a page at a time; a stand-in's scan that gives no value is read by key. */
      const all = (prefix: string) =>
        Effect.gen(function* () {
          const found: Array<readonly [string, Option.Option<unknown>]> = []
          let after = Option.none<string>()
          do {
            const page = yield* storage.scan({ prefix, limit: PAGE, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }) })
            for (const entry of page.entries) {
              if ("value" in entry) found.push([entry.key, Option.fromUndefinedOr(entry.value)])
              else found.push([entry.key, yield* valueOf(entry.key)])
            }
            after = Option.fromUndefinedOr(page.next)
          } while (Option.isSome(after))
          return found
        })

      const entries = rowsOf(ENTRY, (stored) => Option.flatMap(stored, decodeEntry))
      const notices = rowsOf(NOTICE, (stored) => Option.flatMap(stored, decodeNotice))
      const handles = rowsOf(HANDLE, (stored) => Option.flatMap(stored, decodeHandle))
      const batches = rowsOf(BATCH, (stored) => Option.flatMap(stored, decodeBatch))
      const kinds = [entries, notices, handles, batches]
      /** The kept handles as the registry's state: made in one walk after a whole read, then moved on by each key taken. */
      const kept = { state: Option.none<State>() }
      const take = (key: string, stored: Option.Option<unknown>) => {
        for (const kind of kinds) if (key.startsWith(kind.prefix)) kind.take(key, stored)
        if (key.startsWith(HANDLE)) kept.state = Option.map(kept.state, (state) => Option.match(handles.value(key), { onNone: () => dropped(state, key.slice(HANDLE.length)), onSome: (handle) => put(state, handle) }))
      }
      const stateNow = () => {
        const state = Option.getOrElse(kept.state, () => stateOf(handles.rows().flatMap(([, value]) => Option.toArray(value))))
        kept.state = Option.some(state)
        return state
      }
      /** The kept copy: loaded, the stamp's rev it holds every change through, and when it was last read whole. */
      const copy = { loaded: false, rev: 0, at: 0 }
      const lock = Semaphore.makeUnsafe(1)
      const stampNow = Effect.map(Effect.suspend(() => valueOf(STAMP)), stampIn)

      /** Read every key of the four kinds again; the stamp is read first, so a write during the read is read again next time. */
      const load = (why: string) =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis
          const stamp = yield* stampNow
          const read = { rows: 0, bytes: 0 }
          for (const kind of kinds) {
            kind.clear()
            for (const [key, stored] of yield* all(kind.prefix)) {
              read.rows += 1
              read.bytes += Option.match(stored, { onNone: () => 0, onSome: (value) => asText(value).length })
              kind.take(key, stored)
            }
          }
          const at = yield* Clock.currentTimeMillis
          Object.assign(copy, { loaded: true, rev: stamp.rev, at })
          kept.state = Option.none()
          yield* Effect.logInfo(`wake store: read whole (${why}): ${read.rows} rows, ${read.bytes} bytes, ${at - started} ms`)
        })

      /** Bring the kept copy up to the stamp: by the keys changed since, or whole when it cannot follow them. */
      const caughtUp = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (!copy.loaded) return yield* load("first read")
        if (now - copy.at >= RECONCILE_MS) return yield* load("reconcile")
        const stamp = yield* stampNow
        if (stamp.rev === copy.rev) return
        const since = stamp.recent.filter((change) => change.n > copy.rev)
        const follows = stamp.rev > copy.rev && since.length === stamp.rev - copy.rev
        if (!follows) return yield* load(Option.match(Option.liftPredicate(stamp.rev, (rev) => rev < copy.rev), { onNone: () => "too far behind", onSome: () => "stamp went back" }))
        for (const key of Arr.dedupe(since.map((change) => change.key))) take(key, yield* valueOf(key))
        copy.rev = stamp.rev
      })
      const sync = lock.withPermits(1)(caughtUp)

      /** Forget the kept copy: the next list reads whole. */
      const forget = lock.withPermits(1)(Effect.sync(() => void (copy.loaded = false)))

      /** Move the stamp past a write of `key`; the kept copy takes the write, and its rev with it when no other write came between. */
      const touch = (write: NonNullable<Storage["setIf"]>, key: string, written: Option.Option<Schema.Json>) =>
        Effect.gen(function* () {
          for (let tries = 0; tries < STAMP_TRIES; tries++) {
            // Decoded once: at RECENT changes the stamp is by far the largest value a write reads.
            const stored = yield* valueOf(STAMP)
            const before = stampIn(stored)
            const next = moved(before, key)
            const wrote = yield* Option.match(stored, { onNone: () => write(STAMP, next), onSome: () => write(STAMP, next, before.rev) })
            if (!wrote) continue
            return yield* lock.withPermits(1)(
              Effect.sync(() => {
                take(key, written)
                if (copy.loaded && copy.rev === before.rev) copy.rev = next.rev
              }),
            )
          }
          // Other writers kept moving it: a rev past every copy's window makes each read every key again.
          const stamp = yield* stampNow
          yield* storage.set(STAMP, { rev: stamp.rev + RECENT + 1, recent: [] })
          yield* forget
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.andThen(forget, Effect.logWarning("wake store: the stamp was not moved; other copies read the change at their next whole read", { key, cause: String(cause) })),
          ),
        )

      /** Write `written` under `key` (none: remove it), then move the stamp. */
      const change = (key: string, written: Option.Option<Schema.Json>) =>
        Effect.andThen(
          Option.match(written, { onNone: () => storage.remove(key), onSome: (value) => storage.set(key, value) }),
          Option.match(setIf, { onNone: () => Effect.void, onSome: (write) => touch(write, key, written) }),
        )

      /** Every key of a kind with its decoded value, in key order: from the kept copy, or read whole from a storage with no `setIf`. */
      const list = <A>(kind: ReturnType<typeof rowsOf<A>>, decode: (stored: Option.Option<unknown>) => Option.Option<A>) =>
        Option.match(setIf, {
          onNone: () => Effect.map(all(kind.prefix), (found) => found.map(([key, stored]) => [key, decode(stored)] as const)),
          onSome: () => Effect.andThen(sync, Effect.sync(kind.rows)),
        })
      const readable = <A>(kind: ReturnType<typeof rowsOf<A>>, decode: (stored: Option.Option<unknown>) => Option.Option<A>) =>
        Effect.map(list(kind, decode), (found) => found.flatMap(([, value]) => Option.toArray(value)))

      const read = (id: string) => valueOf(`${ENTRY}${id}`).pipe(Effect.map((stored) => Option.getOrUndefined(Option.flatMap(stored, decodeEntry))))
      return WakeStore.of({
        ids: Effect.map(list(entries, (stored) => Option.flatMap(stored, decodeEntry)), (found) => found.map(([key]) => key.slice(ENTRY.length))),
        entries: readable(entries, (stored) => Option.flatMap(stored, decodeEntry)),
        read,
        write: (entry) => change(`${ENTRY}${entry.id}`, Option.some(encodeEntry(entry))),
        remove: (id) => change(`${ENTRY}${id}`, Option.none()),
        notices: readable(notices, (stored) => Option.flatMap(stored, decodeNotice)),
        writeNotice: (notice) => change(`${NOTICE}${notice.delivery}`, Option.some(encodeNotice(notice))),
        removeNotice: (delivery) => change(`${NOTICE}${delivery}`, Option.none()),
        handles: readable(handles, (stored) => Option.flatMap(stored, decodeHandle)),
        held: Option.match(setIf, {
          onNone: () => Effect.map(all(HANDLE), (found) => stateOf(found.flatMap(([, stored]) => Option.toArray(Option.flatMap(stored, decodeHandle))))),
          onSome: () => lock.withPermits(1)(Effect.andThen(caughtUp, Effect.sync(stateNow))),
        }),
        writeHandle: (handle) => change(`${HANDLE}${handle.id}`, Option.some(encodeHandle(handle))),
        removeHandle: (id) => change(`${HANDLE}${id}`, Option.none()),
        batches: readable(batches, (stored) => Option.flatMap(stored, decodeBatch)),
        writeBatch: (batch) => change(`${BATCH}${batch.delivery}`, Option.some(encodeBatch(batch))),
        removeBatch: (delivery) => change(`${BATCH}${delivery}`, Option.none()),
        nextEpoch: (server, location) =>
          Effect.gen(function* () {
            const key = `${EPOCH}${server}/${location}`
            const last = Option.getOrElse(Option.flatMap(yield* valueOf(key), decodeEpoch), () => 0)
            // A write that dies (a full disk, a locked database: sim/faults.ts) does not stop the plugin's start: this
            // instance still outranks every earlier one, and only the next one, at the same epoch, will not retire its calls.
            yield* storage.set(key, last + 1).pipe(Effect.catchCause((cause) => Effect.logWarning("wake: the instance's epoch was not kept", { key, cause: String(cause) })))
            return last + 1
          }),
        server: (id) => Effect.map(valueOf(`${SERVER}${id}`), Option.flatMap(decodeServer)),
        // Not kept, this server reads as a peer: nothing of it is called lost while it runs.
        writeServer: (id, record) =>
          storage.set(`${SERVER}${id}`, encodeServer(record)).pipe(Effect.catchCause((cause) => Effect.logWarning("wake: the server's record was not kept", { id, cause: String(cause) }))),
      })
    }),
  )

/** An instance's epoch in its server and location, under `epoch:<server>/<location>`. */
export const EPOCH = "epoch:"
const decodeEpoch = Schema.decodeUnknownOption(Schema.Int)

/** What a server says of itself, under `server:<server>`. */
export const SERVER = "server:"
const decodeServer = Schema.decodeUnknownOption(ServerRecord)
const encodeServer = Schema.encodeSync(ServerRecord)

/** The entries in the plugin context's storage. */
export const fromContext = (ctx: Plugin.Context) => layer(ctx.storage)
