// The change mark of a scratch record (a test's or the simulated host's file, record.ts `layerScratch`), kept with SQLite
// alone: every call answers in place, so nothing waits on the platform. The live mark (filestore/record-file.ts) is read
// and written by the platform's own file calls, which answer when the disk does; a simulated world does not wait for
// that, and a plugin's stop reads the mark. The mark's time is the writer's clock, never the disk's.
import { Database } from "bun:sqlite"
import { Clock, Effect, Layer, Option } from "effect"
import { markOf } from "../filestore/record-file.ts"
import { RecordFile } from "../retention-index.ts"

/** `use` on the mark's file, opened for that one call. */
const onMark = <A>(path: string, create: boolean, use: (db: Database) => A) =>
  Effect.acquireUseRelease(
    Effect.try(() => new Database(markOf(path), { readwrite: true, create, strict: true })),
    (db) => Effect.try(() => use(db)),
    (db) => Effect.sync(() => db.close()),
  )

/** When the scratch record at `path` last changed, epoch ms by its writer's clock; none when never marked. */
const changedAt = (path: string) =>
  onMark(path, false, (db) => db.query<{ at: number }, []>("SELECT at FROM changed").get()).pipe(
    Effect.option,
    Effect.map((read) => Option.map(Option.flatMap(read, Option.fromNullishOr), (row) => row.at)),
  )

/** Marks the scratch record at `path` changed now. */
const touch = (path: string) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    onMark(path, true, (db) => {
      db.run("PRAGMA synchronous = OFF")
      db.run("CREATE TABLE IF NOT EXISTS changed (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL) STRICT")
      db.run("INSERT INTO changed (id, at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at", [now])
    }),
  )

/** The scratch record at `path`, its mark beside it. */
export const layerScratch = (path: string) =>
  Layer.succeed(
    RecordFile,
    RecordFile.of({
      path: Option.some(path),
      changedAt,
      touch: Effect.catchCause(touch(path), (cause) => Effect.logWarning("orchestrate: the record's change mark was not written", { cause })),
    }),
  )
