// The kept usage (provider/service.ts's UsageStore) in the plugin's storage,
// which OpenCode keeps once per host: every copy of the plugin on the host, and
// the host's hosts through it, record into one store. One key per distinct
// reading, `usage/<provider>/<account>/<window>/<at>/<used>/<resets at>`, each
// part URI-encoded: a record is only ever added, never read-then-written, so
// copies that record at once lose nothing, and two readings of one window at one
// time are joined on read (the greater use, then the later reset), whatever
// order they came in. A window keeps its records back USAGE_RETAIN_MS from its
// newest one: a read answers only those, and a write removes the older ones it
// finds (at most once a day of a window's records per copy), so the store stops
// growing and what it answers depends on the records alone. A copy writes a
// window's unchanged reading at most once a minute. After its records a write
// sets `usage-revision/<provider>/`, a fresh token (as mods 47ad3f1a does).
// The storage keeps no version of its own, so a provider's revision (see
// `revision`) is the count of changes to an index of the provider's keys, kept
// in memory: listed whole once, then followed. The token says when a write was
// made: a moved token reads the newest keys of each window, those past the
// newest one held less OVERLAP_MS, and no older one, whatever the history. A
// record that is older than that when it is written (a period's start, a
// backfill) sets `usage-late/<provider>/` too, and a moved late token lists the
// keys again. A key set or removed by a writer that sets no token (an older
// build's late record, a hand) is seen by a cursor that walks the keys a page a
// read, within a read per page of keys. A key is the whole record, so what the
// index answers it answers from the keys, and reads no record again.
//
// With `shared`, every copy in the process keeps one index of a storage between
// them, under the name the storage carries (`usage-store/`, minted once): the
// keys are listed once a process, not once for each directory it opens.
import { Array as Arr, Clock, Effect, Layer, Option, Order, Random, Schema, Semaphore } from "effect"
import type { AccountId, ProviderId, UsageKey } from "../provider/domain.ts"
import { USAGE_RETAIN_MS, UsageRecord } from "../provider/domain.ts"
import { UsageStore, UsageStoreUnavailable } from "../provider/service.ts"
import { PAGE, type Storage } from "./ledger.ts"

const ROOT = "usage/"
/** A provider's revision, `usage-revision/<provider>/`: set after every write of its records, by whichever copy wrote. */
const REVISION = "usage-revision/"
/** A provider's late token, `usage-late/<provider>/`: set after a write of a record older than OVERLAP_MS. */
const LATE = "usage-late/"
/** The storage's own name, by which the copies of one process know they read the same one. */
const NAME = "usage-store/"

const part = (text: string | number) => encodeURIComponent(String(text))
const accountPrefix = (provider: ProviderId, account: AccountId) => `${ROOT}${part(provider)}/${part(account)}/`
const windowPrefix = (key: UsageKey) => `${accountPrefix(key.provider, key.account)}${part(key.window)}/`
const revisionKey = (provider: ProviderId) => `${REVISION}${part(provider)}/`
const lateKey = (provider: ProviderId) => `${LATE}${part(provider)}/`
const recordKey = (record: UsageRecord) =>
  `${windowPrefix(record)}${part(record.at)}/${part(record.reading.used)}/${part(Option.getOrElse(Option.fromUndefinedOr(record.reading.resetsAt), () => "-"))}`

const decodeRecord = Schema.decodeUnknownOption(UsageRecord)
const decodeToken = Schema.decodeUnknownOption(Schema.String)
/** The record a key names; none for a key that is no record's. */
const recordOf = (key: string): Option.Option<UsageRecord> => {
  const [, provider, account, window, at, used, resetsAt] = key.split("/").map(decodeURIComponent)
  const resets = Option.match(Option.filter(Option.some(resetsAt), (text) => text !== "-"), { onNone: () => ({}), onSome: (text) => ({ resetsAt: Number(text) }) })
  return decodeRecord({ provider, account, window, at: Number(at), reading: { used: Number(used), ...resets } })
}
/** The window a record's key is under. */
const windowOf = (key: string) => key.split("/", 4).join("/") + "/"
/** Past every key under `prefix` that goes on with `text`: no character of an encoded part or a slash sorts after it. */
const PAST = "~"
const encodeRecord = Schema.encodeSync(Schema.toCodecJson(UsageRecord))

const unavailable = (what: string) => () => new UsageStoreUnavailable({ message: `the usage store could not be ${what}` })

/** Two records of one window at one time: the greater use, then the later reset. */
const byReading = Order.combine(
  Order.mapInput(Order.Number, (record: UsageRecord) => record.reading.used),
  Order.mapInput(Order.Number, (record: UsageRecord) => Option.getOrElse(Option.fromUndefinedOr(record.reading.resetsAt), () => Number.NEGATIVE_INFINITY)),
)
const byTime = Order.mapInput(Order.Number, (record: UsageRecord) => record.at)
const byWindow = Order.mapInput(Order.String, (record: UsageRecord) => record.window)

/** How often (in a window's record time) a copy of the store writes a window's reading that has not changed: a curve's flat stretch needs no more points. */
const RECORD_EVERY_MS = 60_000

/** How often (in a window's record time) a copy of the store removes a window's records past the retention: rarely, since a read already leaves them out. */
const FORGET_EVERY_MS = 24 * 3_600_000

/** How far behind a window's newest record another writer's may still land without the late token: writers read the same clock, minutes apart at most. */
const OVERLAP_MS = 10 * 60_000

/** How many of a window's oldest records a sweep reads at a time. */
const SWEEP = 100

/** Whether a window's record is within the retention of its newest one (`newest`, the newest record's time). */
const retained = (newest: number) => (record: UsageRecord) => record.at >= newest - USAGE_RETAIN_MS

/** One window's records within the retention of its newest one. */
const kept = (records: ReadonlyArray<UsageRecord>): ReadonlyArray<UsageRecord> =>
  records.filter(retained(Math.max(...records.map((record) => record.at))))

/** Each time's record of one window, within its retention: its readings joined. */
const joined = (records: ReadonlyArray<UsageRecord>): ReadonlyArray<UsageRecord> =>
  Arr.sort(
    Object.values(Arr.groupBy(kept(records), (record) => String(record.at))).map((same) => Arr.reduce(same.slice(1), same[0], Order.max(byReading))),
    byTime,
  )

/** A provider's keys, sorted, as last read, and what was worked out from them. */
interface Index {
  token: string
  late: string
  keys: Array<string>
  /** The key the cursor's next page starts after; none: from the first. */
  cursor: Option.Option<string>
  changes: number
  /** Each window's joined records, by its prefix, until one of its keys changes. */
  readonly windows: Map<string, ReadonlyArray<UsageRecord>>
}
interface Book {
  readonly indexes: Map<string, Index>
  readonly reading: Semaphore.Semaphore
}
const bookOf = (): Book => ({ indexes: new Map(), reading: Semaphore.makeUnsafe(1) })

/** Every named storage's book in this process: on `globalThis`, since each directory loads its own copy of this module. */
const BOOKS = Symbol.for("dotfiles-opencode.pool.usage-books.v1")
const books = (): Map<string, Book> => {
  const global: Record<symbol, Map<string, Book>> = globalThis
  global[BOOKS] ||= new Map()
  return global[BOOKS]
}

const afterOf = (after: Option.Option<string>) => Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) })

/** The index of the first of the sorted `keys` past `key`. */
const firstAfter = (keys: ReadonlyArray<string>, key: string) => {
  let low = 0
  let high = keys.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (keys[middle] <= key) low = middle + 1
    else high = middle
  }
  return low
}

export const layer = (storage: Storage, { shared = false }: { readonly shared?: boolean } = {}) => {
  /** Every key under `prefix` past `start`, sorted, a page at a time, yielding to the loop between pages. */
  const keysOf = (prefix: string, start = Option.none<string>()) =>
    Effect.gen(function* () {
      const found: Array<string> = []
      let after = start
      do {
        const page = yield* storage.scan({ prefix, ...afterOf(after), limit: PAGE })
        for (const entry of page.entries) found.push(entry.key)
        after = Option.fromUndefinedOr(page.next)
        yield* Effect.yieldNow
      } while (Option.isSome(after))
      return found.sort()
    })
  const own = bookOf()
  const named = { book: Option.none<Book>() }
  const text = (prefix: string) =>
    Effect.map(storage.scan({ prefix, limit: 1 }), (page) => Option.flatMap(Arr.head(page.entries), (entry) => decodeToken(entry.value)))
  const tokenOf = (key: string) => Effect.map(text(key), Option.getOrElse(() => "none"))
  /** The book this copy reads by: its own, or the process's for this storage. */
  const book = Effect.suspend(() => {
    if (!shared) return Effect.succeed(own)
    return Option.match(named.book, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.gen(function* () {
          if (Option.isNone(yield* text(NAME))) yield* storage.set(NAME, `${yield* Clock.currentTimeMillis}-${yield* Random.nextInt}`)
          // Read back: of two copies that name it at once, the later name is the storage's.
          const name = yield* tokenOf(NAME)
          const found = Option.getOrElse(Option.fromUndefinedOr(books().get(name)), bookOf)
          books().set(name, found)
          named.book = Option.some(found)
          return found
        }),
    })
  })

  /** Put the keys the index lacks in their places; whether there was one. */
  const insert = (index: Index, keys: ReadonlyArray<string>) => {
    const missing = keys.filter((key) => index.keys[firstAfter(index.keys, key) - 1] !== key)
    for (const key of missing) {
      index.keys.splice(firstAfter(index.keys, key), 0, key)
      const window = windowOf(key)
      const records = index.windows.get(window)
      const record = recordOf(key)
      const last = records?.at(-1)
      // The usual record is its window's newest: it goes on the end, and the others are not worked out again.
      if (records && last && Option.isSome(record) && record.value.at > last.at) index.windows.set(window, [...records, record.value].filter(retained(record.value.at)))
      else index.windows.delete(window)
    }
    if (missing.length > 0) index.changes++
  }
  const load = (indexes: Map<string, Index>, provider: ProviderId) =>
    Effect.gen(function* () {
      // The tokens first: a write made while the keys are listed moves them again, and is read at the next call.
      const token = yield* tokenOf(revisionKey(provider))
      const late = yield* tokenOf(lateKey(provider))
      const keys = yield* keysOf(`${ROOT}${part(provider)}/`)
      const changes = Option.match(Option.fromUndefinedOr(indexes.get(provider)), { onNone: () => 0, onSome: (last) => last.changes }) + 1
      const index: Index = { token, late, keys, cursor: Option.none(), changes, windows: new Map() }
      indexes.set(provider, index)
      return index
    })
  /** Read what each window holds past its newest key less OVERLAP_MS: one row to find the window, then its tail. */
  const follow = (index: Index, provider: ProviderId) =>
    Effect.gen(function* () {
      const prefix = `${ROOT}${part(provider)}/`
      let after = Option.none<string>()
      while (true) {
        const first = Arr.head((yield* storage.scan({ prefix, ...afterOf(after), limit: 1 })).entries)
        if (Option.isNone(first)) return
        const window = windowOf(first.value.key)
        const end = firstAfter(index.keys, window + PAST)
        const newest = Option.filter(Option.fromUndefinedOr(index.keys[end - 1]), (key) => key.startsWith(window)).pipe(Option.flatMap(recordOf))
        insert(index, yield* keysOf(window, Option.map(newest, (record) => `${window}${part(record.at - OVERLAP_MS)}`)))
        after = Option.some(window + PAST)
      }
    })
  /** The provider's index, with every write made through a store. */
  const current = (indexes: Map<string, Index>, provider: ProviderId) =>
    Effect.gen(function* () {
      const held = Option.fromUndefinedOr(indexes.get(provider))
      if (Option.isNone(held)) return { index: yield* load(indexes, provider), listed: true }
      const index = held.value
      const token = yield* tokenOf(revisionKey(provider))
      if (token === index.token) return { index, listed: false }
      if ((yield* tokenOf(lateKey(provider))) !== index.late) return { index: yield* load(indexes, provider), listed: true }
      yield* follow(index, provider)
      index.token = token
      return { index, listed: false }
    })
  /** The next page of keys past the cursor against the index's in that span. */
  const walk = (index: Index, provider: ProviderId) =>
    Effect.gen(function* () {
      const before = index.changes
      const page = yield* storage.scan({ prefix: `${ROOT}${part(provider)}/`, ...afterOf(index.cursor), limit: PAGE })
      // A record written here while the page was read is not in it: the page is read again at the next call.
      if (index.changes !== before) return
      const next = Option.fromUndefinedOr(page.next)
      const found = page.entries.map((entry) => entry.key).sort()
      const from = Option.match(index.cursor, { onNone: () => 0, onSome: (key) => firstAfter(index.keys, key) })
      const to = Option.match(next, { onNone: () => index.keys.length, onSome: (key) => firstAfter(index.keys, key) })
      index.cursor = next
      if (to - from === found.length && found.every((key, at) => key === index.keys[from + at])) return
      index.keys.splice(from, to - from, ...found)
      index.windows.clear()
      index.changes++
    })
  const using = <A, E>(work: (indexes: Map<string, Index>) => Effect.Effect<A, E>) =>
    Effect.flatMap(book, ({ indexes, reading }) => Semaphore.withPermit(reading, work(indexes))).pipe(Effect.mapError(unavailable("read")))
  const recordsOf = (index: Index, window: string) =>
    Option.getOrElse(Option.fromUndefinedOr(index.windows.get(window)), () => {
      const records = joined(index.keys.slice(firstAfter(index.keys, window), firstAfter(index.keys, window + PAST)).flatMap((key) => Option.toArray(recordOf(key))))
      index.windows.set(window, records)
      return records
    })

  /**
   * Remove a window's records older than the retention of `record`, its newest one, reading no more than a page of
   * those that stay. When a newer one is there, that one's writer sweeps.
   */
  const forget = (record: UsageRecord) =>
    Effect.gen(function* () {
      const window = windowPrefix(record)
      if ((yield* storage.scan({ prefix: window, after: `${window}${part(record.at)}${PAST}`, limit: 1 })).entries.length > 0) return
      const keep = retained(record.at)
      let after = Option.none<string>()
      do {
        const page = yield* storage.scan({ prefix: window, ...afterOf(after), limit: SWEEP })
        const old = page.entries.map((entry) => entry.key).filter((key) => Option.exists(recordOf(key), (each) => !keep(each)))
        yield* Effect.forEach(old, (key) => storage.remove(key), { discard: true })
        after = Option.filter(Option.fromUndefinedOr(page.next), () => old.length === page.entries.length)
      } while (Option.isSome(after))
    })

  /** When each window was last swept, by the time of the record that swept it: a window is swept at most once a FORGET_EVERY_MS of its records. */
  const swept = new Map<string, number>()
  /** The record each window last wrote in this copy. */
  const written = new Map<string, UsageRecord>()
  /** Whether a record says something the window's last write in this copy does not: another reading, an earlier time, or a time RECORD_EVERY_MS on. */
  const news = (record: UsageRecord) =>
    !Option.exists(
      Option.fromUndefinedOr(written.get(windowPrefix(record))),
      (last) =>
        last.reading.used === record.reading.used &&
        last.reading.resetsAt === record.reading.resetsAt &&
        record.at >= last.at &&
        record.at - last.at < RECORD_EVERY_MS,
    )
  const due = (record: UsageRecord) =>
    !Option.exists(Option.fromUndefinedOr(swept.get(windowPrefix(record))), (last) => record.at >= last && record.at - last < FORGET_EVERY_MS)
  const sweep = (record: UsageRecord) => Effect.andThen(forget(record), Effect.sync(() => void swept.set(windowPrefix(record), record.at)))

  return Layer.succeed(
    UsageStore,
    UsageStore.of({
      record: (records) =>
        Effect.gen(function* () {
          // A window's unchanged reading (one published and read alike, or read again soon) is written once a RECORD_EVERY_MS.
          const fresh = records.filter(news)
          yield* Effect.forEach(fresh, (record) => Effect.andThen(storage.set(recordKey(record), encodeRecord(record)), Effect.sync(() => void written.set(windowPrefix(record), record))), { discard: true })
          yield* Effect.forEach(Arr.dedupeWith(fresh.filter(due), (one, other) => windowPrefix(one) === windowPrefix(other)), sweep, { discard: true })
          // After the records, never before: a reader that sees the new revision sees what was written under it. The late
          // token before the revision's: a reader looks at it only when that one moved.
          const now = yield* Clock.currentTimeMillis
          const token = `${now}-${yield* Random.nextInt}`
          const { indexes } = yield* book
          yield* Effect.forEach(Arr.dedupe(fresh.map((record) => record.provider)), (provider) =>
            Effect.gen(function* () {
              const written = fresh.filter((record) => record.provider === provider)
              const index = Option.fromUndefinedOr(indexes.get(provider))
              if (written.some((record) => record.at < now - OVERLAP_MS)) {
                const before = yield* tokenOf(lateKey(provider))
                yield* storage.set(lateKey(provider), token)
                // This index holds its own late records: only another process has to list the keys again.
                Option.map(Option.filter(index, (each) => each.late === before), (each) => (each.late = token))
              }
              Option.map(index, (each) => insert(each, written.map(recordKey)))
              yield* storage.set(revisionKey(provider), token)
            }), { discard: true })
        }).pipe(Effect.mapError(unavailable("written"))),
      // A page of the cursor's walk a call, but on the call that listed every key.
      revision: (provider) =>
        using((indexes) =>
          Effect.gen(function* () {
            const { index, listed } = yield* current(indexes, provider)
            if (!listed) yield* walk(index, provider)
            return String(index.changes)
          })),
      latest: (provider, account) =>
        using((indexes) =>
          Effect.map(current(indexes, provider), ({ index }) => {
            const prefix = accountPrefix(provider, account)
            const last: Array<UsageRecord> = []
            let at = firstAfter(index.keys, prefix)
            while (at < index.keys.length && index.keys[at].startsWith(prefix)) {
              const window = windowOf(index.keys[at])
              last.push(...Arr.takeRight(recordsOf(index, window), 1))
              at = firstAfter(index.keys, window + PAST)
            }
            return Arr.sort(last, byWindow)
          })),
      history: (key, since) => using((indexes) => Effect.map(current(indexes, key.provider), ({ index }) => recordsOf(index, windowPrefix(key)).filter((record) => record.at >= since))),
    }),
  )
}
