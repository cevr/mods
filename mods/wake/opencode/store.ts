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
// storage grows with the host's history (a server measured at 99% of a core, its key-value reads the top frame). Where
// the storage has `setIf`, each instance keeps the four kinds in memory and reads only what changed: every write here
// moves the stamp (`stamp:changes`, written by compare-and-set: its `rev`, and the keys of its last RECENT changes),
// and a list reads the stamp (one row) and then only the keys changed since the rev it last saw. An instance that fell
// further behind, or a stamp it cannot follow, reads every key again, a page at a time; so does a list RECONCILE_MS
// after the last such read, for a writer that moves no stamp (a build from before the stamp, in a handoff). Each whole
// read logs one line with its rows, bytes and time. A storage with no `setIf` (a stand-in) is read whole each time.
import type { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Clock, Effect, Layer, Option, Schema, Semaphore } from "effect"
import { WakeStore } from "../service.ts"
import { Handle } from "../handle.ts"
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

const KINDS = [ENTRY, NOTICE, HANDLE, BATCH] as const
type Kind = (typeof KINDS)[number]

const decodeEntry = Schema.decodeUnknownOption(Entry)
const decodeNotice = Schema.decodeUnknownOption(Notice)
const encodeEntry = Schema.encodeSync(Schema.toCodecJson(Entry))
const encodeNotice = Schema.encodeSync(Schema.toCodecJson(Notice))
const decodeHandle = Schema.decodeUnknownOption(Handle)
const encodeHandle = Schema.encodeSync(Schema.toCodecJson(Handle))
const decodeBatch = Schema.decodeUnknownOption(Batch)
const encodeBatch = Schema.encodeSync(Schema.toCodecJson(Batch))

const Stamp = Schema.Struct({ rev: Schema.Int, recent: Schema.Array(Schema.Struct({ n: Schema.Int, key: Schema.String })) })
type Stamp = typeof Stamp.Type
const decodeStamp = Schema.decodeUnknownOption(Stamp)
const NO_STAMP: Stamp = { rev: 0, recent: [] }

/** The stamp after a write of `key` over `stamp` (as stored; none or unreadable counts as rev 0): what a writer of this build stores. */
export const stamped = (stamp: unknown, key: string): Stamp => {
  const before = Option.getOrElse(decodeStamp(stamp), () => NO_STAMP)
  return { rev: before.rev + 1, recent: [...before.recent, { n: before.rev + 1, key }].slice(-RECENT) }
}

const kindOf = (key: string): Option.Option<Kind> => Arr.findFirst(KINDS, (kind) => key.startsWith(kind))

/** One kind's keys, each with its stored value as read, and the keys in order once asked. */
interface Rows {
  readonly values: Map<string, unknown>
  /** Each value decoded, once asked, until it changes. */
  readonly decoded: Map<string, Option.Option<unknown>>
  sorted: Option.Option<ReadonlyArray<string>>
}

export const layer = (storage: Storage) =>
  Layer.effect(
    WakeStore,
    Effect.sync(() => {
      /** Every key under `prefix` with its value, a page at a time; a stand-in's scan that gives no value is read by key. */
      const all = (prefix: string) =>
        Effect.gen(function* () {
          const found: Array<{ readonly key: string; readonly value: unknown }> = []
          let after: string | undefined
          do {
            const page = yield* storage.scan({ prefix, ...(after === undefined ? {} : { after }), limit: PAGE })
            for (const entry of page.entries) found.push({ key: entry.key, value: "value" in entry ? entry.value : yield* storage.get(entry.key) })
            after = page.next
          } while (after !== undefined)
          return found
        })

      const kept = new Map<Kind, Rows>(KINDS.map((kind) => [kind, { values: new Map(), decoded: new Map(), sorted: Option.none() }]))
      const rowsOf = (kind: Kind) => kept.get(kind)!
      const put = (key: string, value: unknown) =>
        Option.match(kindOf(key), {
          onNone: () => {},
          onSome: (kind) => {
            const rows = rowsOf(kind)
            rows.decoded.delete(key)
            if (value === undefined) {
              if (rows.values.delete(key)) rows.sorted = Option.none()
              return
            }
            if (!rows.values.has(key)) rows.sorted = Option.none()
            rows.values.set(key, value)
          },
        })
      /** The kept copy: loaded, the stamp's rev it holds every change through, and when it was last read whole. */
      const copy = { loaded: false, rev: 0, at: 0 }
      const lock = Semaphore.makeUnsafe(1)

      const stampNow = Effect.map(Effect.suspend(() => storage.get(STAMP)), (value) => Option.getOrElse(decodeStamp(value), () => NO_STAMP))

      /** Read every key of the four kinds again; the stamp is read first, so a write during the read is read again next time. */
      const load = (why: string) =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis
          const stamp = yield* stampNow
          const read = { rows: 0, bytes: 0 }
          for (const kind of KINDS) {
            const rows = rowsOf(kind)
            rows.values.clear()
            rows.decoded.clear()
            rows.sorted = Option.none()
            for (const { key, value } of yield* all(kind)) {
              read.rows += 1
              read.bytes += JSON.stringify(value ?? null).length
              rows.values.set(key, value)
            }
          }
          const at = yield* Clock.currentTimeMillis
          Object.assign(copy, { loaded: true, rev: stamp.rev, at })
          yield* Effect.logInfo(`wake store: read whole (${why}): ${read.rows} rows, ${read.bytes} bytes, ${at - started} ms`)
        })

      /** Bring the kept copy up to the stamp: by the keys changed since, or whole when it cannot follow them. */
      const sync = lock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if (!copy.loaded) return yield* load("first read")
          if (now - copy.at >= RECONCILE_MS) return yield* load("reconcile")
          const stamp = yield* stampNow
          if (stamp.rev === copy.rev) return
          const since = stamp.recent.filter((change) => change.n > copy.rev)
          const follows = stamp.rev > copy.rev && since.length === stamp.rev - copy.rev
          if (!follows) return yield* load(stamp.rev < copy.rev ? "stamp went back" : "too far behind")
          for (const key of Arr.dedupe(since.map((change) => change.key))) put(key, yield* storage.get(key))
          copy.rev = stamp.rev
        }),
      )

      /** Move the stamp past a write of `key`; the kept copy takes the write, and its rev with it when no other write came between. */
      const touch = (setIf: NonNullable<Storage["setIf"]>, key: string, value: unknown) =>
        Effect.gen(function* () {
          for (let tries = 0; tries < STAMP_TRIES; tries++) {
            const stored = yield* Effect.suspend(() => storage.get(STAMP))
            const stamp = Option.getOrElse(decodeStamp(stored), () => NO_STAMP)
            const next = stamped(stored, key)
            const written = yield* setIf(STAMP, next, stored === undefined ? undefined : stamp.rev)
            if (!written) continue
            yield* lock.withPermits(1)(
              Effect.sync(() => {
                put(key, value)
                if (copy.loaded && copy.rev === stamp.rev) copy.rev = next.rev
              }),
            )
            return
          }
          // Other writers kept moving it: a rev past every copy's window makes each read every key again.
          const stamp = yield* stampNow
          yield* storage.set(STAMP, { rev: stamp.rev + RECENT + 1, recent: [] })
          yield* lock.withPermits(1)(Effect.sync(() => void (copy.loaded = false)))
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.andThen(
              lock.withPermits(1)(Effect.sync(() => void (copy.loaded = false))),
              Effect.logWarning("wake store: the stamp was not moved; other copies read the change at their next whole read", { key, cause: String(cause) }),
            ),
          ),
        )

      /** Write `value` (undefined: remove) under `key`, then move the stamp. */
      const change = (key: string, value: Schema.Json | undefined) =>
        Effect.andThen(
          value === undefined ? storage.remove(key) : storage.set(key, value),
          Option.match(Option.fromUndefinedOr(storage.setIf), { onNone: () => Effect.void, onSome: (setIf) => touch(setIf, key, value) }),
        )

      /** Every key of `kind` with its value, in key order: from the kept copy, or read whole from a storage with no `setIf`. */
      const list = (kind: Kind) =>
        Option.match(Option.fromUndefinedOr(storage.setIf), {
          onNone: () => all(kind),
          onSome: () =>
            Effect.andThen(
              sync,
              Effect.sync(() => {
                const rows = rowsOf(kind)
                const sorted = Option.getOrElse(rows.sorted, () => [...rows.values.keys()].sort())
                rows.sorted = Option.some(sorted)
                return sorted.map((key) => ({ key, value: rows.values.get(key) }))
              }),
            ),
        })
      /** Every value of `kind` that decodes, in key order; a kept value is decoded once. */
      const decoded = <A>(kind: Kind, decode: (value: unknown) => Option.Option<A>) =>
        Effect.map(list(kind), (found) => {
          const memo = rowsOf(kind).decoded
          return found.flatMap(({ key, value }) => {
            const known = memo.get(key) as Option.Option<A> | undefined
            if (known !== undefined) return Option.toArray(known)
            const fresh = decode(value)
            if (storage.setIf !== undefined) memo.set(key, fresh)
            return Option.toArray(fresh)
          })
        })

      const read = (id: string) => storage.get(`${ENTRY}${id}`).pipe(Effect.map((value) => Option.getOrUndefined(decodeEntry(value))))
      return WakeStore.of({
        ids: Effect.map(list(ENTRY), (found) => found.map(({ key }) => key.slice(ENTRY.length))),
        entries: decoded(ENTRY, decodeEntry),
        read,
        write: (entry) => change(`${ENTRY}${entry.id}`, encodeEntry(entry)),
        remove: (id) => change(`${ENTRY}${id}`, undefined),
        notices: decoded(NOTICE, decodeNotice),
        writeNotice: (notice) => change(`${NOTICE}${notice.delivery}`, encodeNotice(notice)),
        removeNotice: (delivery) => change(`${NOTICE}${delivery}`, undefined),
        handles: decoded(HANDLE, decodeHandle),
        writeHandle: (handle) => change(`${HANDLE}${handle.id}`, encodeHandle(handle)),
        removeHandle: (id) => change(`${HANDLE}${id}`, undefined),
        batches: decoded(BATCH, decodeBatch),
        writeBatch: (batch) => change(`${BATCH}${batch.delivery}`, encodeBatch(batch)),
        removeBatch: (delivery) => change(`${BATCH}${delivery}`, undefined),
        nextEpoch: (server, location) =>
          Effect.gen(function* () {
            const key = `${EPOCH}${server}/${location}`
            const last = Option.getOrElse(decodeEpoch(yield* storage.get(key)), () => 0)
            // A write that dies (a full disk, a locked database: sim/faults.ts) does not stop the plugin's start: this
            // instance still outranks every earlier one, and only the next one, at the same epoch, will not retire its calls.
            yield* storage.set(key, last + 1).pipe(Effect.catchCause((cause) => Effect.logWarning("wake: the instance's epoch was not kept", { key, cause: String(cause) })))
            return last + 1
          }),
      })
    }),
  )

/** An instance's epoch in its server and location, under `epoch:<server>/<location>`. */
export const EPOCH = "epoch:"
const decodeEpoch = Schema.decodeUnknownOption(Schema.Int)

/** The entries in the plugin context's storage. */
export const fromContext = (ctx: Plugin.Context) => layer(ctx.storage)
