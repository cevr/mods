// The kept usage in memory: every record under its provider, account and
// window, one per time. The laws and the model's tests run on it.
import { Array as Arr, Effect, Layer, Option, Order } from "effect"
import { USAGE_RETAIN_MS, type UsageKey, type UsageRecord } from "../domain.ts"
import { UsageStore, UsageStoreUnavailable } from "../service.ts"

export interface Memory {
  /** The records by key (`provider account window`), each key's by time. */
  readonly records: Map<string, Map<number, UsageRecord>>
  /** Why the store cannot be read, while it cannot. */
  broken: Option.Option<string>
}

export const empty = (): Memory => ({ records: new Map(), broken: Option.none() })

/** Each memory's writes by provider, whichever Layer over it wrote them. */
const revisions = new WeakMap<Memory, Map<string, number>>()
const revisionsOf = (memory: Memory) =>
  Option.getOrElse(Option.fromUndefinedOr(revisions.get(memory)), () => {
    const made = new Map<string, number>()
    revisions.set(memory, made)
    return made
  })

const SEP = "\u0000"
const keyOf = (key: UsageKey) => [key.provider, key.account, key.window].join(SEP)
const byTime = Order.mapInput(Order.Number, (record: UsageRecord) => record.at)
/** Two records of one window at one time: the greater use, then the later reset, whichever came first. */
const byReading = Order.combine(
  Order.mapInput(Order.Number, (record: UsageRecord) => record.reading.used),
  Order.mapInput(Order.Number, (record: UsageRecord) => Option.getOrElse(Option.fromUndefinedOr(record.reading.resetsAt), () => Number.NEGATIVE_INFINITY)),
)

export const layer = (memory: Memory) => {
  const open = <A>(read: () => A): Effect.Effect<A, UsageStoreUnavailable> =>
    Effect.suspend(() =>
      Option.match(memory.broken, {
        onNone: () => Effect.sync(read),
        onSome: (message) => Effect.fail(new UsageStoreUnavailable({ message })),
      }),
    )
  const held = (key: UsageKey) => Arr.sort([...Option.getOrElse(Option.fromUndefinedOr(memory.records.get(keyOf(key))), () => new Map<number, UsageRecord>()).values()], byTime)
  return Layer.succeed(UsageStore, UsageStore.of({
    record: (records) =>
      open(() => {
        for (const record of records) {
          const key = keyOf(record)
          const kept = Option.getOrElse(Option.fromUndefinedOr(memory.records.get(key)), () => new Map<number, UsageRecord>())
          memory.records.set(key, kept)
          const newest = Math.max(record.at, ...kept.keys())
          for (const at of [...kept.keys()].filter((each) => each < newest - USAGE_RETAIN_MS)) kept.delete(at)
          if (record.at < newest - USAGE_RETAIN_MS) continue
          kept.set(record.at, Option.match(Option.fromUndefinedOr(kept.get(record.at)), { onNone: () => record, onSome: (before) => Order.max(byReading)(before, record) }))
        }
        const written = revisionsOf(memory)
        for (const provider of new Set(records.map((record) => record.provider))) written.set(provider, Option.getOrElse(Option.fromUndefinedOr(written.get(provider)), () => 0) + 1)
      }),
    revision: (provider) => open(() => String(Option.getOrElse(Option.fromUndefinedOr(revisionsOf(memory).get(provider)), () => 0))),
    latest: (provider, account) =>
      open(() =>
        Arr.sort(
          [...memory.records.values()].flatMap((kept) =>
            Arr.takeRight(Arr.sort([...kept.values()].filter((record) => record.provider === provider && record.account === account), byTime), 1),
          ),
          Order.mapInput(Order.String, (record: UsageRecord) => record.window),
        ),
      ),
    history: (key, since) => open(() => held(key).filter((record) => record.at >= since)),
  }))
}
