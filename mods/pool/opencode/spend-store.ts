// The kept tokens (provider/service.ts's SpendStore) in one SQLite file per
// host, beside the pool's other state (`<state>/opencode-pool/spends.db`, the
// directory of the limit tally's file): every copy of the plugin on the host
// records into it, each write one transaction. A spend is a row under its id
// (the stored message's): the same request recorded twice, by two copies, two
// hosts or a backfill after the live tally, is one row, and of two copies that
// differ the row keeps the one with more tokens (then the later, then by
// account, family and kind: a total order, so what it holds never depends on
// the order the copies came in). An account keeps its spends back
// USAGE_RETAIN_MS from its newest one: a write removes the older ones of each
// account it touched. A process that stops in the middle of a write loses that
// write alone (SQLite rolls the open transaction back when the file is next
// opened), and recording it again adds it once. The store's revision is
// SQLite's own data_version, read on one connection held open for it: every
// commit by any writer moves it, so a reader can tell that nothing changed
// without reading a spend.
//
// The file is opened for each call and closed after it, so a file another copy
// replaced, or one that cannot be opened for a while, is read as it is now. Its
// directory is made through the host's file system.
import { Database } from "bun:sqlite"
import { Array as Arr, Effect, FileSystem, Layer, Option, Order, Path, Predicate, Schema } from "effect"
import { AccountId, Spend, TOKEN_KINDS, USAGE_RETAIN_MS } from "../provider/domain.ts"
import { SpendStore, UsageStoreUnavailable } from "../provider/service.ts"

/** The store's file name, in the directory of the limit tally's file: one per host, as the tally's is. */
export const FILE = "spends.db"

/** The store's version: a file of another version is not read or written. */
export const VERSION = 1

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS spends (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    account TEXT NOT NULL,
    family TEXT NOT NULL,
    at REAL NOT NULL,
    input REAL NOT NULL,
    cache_write REAL NOT NULL,
    cache_read REAL NOT NULL,
    output REAL NOT NULL,
    total REAL NOT NULL
  ) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS spends_by_account ON spends (provider, account, at)",
]

/**
 * One spend, kept unless the row holds a fuller copy: the greater by total,
 * at, account, family, then each kind in a price row's order.
 */
const UPSERT = `INSERT INTO spends (id, provider, account, family, at, input, cache_write, cache_read, output, total)
  VALUES ($id, $provider, $account, $family, $at, $input, $cacheWrite, $cacheRead, $output, $total)
  ON CONFLICT (id) DO UPDATE SET
    provider = excluded.provider, account = excluded.account, family = excluded.family, at = excluded.at,
    input = excluded.input, cache_write = excluded.cache_write, cache_read = excluded.cache_read, output = excluded.output, total = excluded.total
  WHERE (excluded.total, excluded.at, excluded.account, excluded.family, excluded.input, excluded.cache_write, excluded.cache_read, excluded.output)
      > (spends.total, spends.at, spends.account, spends.family, spends.input, spends.cache_write, spends.cache_read, spends.output)`

/**
 * A count of writes by provider, moved in the transaction of every write of
 * its spends. This store no longer reads it (see `revision`: a writer that
 * does not move it, an older one or a hand's DELETE, would be missed); it is
 * still moved for the readers of mods 47ad3f1a, which read it, while any of
 * them still runs on a host. No reader needs it once none does.
 */
const REVISION_TABLE = "CREATE TABLE IF NOT EXISTS revision (provider TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID"
const BUMP = "INSERT INTO revision (provider, n) VALUES ($provider, 1) ON CONFLICT (provider) DO UPDATE SET n = n + 1"
/** Moves, on one connection, each time any other connection commits to the file: SQLite's own count, which every writer moves. */
const DATA_VERSION = "PRAGMA data_version"

/** An account's spends older than the retention of its newest one. */
const FORGET = `DELETE FROM spends WHERE provider = $provider AND account = $account
  AND at < (SELECT MAX(at) FROM spends WHERE provider = $provider AND account = $account) - $retain`

const SINCE = "SELECT id, provider, account, family, at, input, cache_write, cache_read, output FROM spends WHERE provider = $provider AND at >= $since"
/** The spends under the ids (a JSON array), each read by its key. */
const idsText = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const BY_IDS = `SELECT spends.id, spends.provider, spends.account, spends.family, spends.at, spends.input, spends.cache_write, spends.cache_read, spends.output
  FROM json_each($ids) AS asked CROSS JOIN spends ON spends.id = asked.value WHERE spends.provider = $provider AND spends.at >= $since`
/**
 * The accounts with a spend from `since` on, by seeks in the index (provider, account, at): the next account after
 * each, then its newest spend's time. No row of a spend is read, and the cost is the accounts', not the spends'.
 */
const ACCOUNTS = `WITH RECURSIVE seen(account) AS (
    SELECT MIN(account) FROM spends WHERE provider = $provider
    UNION ALL
    SELECT (SELECT MIN(account) FROM spends WHERE provider = $provider AND account > seen.account) FROM seen WHERE seen.account IS NOT NULL
  )
  SELECT account FROM seen WHERE account IS NOT NULL
    AND (SELECT MAX(at) FROM spends WHERE provider = $provider AND account = seen.account) >= $since
  ORDER BY account`

/**
 * A provider's spends by time, so a span (`since`) reads its own rows and no others: without it a read of the last
 * minute read every spend of the provider's 35 days (measured: 68 ms for none of 200k). An index only, which a build
 * from before neither reads nor needs: the file's version stays.
 */
const BY_TIME = "CREATE INDEX IF NOT EXISTS spends_by_time ON spends (provider, at)"

interface Row {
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
const spendOf = (row: Row) =>
  decodeSpend({
    id: row.id,
    provider: row.provider,
    account: row.account,
    family: row.family,
    at: row.at,
    tokens: { input: row.input, cacheWrite: row.cache_write, cacheRead: row.cache_read, output: row.output },
  })

const total = (spend: Spend) => TOKEN_KINDS.reduce((sum, kind) => sum + spend.tokens[kind], 0)
const oldestFirst = Order.combine(Order.mapInput(Order.Number, (spend: Spend) => spend.at), Order.mapInput(Order.String, (spend: Spend) => spend.id))

const messageOf = (cause: unknown) => Option.getOrElse(Option.map(Option.liftPredicate(cause, Predicate.isError), (error) => error.message), () => String(cause))

/** The file's version, its tables made the first time. */
const prepare = (db: Database) =>
  Effect.try(() => {
    db.run("PRAGMA busy_timeout = 5000")
    db.run("PRAGMA journal_mode = WAL")
    const version = Option.getOrElse(Option.map(Option.fromNullishOr(db.query<{ readonly user_version: number }, []>("PRAGMA user_version").get()), (row) => row.user_version), () => 0)
    Option.match(Option.liftPredicate(version, (each) => each === 0), {
      onNone: () => {},
      onSome: () =>
        db.transaction(() => {
          for (const statement of SCHEMA) db.run(statement)
          db.run(`PRAGMA user_version = ${VERSION}`)
        }).immediate(),
    })
    return Option.getOrElse(Option.liftPredicate(version, (each) => each !== 0), () => VERSION)
  })

/**
 * The store in the file `locate` names: its directory is made through the
 * host's file system, which the plugin's host gives every server plugin
 * (`Plugin.Environment`); where none is given, it cannot be read or written.
 */
const make = (locate: (paths: Path.Path) => string) =>
  Layer.effect(
    SpendStore,
    Effect.gen(function* () {
      const host = Option.all({ fs: yield* Effect.serviceOption(FileSystem.FileSystem), paths: yield* Effect.serviceOption(Path.Path) })
      const named = Option.getOrElse(Option.map(host, ({ paths }) => locate(paths)), () => "(no file system)")
      /** Run `work` on the file, opened for it and closed after; `what` says what failed. */
      const using = <A>(what: string, work: (db: Database) => A): Effect.Effect<A, UsageStoreUnavailable> =>
        Effect.scoped(
          Effect.gen(function* () {
            const { fs, paths } = yield* Effect.fromOption(host).pipe(Effect.mapError(() => "the host gives the plugin no file system"))
            yield* fs.makeDirectory(paths.dirname(named), { recursive: true })
            const db = yield* Effect.acquireRelease(Effect.try(() => new Database(named, { create: true, strict: true })), (open) => Effect.sync(() => open.close()))
            const version = yield* prepare(db)
            yield* Effect.filterOrFail(Effect.succeed(version), (each) => each === VERSION, (each) => `the file is of version ${each}, not ${VERSION}`)
            yield* Effect.try(() => db.run(BY_TIME))
            return yield* Effect.try(() => work(db))
          }),
        ).pipe(Effect.mapError((cause) => new UsageStoreUnavailable({ message: `the spend store ${named} could not be ${what}: ${messageOf(cause)}` })))

      /**
       * The revision: SQLite's data_version on one connection held open for
       * it, which writes nothing. Any commit by any other connection to the
       * file (this store's writes, an older plugin's, a hand's DELETE, another
       * process's) moves it, so the same value means the same rows. The file's
       * identity (device, inode) is read each time: another file at the path
       * (replaced, or made anew) opens a new connection, and the count of
       * connections opened is part of the value, so no two files share one.
       * No file yet: "absent", until there is one.
       */
      const watched = { at: Option.none<{ readonly identity: string; readonly db: Database }>(), opened: 0 }
      const unwatch = () => {
        Option.match(watched.at, { onNone: () => {}, onSome: ({ db }) => db.close() })
        watched.at = Option.none()
      }
      yield* Effect.addFinalizer(() => Effect.sync(unwatch))
      const revision: Effect.Effect<string, UsageStoreUnavailable> = Effect.gen(function* () {
        const { fs } = yield* Effect.fromOption(host).pipe(Effect.mapError(() => "the host gives the plugin no file system"))
        const info = yield* Effect.option(fs.stat(named))
        return yield* Option.match(info, {
          onNone: () => Effect.succeed("absent"),
          onSome: (file) =>
            Effect.try(() => {
              const identity = `${file.dev}:${Option.getOrElse(Option.map(file.ino, String), () => "-")}`
              const db = Option.getOrElse(Option.filter(watched.at, (each) => each.identity === identity), () => {
                unwatch()
                const opened = { identity, db: new Database(named, { create: false, strict: true }) }
                watched.at = Option.some(opened)
                watched.opened += 1
                return opened
              }).db
              const version = Option.getOrElse(Option.map(Option.fromNullishOr(db.query<{ readonly data_version: number }, []>(DATA_VERSION).get()), (row) => row.data_version), () => 0)
              return `${watched.opened}:${version}`
            }),
        })
      }).pipe(Effect.mapError((cause) => new UsageStoreUnavailable({ message: `the spend store ${named} could not be read: ${messageOf(cause)}` })))

      return SpendStore.of({
        record: (spends) =>
          Effect.forEach(
            Option.toArray(Option.liftPredicate(spends, Arr.isReadonlyArrayNonEmpty)),
            (some) =>
              using("written", (db) => {
                const upsert = db.prepare(UPSERT)
                const forget = db.prepare(FORGET)
                db.transaction(() => {
                  db.run(REVISION_TABLE)
                  const bump = db.prepare(BUMP)
                  for (const provider of Arr.dedupe(some.map((spend) => spend.provider))) bump.run({ provider })
                  for (const spend of some)
                    upsert.run({
                      id: spend.id, provider: spend.provider, account: spend.account, family: spend.family, at: spend.at,
                      input: spend.tokens.input, cacheWrite: spend.tokens.cacheWrite, cacheRead: spend.tokens.cacheRead, output: spend.tokens.output,
                      total: total(spend),
                    })
                  for (const each of Arr.dedupeWith(some, (one, other) => one.provider === other.provider && one.account === other.account))
                    forget.run({ provider: each.provider, account: each.account, retain: USAGE_RETAIN_MS })
                }).immediate()
              }),
            { discard: true },
          ),
        revision: () => revision,
        since: (provider, since) =>
          using("read", (db) =>
            Arr.sort(db.query<Row, [{ provider: string; since: number }]>(SINCE).all({ provider, since }).flatMap((row) => Option.toArray(spendOf(row))), oldestFirst),
          ),
        byIds: (provider, ids, since) =>
          using("read", (db) =>
            Arr.sort(
              db.query<Row, [{ provider: string; ids: string; since: number }]>(BY_IDS).all({ provider, ids: idsText(Arr.dedupe(ids)), since }).flatMap((row) => Option.toArray(spendOf(row))),
              oldestFirst,
            ),
          ),
        accounts: (provider, since) =>
          using("read", (db) => db.query<{ readonly account: string }, [{ provider: string; since: number }]>(ACCOUNTS).all({ provider, since }).map((row) => AccountId.make(row.account))),
      })
    }),
  )

/** The store in the file at `path`. */
export const layer = (path: string) => make(() => path)

/** The host's store: its file in the directory of the limit tally's file `limitsFile`. */
export const beside = (limitsFile: string) => make((paths) => paths.join(paths.dirname(limitsFile), FILE))
