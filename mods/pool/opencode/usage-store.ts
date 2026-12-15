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
// window's unchanged reading at most once a minute. A key is the whole record,
// so the keys under a provider are what it holds: its revision is read from
// them (see `revision`), and every writer, of any version, moves it. After its
// records a write also sets `usage-revision/<provider>/`, a fresh token, which
// only the readers of mods 47ad3f1a read.
import { Array as Arr, Clock, Effect, Layer, Option, Order, Random, Schema } from "effect"
import type { AccountId, ProviderId, UsageKey } from "../provider/domain.ts"
import { USAGE_RETAIN_MS, UsageRecord } from "../provider/domain.ts"
import { UsageStore, UsageStoreUnavailable } from "../provider/service.ts"
import { PAGE, type Storage } from "./ledger.ts"

const ROOT = "usage/"
/** A provider's revision, `usage-revision/<provider>/`: set after every write of its records, by whichever copy wrote. */
const REVISION = "usage-revision/"

const part = (text: string | number) => encodeURIComponent(String(text))
const accountPrefix = (provider: ProviderId, account: AccountId) => `${ROOT}${part(provider)}/${part(account)}/`
const windowPrefix = (key: UsageKey) => `${accountPrefix(key.provider, key.account)}${part(key.window)}/`
const revisionKey = (provider: ProviderId) => `${REVISION}${part(provider)}/`
const recordKey = (record: UsageRecord) =>
  `${windowPrefix(record)}${part(record.at)}/${part(record.reading.used)}/${part(Option.getOrElse(Option.fromUndefinedOr(record.reading.resetsAt), () => "-"))}`

const decodeRecord = Schema.decodeUnknownOption(UsageRecord)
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

export const layer = (storage: Storage) => {
  /** Every record under `prefix` that reads, with its key, a page at a time. */
  const entries = (prefix: string) =>
    Effect.gen(function* () {
      const found: Array<{ readonly key: string; readonly record: UsageRecord }> = []
      let after = Option.none<string>()
      do {
        const page = yield* storage.scan({ prefix, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }), limit: PAGE })
        for (const entry of page.entries) found.push(...Option.toArray(Option.map(decodeRecord(entry.value), (record) => ({ key: entry.key, record }))))
        after = Option.fromUndefinedOr(page.next)
      } while (Option.isSome(after))
      return found
    })
  /** Every key under `prefix`, in the storage's order, a page at a time. */
  const keysOf = (prefix: string) =>
    Effect.gen(function* () {
      const found: Array<string> = []
      let after = Option.none<string>()
      do {
        const page = yield* storage.scan({ prefix, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }), limit: PAGE })
        for (const entry of page.entries) found.push(entry.key)
        after = Option.fromUndefinedOr(page.next)
      } while (Option.isSome(after))
      return found
    })
  /** The keys each provider's revision was last read from, and how many times they had changed by then. */
  const seen = new Map<string, { readonly keys: ReadonlyArray<string>; readonly changes: number }>()
  const scan = (prefix: string) => Effect.map(entries(prefix), (found) => found.map((each) => each.record)).pipe(Effect.mapError(unavailable("read")))

  /** Remove a window's records older than the retention of its newest one. */
  const forget = (key: UsageKey) =>
    Effect.gen(function* () {
      const found = yield* entries(windowPrefix(key))
      const keep = retained(Math.max(...found.map((each) => each.record.at)))
      yield* Effect.forEach(found.filter((each) => !keep(each.record)), (each) => storage.remove(each.key), { discard: true })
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
          // After the records, never before: a reader that sees the new revision sees what was written under it.
          const token = `${yield* Clock.currentTimeMillis}-${yield* Random.nextInt}`
          yield* Effect.forEach(Arr.dedupe(fresh.map((record) => record.provider)), (provider) => storage.set(revisionKey(provider), token), { discard: true })
        }).pipe(Effect.mapError(unavailable("written"))),
      // The keys under the provider, compared with those read last time: the same keys are the same records (a key is
      // the whole record), whoever wrote them, so any add or remove, by any writer, moves the count of changes seen.
      // The storage offers no version of its own; reading keys decodes no record.
      revision: (provider) =>
        Effect.map(keysOf(`${ROOT}${part(provider)}/`), (keys) => {
          const last = Option.fromUndefinedOr(seen.get(provider))
          const same = Option.exists(last, (before) => before.keys.length === keys.length && before.keys.every((key, index) => key === keys[index]))
          const changes = Option.getOrElse(Option.map(last, (before) => before.changes), () => 0) + Number(!same)
          seen.set(provider, { keys, changes })
          return String(changes)
        }).pipe(Effect.mapError(unavailable("read"))),
      latest: (provider, account) =>
        Effect.map(scan(accountPrefix(provider, account)), (records) =>
          Arr.sort(
            Object.values(Arr.groupBy(records.filter((record) => record.provider === provider && record.account === account), (record) => record.window)).flatMap((each) => Arr.takeRight(joined(each), 1)),
            byWindow,
          ),
        ),
      history: (key, since) => Effect.map(scan(windowPrefix(key)), (records) => joined(records).filter((record) => record.at >= since)),
    }),
  )
}
