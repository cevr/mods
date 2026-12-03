// The kept usage (provider/service.ts's UsageStore) in the plugin's storage,
// which OpenCode keeps once per host: every copy of the plugin on the host, and
// the host's hosts through it, record into one store. One key per distinct
// reading, `usage/<provider>/<account>/<window>/<at>/<used>/<resets at>`, each
// part URI-encoded: a record is only ever added, never read-then-written, so
// copies that record at once lose nothing, and two readings of one window at one
// time are joined on read (the greater use, then the later reset), whatever
// order they came in.
import { Array as Arr, Effect, Layer, Option, Order, Schema } from "effect"
import type { AccountId, ProviderId, UsageKey } from "../provider/domain.ts"
import { UsageRecord } from "../provider/domain.ts"
import { UsageStore, UsageStoreUnavailable } from "../provider/service.ts"
import { PAGE, type Storage } from "./ledger.ts"

const ROOT = "usage/"

const part = (text: string | number) => encodeURIComponent(String(text))
const accountPrefix = (provider: ProviderId, account: AccountId) => `${ROOT}${part(provider)}/${part(account)}/`
const windowPrefix = (key: UsageKey) => `${accountPrefix(key.provider, key.account)}${part(key.window)}/`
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

/** Each time's record of one window: its readings joined. */
const joined = (records: ReadonlyArray<UsageRecord>): ReadonlyArray<UsageRecord> =>
  Arr.sort(
    Object.values(Arr.groupBy(records, (record) => String(record.at))).map((same) => Arr.reduce(same.slice(1), same[0], Order.max(byReading))),
    byTime,
  )

export const layer = (storage: Storage) => {
  /** Every record under `prefix` that reads, a page at a time. */
  const scan = (prefix: string) =>
    Effect.gen(function* () {
      const records: Array<UsageRecord> = []
      let after = Option.none<string>()
      do {
        const page = yield* storage.scan({ prefix, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }), limit: PAGE })
        for (const entry of page.entries) records.push(...Option.toArray(decodeRecord(entry.value)))
        after = Option.fromUndefinedOr(page.next)
      } while (Option.isSome(after))
      return records
    }).pipe(Effect.mapError(unavailable("read")))

  return Layer.succeed(
    UsageStore,
    UsageStore.of({
      record: (records) =>
        Effect.forEach(records, (record) => storage.set(recordKey(record), encodeRecord(record)), { discard: true }).pipe(Effect.mapError(unavailable("written"))),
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
