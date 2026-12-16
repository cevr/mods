// RetentionLedger over the host's memory file (bun:sqlite), beside the notes (store.ts opens it): the lease one copy
// of the plugin holds to run retention passes, and the trees a pass set out to remove, kept after they went so recall
// can say when a session went.
import type { Database } from "bun:sqlite"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { parseRange } from "../recall.ts"
import { MemoryStoreFailed, RetentionLedger } from "../service.ts"

export const LEDGER_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS retention_lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, until INTEGER NOT NULL)",
  // One row per session of a tree a pass set out to remove; `removed` is null until that session is gone.
  `CREATE TABLE IF NOT EXISTS retention_removed (
    session TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    intended INTEGER NOT NULL,
    removed INTEGER
  )`,
  "CREATE INDEX IF NOT EXISTS retention_removed_root ON retention_removed (root)",
  // Where the last pass stopped among the stale trees; no row starts from the oldest.
  "CREATE TABLE IF NOT EXISTS retention_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), newest INTEGER NOT NULL, root TEXT NOT NULL)",
  // When the last pass ran while the host was busy; none runs one a minute at most.
  "CREATE TABLE IF NOT EXISTS retention_busy (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)",
]

const messageOf = (cause: unknown) => String(cause)

/** A note's ranges column: a JSON list of ranges, or empty for none. */
const RangesColumn = Schema.fromJsonString(Schema.Array(Schema.String))
const decodeRanges = Schema.decodeUnknownOption(RangesColumn)

/** The ranges column as its list; empty, or a value that does not decode, names none. */
export const rangesOf = (raw: string): ReadonlyArray<string> => Option.getOrElse(decodeRanges(raw), (): ReadonlyArray<string> => [])

/** A note's ranges as the column keeps them: empty for none. */
export const rangesText = (ranges: ReadonlyArray<string>): string => Arr.match(ranges, { onEmpty: () => "", onNonEmpty: Schema.encodeSync(RangesColumn) })

export const make = (db: Database): RetentionLedger["Service"] => {
  const run = <A>(name: string, body: () => A) =>
    Effect.try({ try: body, catch: (cause) => new MemoryStoreFailed({ message: `retention ${name}: ${messageOf(cause)}` }) })
  return RetentionLedger.of({
    claim: (holder, now, ttl) =>
      run("claim", () =>
        db
          .query(
            `INSERT INTO retention_lease (id, holder, until) VALUES (1, ?, ?)
             ON CONFLICT (id) DO UPDATE SET holder = excluded.holder, until = excluded.until
             WHERE retention_lease.holder = excluded.holder OR retention_lease.until <= ?`,
          )
          .run(holder, now + ttl, now).changes > 0,
      ),
    intend: (tree, now) =>
      run("intend", () =>
        db.transaction(() => {
          const insert = db.query("INSERT OR IGNORE INTO retention_removed (session, root, intended, removed) VALUES (?, ?, ?, NULL)")
          for (const id of tree.ids) insert.run(id, tree.root, now)
        })(),
      ),
    unfinished: run("unfinished", () => {
      const rows = db
        .query<{ root: string; session: string }, []>("SELECT root, session FROM retention_removed WHERE removed IS NULL ORDER BY intended, root, session")
        .all()
      const roots = [...new Set(rows.map((row) => row.root))]
      return roots.map((root) => ({ root, ids: rows.filter((row) => row.root === root).map((row) => row.session) }))
    }),
    gone: (sessionIDs, now) =>
      run("gone", () =>
        db.transaction(() => {
          const mark = db.query("UPDATE retention_removed SET removed = ? WHERE session = ? AND removed IS NULL")
          for (const id of sessionIDs) mark.run(now, id)
        })(),
      ),
    cursor: run("cursor", () => Option.fromNullishOr(db.query<{ newest: number; root: string }, []>("SELECT newest, root FROM retention_cursor WHERE id = 1").get())),
    advance: (cursor) =>
      run("advance", () =>
        Option.match(cursor, {
          onNone: () => void db.query("DELETE FROM retention_cursor").run(),
          onSome: (at) => void db.query("INSERT INTO retention_cursor (id, newest, root) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET newest = excluded.newest, root = excluded.root").run(at.newest, at.root),
        }),
      ),
    busyAt: run("busyAt", () => Option.map(Option.fromNullishOr(db.query<{ at: number }, []>("SELECT at FROM retention_busy WHERE id = 1").get()), (row) => row.at)),
    markBusy: (at) =>
      run("markBusy", () =>
        void db.query("INSERT INTO retention_busy (id, at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at").run(at),
      ),
    noted: run("noted", () => {
      const rows = db.query<{ ranges: string }, []>("SELECT ranges FROM notes WHERE ranges != ''").all()
      return new Set(rows.flatMap((row) => rangesOf(row.ranges).flatMap((range) => Option.toArray(Option.map(parseRange(range), (parsed) => parsed.sessionID)))))
    }),
    removedAt: (sessionID) =>
      run("removedAt", () =>
        Option.map(
          Option.fromNullishOr(db.query<{ removed: number }, [string]>("SELECT removed FROM retention_removed WHERE session = ? AND removed IS NOT NULL").get(sessionID)),
          (row) => row.removed,
        ),
      ),
  })
}
