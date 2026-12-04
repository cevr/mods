// A provider's word to its other hosts, held in memory: a record of its
// accounts' usage with a time of its own, which another host moves onto its
// clock at arrival. The peer report laws run on it through the memory provider.
import { Effect, Option, Schema } from "effect"
import type { PeerReport } from "../service.ts"

/** The memory record: when its host made it, and each account's share used with its reset. */
export const PeerRecord = Schema.Struct({
  at: Schema.Finite,
  host: Schema.String,
  accounts: Schema.Array(Schema.Struct({ label: Schema.String, used: Schema.Finite, resetsAt: Schema.optionalKey(Schema.Finite) })),
})
export type PeerRecord = typeof PeerRecord.Type

/** What the memory reporter's host holds. A test changes it between calls. */
export interface World {
  /** The record this host would send: none while it reads none. */
  record: Option.Option<PeerRecord>
}

export const world = (): World => ({ record: Option.none() })

const decode = Schema.decodeUnknownOption(PeerRecord)
const encode = Schema.encodeSync(Schema.toCodecJson(PeerRecord))

const moved = (record: PeerRecord, receivedAt: number): PeerRecord => {
  const offset = receivedAt - record.at
  return {
    at: receivedAt,
    host: record.host,
    accounts: record.accounts.map((account) => ({
      label: account.label,
      used: account.used,
      ...Option.match(Option.fromUndefinedOr(account.resetsAt), { onNone: () => ({}), onSome: (resetsAt) => ({ resetsAt: resetsAt + offset }) }),
    })),
  }
}

const linesOf = (held: World): ReadonlyArray<string> =>
  Option.match(held.record, { onNone: () => [], onSome: (record) => record.accounts.map((account) => `${account.label} ${Math.round(account.used * 100)}%`) })

export const report = (held: World): PeerReport => ({
  report: Effect.sync(() => Option.map(held.record, encode)),
  normalize: (raw, receivedAt) => Option.map(decode(raw), (record) => encode(moved(record, receivedAt))),
  status: () => Effect.sync(() => ({ lines: linesOf(held) })),
})
