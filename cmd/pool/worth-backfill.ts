/**
 * `bun cmd/pool/worth-backfill.ts [--dry-run] [--db <opencode.db>] [--limits-file <limits.json>] [--spends <spends.db>] [--json]`:
 * rebuilds past spends from this host's own stored sessions, read-only on the
 * session database, into the host's SpendStore beside limits.json.
 *
 * For each pool provider whose Layer implements `accountOf`, every stored
 * assistant message on one of its integrations becomes the same `Spend` the
 * live tally keeps (under the message's id, with only the kinds the provider
 * reports). A message that does not tell its account is nobody's spend.
 * Running the command twice adds nothing, and stdout prints counts only.
 */
import { Database } from "bun:sqlite"
import * as BunServices from "@effect/platform-bun/BunServices"
import * as TuiDirs from "../../decider/tui-dirs.ts"
import { Array as Arr, Cause, Console, Context, Effect, FileSystem, Layer, Match, Option, Order, Path, Schema, Stream } from "effect"
import * as LimitsLive from "@dotfiles/opencode-pool/opencode/limits"
import * as HostSpends from "@dotfiles/opencode-pool/opencode/spend-store"
import type { Storage } from "@dotfiles/opencode-pool/opencode/ledger"
import * as UsageStoreLive from "@dotfiles/opencode-pool/opencode/usage-store"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"
import { type AccountId, countedBy, NO_RESETS, type Provider, ProviderId, Spend, TOKEN_KINDS, type Tokens, USAGE_RETAIN_MS, type WindowKey } from "@dotfiles/opencode-pool/provider/domain"
import { layerOf } from "@dotfiles/opencode-pool/provider/registry"
import { type PoolProvider, Providers, SpendStore, UsageStore } from "@dotfiles/opencode-pool/provider/service"
import { type Interval, intervalsOf, spendOf, type StoredMessage } from "@dotfiles/opencode-pool/provider/worth"
import { unread } from "@dotfiles/opencode-pool/quota"
import { Logins, Quota } from "@dotfiles/opencode-pool/service"
import type { Ctx } from "./host.ts"
import { HOSTS } from "./hosts.ts"

export const USAGE = "usage: bun cmd/pool/worth-backfill.ts [--dry-run] [--db <opencode.db>] [--limits-file <limits.json>] [--spends <spends.db>] [--json]"

export interface Args {
  readonly dryRun: boolean
  readonly json: boolean
  readonly db: Option.Option<string>
  readonly limitsFile: Option.Option<string>
  readonly spends: Option.Option<string>
}

export const ProviderSummary = Schema.Struct({
  provider: ProviderId,
  read: Schema.Int,
  attributed: Schema.Int,
  nobodys: Schema.Int,
  intervalsGained: Schema.Int,
})
export type ProviderSummary = typeof ProviderSummary.Type

export const JsonOutput = Schema.Struct({
  dryRun: Schema.Boolean,
  providers: Schema.Array(ProviderSummary),
})
const encodeJsonOutput = Schema.encodeSync(Schema.fromJsonString(JsonOutput))

export class BackfillFailed extends Schema.TaggedError<BackfillFailed>()("BackfillFailed", {
  message: Schema.String,
}) {}

const takeValue = (line: ReadonlyArray<string>, index: number): Option.Option<string> =>
  Option.liftPredicate(Option.getOrElse(Option.fromUndefinedOr(line[index + 1]), () => ""), (value) => value !== "" && !value.startsWith("-"))

/** Parse command-line arguments; none when a flag is unknown, misses a value, or carries a positional argument. */
export const argsOf = (line: ReadonlyArray<string>): Option.Option<Args> => {
  let dryRun = false
  let json = false
  let db = Option.none<string>()
  let limitsFile = Option.none<string>()
  let spends = Option.none<string>()
  let index = 0
  while (index < line.length) {
    const arg = Option.getOrElse(Option.fromUndefinedOr(line[index]), () => "")
    if (arg === "--dry-run") {
      dryRun = true
      index += 1
    } else if (arg === "--json") {
      json = true
      index += 1
    } else if (arg === "--db") {
      const value = takeValue(line, index)
      if (Option.isNone(value)) return Option.none()
      db = value
      index += 2
    } else if (arg === "--limits-file") {
      const value = takeValue(line, index)
      if (Option.isNone(value)) return Option.none()
      limitsFile = value
      index += 2
    } else if (arg === "--spends") {
      const value = takeValue(line, index)
      if (Option.isNone(value)) return Option.none()
      spends = value
      index += 2
    } else {
      return Option.none()
    }
  }
  return Option.some({ dryRun, json, db, limitsFile, spends })
}

const PLUGIN_ID = "dotfiles-opencode.pool"
const KV_NAMESPACE = `plugin:${[...PLUGIN_ID].map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0")).join("")}:`
const DEFAULT_SCAN_LIMIT = 500
const SPENDS_VERSION = 1

const prefixEnd = (prefix: string): Option.Option<string> => {
  const points = Array.from(prefix)
  const index = points.findLastIndex((value) => {
    return Option.isSome(Option.flatMap(Option.fromUndefinedOr(value.codePointAt(0)), (point) => Option.liftPredicate(point, (each) => each < 0x10ffff)))
  })
  if (index < 0) return Option.none()
  const point = Option.getOrElse(Option.fromUndefinedOr(Option.getOrElse(Option.fromUndefinedOr(points[index]), () => "").codePointAt(0)), () => 0)
  return Option.some(`${points.slice(0, index).join("")}${String.fromCodePoint(point + 1)}`)
}

const hasTable = (db: Database, name: string): boolean =>
  Option.isSome(Option.fromNullishOr(db.query<{ readonly name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)))

const JsonText = Schema.fromJsonString(Schema.Json)
const decodeJsonText = Schema.decodeUnknownOption(JsonText)

const RawUseEntry = Schema.Tuple([Schema.NonEmptyString, Schema.Number, Schema.String, Schema.NonEmptyString, Schema.String, Schema.Number, Schema.Number, Schema.Number, Schema.Number])
const ChunkValue = Schema.Struct({ entries: Schema.Array(Schema.Unknown) })
const decodeChunkValue = Schema.decodeUnknownOption(Schema.fromJsonString(ChunkValue))
const decodeRawUseEntry = Schema.decodeUnknownOption(RawUseEntry)
const LegacyUseValue = Schema.Struct({ credentialID: Schema.NonEmptyString })
const decodeLegacyUseValue = Schema.decodeUnknownOption(Schema.fromJsonString(LegacyUseValue))
const StepTuple = Schema.Tuple([Schema.Number, Schema.String, Schema.NonEmptyString, Schema.Number, Schema.NonEmptyString])
const decodeStepTuple = Schema.decodeUnknownOption(StepTuple)
const LegacyStepValue = Schema.Struct({ credentialID: Schema.NonEmptyString, messageID: Schema.NonEmptyString })
const decodeLegacyStepValue = Schema.decodeUnknownOption(Schema.fromJsonString(LegacyStepValue))

interface KvRow {
  readonly key: string
  readonly value: string
}

const kvScanPrefix = (db: Database, prefix: string): ReadonlyArray<KvRow> => {
  const fullPrefix = `${KV_NAMESPACE}${prefix}`
  return Option.match(prefixEnd(fullPrefix), {
    onNone: () => db.query<KvRow, [string]>("SELECT key, value FROM kv WHERE key >= ? ORDER BY key ASC").all(fullPrefix),
    onSome: (upper) => db.query<KvRow, [string, string]>("SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key ASC").all(fullPrefix, upper),
  })
}

const recordStepLogins = (db: Database, logins: Map<string, string>) => {
  for (const row of kvScanPrefix(db, "chunk/step/"))
    for (const chunk of Option.toArray(decodeChunkValue(row.value)))
      for (const entry of chunk.entries)
        for (const decoded of Option.toArray(decodeStepTuple(entry)))
          if (!logins.has(decoded[4])) logins.set(decoded[4], decoded[2])
  const legacySteps = db.query<KvRow, [string, string]>("SELECT key, value FROM kv WHERE key LIKE ? AND key NOT LIKE ?").all(`${KV_NAMESPACE}%/step/%`, `${KV_NAMESPACE}chunk/step/%`)
  for (const row of legacySteps)
    for (const decoded of Option.toArray(decodeLegacyStepValue(row.value)))
      if (!logins.has(decoded.messageID)) logins.set(decoded.messageID, decoded.credentialID)
}

const recordUseLogins = (db: Database, logins: Map<string, string>) => {
  for (const row of kvScanPrefix(db, "chunk/use/"))
    for (const chunk of Option.toArray(decodeChunkValue(row.value)))
      for (const entry of chunk.entries)
        for (const decoded of Option.toArray(decodeRawUseEntry(entry)))
          logins.set(decoded[0], decoded[3])
  const legacyPrefix = `${KV_NAMESPACE}limits/use/`
  for (const row of kvScanPrefix(db, "limits/use/")) {
    const messageID = row.key.slice(legacyPrefix.length)
    if (messageID === "") continue
    for (const decoded of Option.toArray(decodeLegacyUseValue(row.value))) logins.set(messageID, decoded.credentialID)
  }
}

const readLoginMap = (db: Database): ReadonlyMap<string, string> => {
  const logins = new Map<string, string>()
  if (!hasTable(db, "kv")) return logins
  recordUseLogins(db, logins)
  recordStepLogins(db, logins)
  return logins
}

const queryKvPage = (db: Database, prefix: string, after: Option.Option<string>, limit: number): ReadonlyArray<KvRow> => {
  const fullPrefix = `${KV_NAMESPACE}${prefix}`
  const upper = prefixEnd(fullPrefix)
  return Option.match(after, {
    onNone: () =>
      Option.match(upper, {
        onNone: () => db.query<KvRow, [string, number]>("SELECT key, value FROM kv WHERE key >= ? ORDER BY key ASC LIMIT ?").all(fullPrefix, limit),
        onSome: (end) => db.query<KvRow, [string, string, number]>("SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?").all(fullPrefix, end, limit),
      }),
    onSome: (cursor) => {
      const fullAfter = `${KV_NAMESPACE}${cursor}`
      return Option.match(upper, {
        onNone: () => db.query<KvRow, [string, string, number]>("SELECT key, value FROM kv WHERE key >= ? AND key > ? ORDER BY key ASC LIMIT ?").all(fullPrefix, fullAfter, limit),
        onSome: (end) => db.query<KvRow, [string, string, string, number]>("SELECT key, value FROM kv WHERE key >= ? AND key < ? AND key > ? ORDER BY key ASC LIMIT ?").all(fullPrefix, end, fullAfter, limit),
      })
    },
  })
}

const readOnlyKvStorage = (db: Database): Storage => ({
  scan: (options) =>
    Effect.sync(() => {
      if (!hasTable(db, "kv")) return { entries: [] }
      const rawLimit = Option.getOrElse(Option.fromUndefinedOr(options.limit), () => DEFAULT_SCAN_LIMIT)
      const limit = Math.min(Math.max(Math.floor(rawLimit), 1), 1000)
      const rows = queryKvPage(db, options.prefix, Option.fromUndefinedOr(options.after), limit + 1)
      const page = rows.slice(0, limit)
      const entries = page.flatMap((row) =>
        Option.toArray(Option.map(decodeJsonText(row.value), (value) => ({ key: row.key.slice(KV_NAMESPACE.length), value }))),
      )
      if (rows.length <= limit) return { entries }
      const last = Option.getOrElse(Arr.last(page), () => ({ key: "", value: "" }))
      return { entries, next: last.key.slice(KV_NAMESPACE.length) }
    }),
  set: () => Effect.fail("read-only"),
  remove: () => Effect.fail("read-only"),
})

const NonNeg = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const isNonNeg = Schema.is(NonNeg)
const countOf = (value: Option.Option<number>): number =>
  Option.getOrElse(Option.filter(value, isNonNeg), () => 0)

const StoredTokens = Schema.Struct({
  input: Schema.optionalKey(Schema.Finite),
  output: Schema.optionalKey(Schema.Finite),
  reasoning: Schema.optionalKey(Schema.Finite),
  cache: Schema.optionalKey(
    Schema.Struct({
      read: Schema.optionalKey(Schema.Finite),
      write: Schema.optionalKey(Schema.Finite),
    }),
  ),
})
const decodeStoredTokens = Schema.decodeUnknownOption(Schema.fromJsonString(StoredTokens))

const MessageRow = Schema.Struct({
  id: Schema.NonEmptyString,
  created: Schema.Finite,
  completed: Schema.NullOr(Schema.Finite),
  integration: Schema.NullOr(Schema.NonEmptyString),
  model: Schema.NullOr(Schema.NonEmptyString),
  tokens: Schema.NullOr(Schema.String),
})
const decodeMessageRow = Schema.decodeUnknownOption(MessageRow)

const toTokens = (raw: typeof StoredTokens.Type): Tokens => {
  const cache = Option.fromUndefinedOr(raw.cache)
  return {
    input: countOf(Option.fromUndefinedOr(raw.input)),
    cacheWrite: countOf(Option.flatMap(cache, (each) => Option.fromUndefinedOr(each.write))),
    cacheRead: countOf(Option.flatMap(cache, (each) => Option.fromUndefinedOr(each.read))),
    output: countOf(Option.fromUndefinedOr(raw.output)) + countOf(Option.fromUndefinedOr(raw.reasoning)),
  }
}

const readStoredMessages = (db: Database): ReadonlyArray<StoredMessage> => {
  const logins = readLoginMap(db)
  const rows = db
    .query<Schema.Schema.Type<typeof MessageRow> | Record<string, Schema.Json>, []>(
      `SELECT id, time_created AS created,
              json_extract(data, '$.time.completed') AS completed,
              json_extract(data, '$.model.providerID') AS integration,
              json_extract(data, '$.model.id') AS model,
              json_extract(data, '$.tokens') AS tokens
         FROM session_message
        WHERE type = 'assistant'
        ORDER BY time_created ASC, id ASC`,
    )
    .all()
  return rows.flatMap((raw) =>
    Option.toArray(
      Option.flatMap(decodeMessageRow(raw), (row) =>
        Option.all({
          integration: Option.fromNullishOr(row.integration),
          model: Option.fromNullishOr(row.model),
          tokens: Option.flatMap(Option.fromNullishOr(row.tokens), decodeStoredTokens),
        }).pipe(
          Option.map(({ integration, model, tokens }) => ({
            id: row.id,
            at: Option.getOrElse(Option.fromNullishOr(row.completed), () => row.created),
            integration,
            model,
            tokens: toTokens(tokens),
            login: Option.fromUndefinedOr(logins.get(row.id)),
          })),
        ),
      ),
    ),
  )
}

const openReadOnlyDb = Effect.fn("worthBackfill.openReadOnlyDb")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem
  const exists = yield* fs.exists(dbPath).pipe(Effect.mapError((cause) => new BackfillFailed({ message: `could not check database ${dbPath}: ${String(cause)}` })))
  if (!exists) return yield* new BackfillFailed({ message: `session database not found: ${dbPath}` })
  return yield* Effect.acquireRelease(
    Effect.try({
      try: () => new Database(dbPath, { readonly: true, strict: true }),
      catch: (cause) => new BackfillFailed({ message: `could not open session database ${dbPath}: ${String(cause)}` }),
    }),
    (db) => Effect.sync(() => db.close()),
  )
})

const totalTokens = (spend: Spend): number => TOKEN_KINDS.reduce((sum, kind) => sum + spend.tokens[kind], 0)

const byCopy = Order.combineAll([
  Order.mapInput(Order.Number, totalTokens),
  Order.mapInput(Order.Number, (spend: Spend) => spend.at),
  Order.mapInput(Order.String, (spend: Spend) => spend.account),
  Order.mapInput(Order.String, (spend: Spend) => spend.family),
  Order.mapInput(Order.Number, (spend: Spend) => spend.tokens.input),
  Order.mapInput(Order.Number, (spend: Spend) => spend.tokens.cacheWrite),
  Order.mapInput(Order.Number, (spend: Spend) => spend.tokens.cacheRead),
  Order.mapInput(Order.Number, (spend: Spend) => spend.tokens.output),
])

const oldestFirst = Order.combine(Order.mapInput(Order.Number, (spend: Spend) => spend.at), Order.mapInput(Order.String, (spend: Spend) => spend.id))

/** Apply incoming spends in memory with the exact same join and retention semantics as SpendStore. */
const applySpendsInMemory = (existing: ReadonlyArray<Spend>, incoming: ReadonlyArray<Spend>): ReadonlyArray<Spend> => {
  const map = new Map<string, Spend>(existing.map((spend) => [spend.id, spend]))
  const touched = new Set<string>()
  for (const spend of incoming) {
    touched.add(`${spend.provider}\0${spend.account}`)
    map.set(
      spend.id,
      Option.match(Option.fromUndefinedOr(map.get(spend.id)), {
        onNone: () => spend,
        onSome: (previous) => Order.max(byCopy)(previous, spend),
      }),
    )
  }
  const all = [...map.values()]
  const newestByAccount = new Map<string, number>()
  for (const spend of all) {
    const key = `${spend.provider}\0${spend.account}`
    const previous = Option.getOrElse(Option.fromUndefinedOr(newestByAccount.get(key)), () => Number.NEGATIVE_INFINITY)
    if (spend.at > previous) newestByAccount.set(key, spend.at)
  }
  return Arr.sort(
    all.filter((spend) => {
      const key = `${spend.provider}\0${spend.account}`
      if (!touched.has(key)) return true
      const newest = Option.getOrElse(Option.fromUndefinedOr(newestByAccount.get(key)), () => spend.at)
      return spend.at >= newest - USAGE_RETAIN_MS
    }),
    oldestFirst,
  )
}

interface SpendFileRow {
  readonly id: string
  readonly provider: string
  readonly account: string
  readonly family: string
  readonly at: number
  readonly input: number
  readonly cache_write: number
  readonly cache_read: number
  readonly output: number
}

const decodeSpend = Schema.decodeUnknownOption(Spend)

const readSpendsReadOnly = Effect.fn("worthBackfill.readSpendsReadOnly")(function* (spendsPath: string, provider: ProviderId) {
  const fs = yield* FileSystem.FileSystem
  const exists = yield* fs.exists(spendsPath).pipe(Effect.mapError((cause) => new BackfillFailed({ message: `could not check spend store ${spendsPath}: ${String(cause)}` })))
  const empty: ReadonlyArray<Spend> = []
  if (!exists) return empty
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new Database(spendsPath, { readonly: true, strict: true }),
      catch: (cause) => new BackfillFailed({ message: `could not open spend store ${spendsPath}: ${String(cause)}` }),
    }),
    (open) => Effect.sync(() => open.close()),
  )
  return yield* Effect.try({
    try: () => {
      const version = Option.getOrElse(Option.map(Option.fromNullishOr(db.query<{ readonly user_version: number }, []>("PRAGMA user_version").get()), (row) => row.user_version), () => 0)
      if (version !== SPENDS_VERSION || !hasTable(db, "spends")) return empty
      const rows = db.query<SpendFileRow, [string]>("SELECT id, provider, account, family, at, input, cache_write, cache_read, output FROM spends WHERE provider = ?").all(provider)
      return Arr.sort(
        rows.flatMap((row) =>
          Option.toArray(
            decodeSpend({
              id: row.id,
              provider: row.provider,
              account: row.account,
              family: row.family,
              at: row.at,
              tokens: { input: row.input, cacheWrite: row.cache_write, cacheRead: row.cache_read, output: row.output },
            }),
          ),
        ),
        oldestFirst,
      )
    },
    catch: (cause) => new BackfillFailed({ message: `could not read spend store ${spendsPath}: ${String(cause)}` }),
  })
})

const dryRunSpendStore = (spendsPath: string) =>
  Layer.effect(
    SpendStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      /** The file may be written by others while a dry run reads it: every read is a new revision, so nothing is kept across reads. */
      const reads = { count: 0 }
      const since = (provider: ProviderId, since: number) =>
        Effect.scoped(readSpendsReadOnly(spendsPath, provider)).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.map((spends) => spends.filter((spend) => spend.at >= since)),
          Effect.orDie,
        )
      return SpendStore.of({
        record: () => Effect.void,
        revision: () => Effect.sync(() => String((reads.count += 1))),
        since,
        byIds: (provider, ids, from) => Effect.map(since(provider, from), (spends) => spends.filter((spend) => ids.includes(spend.id))),
        accounts: (provider, from) => Effect.map(since(provider, from), (spends) => Arr.sort(Arr.dedupe(spends.map((spend) => spend.account)), Order.String)),
      })
    }),
  )

/** The spends a provider's window counts: domain.ts `countedBy`, the rule the live Worth Layer counts by. */
const counted = (provider: Provider, window: WindowKey, spends: ReadonlyArray<Spend>): ReadonlyArray<Spend> => {
  const counts = countedBy(Option.some(provider), window)
  return spends.filter((spend) => counts(spend.family))
}

const activeIntervalKeys = (rows: ReadonlyArray<Interval>): ReadonlySet<string> =>
  new Set(rows.flatMap((row) => Option.toArray(Option.map(Option.liftPredicate(row, (each) => Object.keys(each.tokens).length > 0), (each) => `${each.from}:${each.to}`))))

const gainedForAccountWindow = Effect.fn("worthBackfill.gainedForAccountWindow")(function* (
  usage: UsageStore["Service"],
  provider: ProviderId,
  window: WindowKey,
  account: AccountId,
  beforeSpends: ReadonlyArray<Spend>,
  afterSpends: ReadonlyArray<Spend>,
  since: number,
) {
  const readings = yield* usage.history({ provider, account, window }, since)
  const beforeKeys = activeIntervalKeys(intervalsOf(readings, beforeSpends.filter((spend) => spend.account === account)))
  const afterKeys = activeIntervalKeys(intervalsOf(readings, afterSpends.filter((spend) => spend.account === account)))
  let gained = 0
  for (const key of afterKeys) if (!beforeKeys.has(key)) gained += 1
  return gained
})

const intervalsGained = Effect.fn("worthBackfill.intervalsGained")(function* (
  usage: UsageStore["Service"],
  service: PoolProvider["Service"],
  beforeSpends: ReadonlyArray<Spend>,
  afterSpends: ReadonlyArray<Spend>,
) {
  let gained = 0
  for (const window of service.provider.windows) {
    const beforeWindow = counted(service.provider, window, beforeSpends)
    const afterWindow = counted(service.provider, window, afterSpends)
    const newest = Math.max(0, ...afterWindow.map((spend) => spend.at))
    const since = newest - USAGE_RETAIN_MS
    const accounts = Arr.dedupe([...beforeWindow, ...afterWindow].map((spend) => spend.account))
    for (const account of accounts)
      gained += yield* gainedForAccountWindow(usage, service.provider.id, window, account, beforeWindow, afterWindow, since)
  }
  return gained
})

const emptyCtx = (): Ctx => ({ plugin: Schema.decodeUnknownSync(Schema.Any)({}), own: {} })

const noopLogins = Layer.succeed(
  Logins,
  Logins.of({
    list: () => Effect.succeed([]),
    sources: () => Effect.succeed([]),
    label: (_pool, id) => Effect.succeed(id),
    refreshes: () => Effect.succeed([]),
  }),
)

const noopQuota = Layer.succeed(
  Quota,
  Quota.of({
    reading: () => Effect.succeed({ at: 0, windows: [] }),
    usage: () => Effect.succeed(unread("signed-out")),
    readings: () => Stream.empty,
    claim: () => Effect.succeed(NO_RESETS),
  }),
)

/** Every provider's Layer over empty live bindings, exposing each provider's `accountOf` without touching any host auth store. */
export const hostProvidersLayer = layerOf(
  HOSTS.map((side) => ({
    provider: side.provider,
    layerOf: (integration: string) => side.layerOf(integration, emptyCtx()),
  })),
).pipe(Layer.provide(Layer.merge(noopLogins, noopQuota)))

/** Backfill stored session messages into `SpendStore`, returning per-provider counts without printing secrets. */
export const backfillMessages = Effect.fn("worthBackfill.backfillMessages")(function* (
  messages: ReadonlyArray<StoredMessage>,
  dryRun: boolean,
) {
  const providers = yield* Providers
  const spends = yield* SpendStore
  const usage = yield* UsageStore
  const services = Arr.dedupeWith(providers.all, (left, right) => left.provider.id === right.provider.id)
  const providerList = services.map((service) => service.provider)
  const counts = new Map<ProviderId, { read: number; attributed: number; nobodys: number }>(
    services.map((service) => [service.provider.id, { read: 0, attributed: 0, nobodys: 0 }]),
  )
  const outgoing = new Map<ProviderId, Array<Spend>>(services.map((service) => [service.provider.id, []]))

  for (const message of messages) {
    const matched = providers.ofIntegration(message.integration)
    if (Option.isNone(matched)) continue
    const service = matched.value
    const tally = Option.getOrThrow(Option.fromUndefinedOr(counts.get(service.provider.id)))
    tally.read += 1
    const converted = Option.flatMap(Option.fromUndefinedOr(service.accountOf), (accountOf) => spendOf(providerList, service.provider, accountOf, message))
    Option.match(converted, {
      onNone: () => {
        tally.nobodys += 1
      },
      onSome: (spend) => {
        tally.attributed += 1
        Option.getOrThrow(Option.fromUndefinedOr(outgoing.get(service.provider.id))).push(spend)
      },
    })
  }

  const summaries: Array<ProviderSummary> = []
  for (const service of services) {
    const id = service.provider.id
    const before = yield* spends.since(id, 0)
    const incoming = Option.getOrElse(Option.fromUndefinedOr(outgoing.get(id)), (): ReadonlyArray<Spend> => [])
    if (!dryRun && incoming.length > 0) yield* spends.record(incoming)
    let after: ReadonlyArray<Spend>
    if (dryRun) after = applySpendsInMemory(before, incoming)
    else after = yield* spends.since(id, 0)
    const gained = yield* intervalsGained(usage, service, before, after)
    const tally = Option.getOrThrow(Option.fromUndefinedOr(counts.get(id)))
    summaries.push({
      provider: id,
      read: tally.read,
      attributed: tally.attributed,
      nobodys: tally.nobodys,
      intervalsGained: gained,
    })
  }
  return summaries
})

export const formatLine = (row: ProviderSummary): string =>
  `${row.provider}: read ${row.read}, attributed ${row.attributed}, nobody's ${row.nobodys}, intervals gained ${row.intervalsGained}`

export const resolvePaths = Effect.fn("worthBackfill.resolvePaths")(function* (args: Args) {
  const paths = yield* Path.Path
  const dirs = TuiDirs.dirs()
  const dbPath = Option.getOrElse(args.db, () => paths.join(dirs.data, "opencode", "opencode.db"))
  const limitsPath = Option.getOrElse(args.limitsFile, () => LimitsLive.defaultPath())
  const spendsPath = Option.getOrElse(args.spends, () => paths.join(paths.dirname(limitsPath), HostSpends.FILE))
  return { dbPath, spendsPath }
})

/** Stored session messages loaded from a read-only `opencode.db`. */
export class LoadedMessages extends Context.Service<
  LoadedMessages,
  { readonly messages: ReadonlyArray<StoredMessage> }
>()("dotfiles-opencode/pool/cmd/worth-backfill/LoadedMessages") {}

/** Open `opencode.db` read-only and read all stored assistant messages. */
export const loadMessages = Effect.fn("worthBackfill.loadMessages")(function* (dbPath: string) {
  const db = yield* openReadOnlyDb(dbPath)
  const valid = yield* Effect.try({
    try: () => hasTable(db, "session_message"),
    catch: (cause) => new BackfillFailed({ message: `could not inspect session database ${dbPath}: ${String(cause)}` }),
  })
  if (!valid) return yield* new BackfillFailed({ message: `session database has no session_message table: ${dbPath}` })
  const messages = yield* Effect.try({
    try: () => readStoredMessages(db),
    catch: (cause) => new BackfillFailed({ message: `could not read session messages from ${dbPath}: ${String(cause)}` }),
  })
  return { db, messages }
})

/** SpendStore and UsageStore Layer over an already-opened read-only `opencode.db` and the target `spends.db`. */
export const spendAndUsageLayer = (db: Database, spendsPath: string, dryRun: boolean) => {
  const spendLayer = Match.value(dryRun).pipe(
    Match.when(true, () => dryRunSpendStore(spendsPath)),
    Match.when(false, () => HostSpends.layer(spendsPath)),
    Match.exhaustive,
  )
  return Layer.mergeAll(spendLayer, UsageStoreLive.layer(readOnlyKvStorage(db)))
}

/** Layer over an already-opened read-only `opencode.db` and the target `spends.db`. */
export const storeLayer = (db: Database, spendsPath: string, dryRun: boolean) =>
  Layer.mergeAll(hostProvidersLayer, spendAndUsageLayer(db, spendsPath, dryRun))

/** Complete Layer for running the backfill command from parsed CLI arguments. */
export const cliLayer = (args: Args) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath, spendsPath } = yield* resolvePaths(args)
      const { db, messages } = yield* loadMessages(dbPath)
      return Layer.mergeAll(storeLayer(db, spendsPath, args.dryRun), Layer.succeed(LoadedMessages, LoadedMessages.of({ messages })))
    }),
  ).pipe(Layer.provide(BunServices.layer))

/** Run the backfill command and print counts to stdout. */
export const runCli = Effect.fn("worthBackfill.runCli")(function* (args: Args) {
  const { messages } = yield* LoadedMessages
  const rows = yield* backfillMessages(messages, args.dryRun)
  if (args.json) yield* Console.log(encodeJsonOutput({ dryRun: args.dryRun, providers: rows }))
  else for (const row of rows) yield* Console.log(formatLine(row))
  return rows
})

/** Check catalog consistency at startup without naming any provider. */
export const catalogCount = (): number => PROVIDERS.length

if (import.meta.main) {
  const parsed = argsOf(Bun.argv.slice(2))
  if (Option.isNone(parsed)) {
    Effect.runFork(Console.error(USAGE).pipe(Effect.andThen(Effect.sync(() => void (process.exitCode = 2)))))
  } else {
    Effect.runFork(
      runCli(parsed.value).pipe(
        Effect.provide(cliLayer(parsed.value)),
        Effect.scoped,
        Effect.catchCause((cause) =>
          Console.error(`worth-backfill stopped: ${Cause.pretty(cause)}`).pipe(
            Effect.andThen(Effect.sync(() => void (process.exitCode = 1))),
          ),
        ),
      ),
    )
  }
}
