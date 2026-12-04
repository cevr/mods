// The scratch server's session store, read and written while the server is stopped (the runner's
// `restart(knobs, whileStopped)`): where it is, and a session tree made old in it.
import { Database } from "bun:sqlite"
import { Array as Arr, Effect, FileSystem, Option, Path } from "effect"
import { ScenarioFailed } from "./scenario.ts"

export const DAY_MS = 86_400_000

const failed = (step: string) => (cause: unknown) => new ScenarioFailed({ step, reason: String(cause) })

export const sqlite = <A>(step: string, file: string, readonly: boolean, body: (db: Database) => A) =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => new Database(file, { readonly }), catch: failed(step) }),
    (db) => Effect.try({ try: () => body(db), catch: failed(step) }),
    (db) => Effect.sync(() => db.close()),
  )

/** The scratch server's session store: the one `.db` under its home holding `session_v2`. */
export const storeOf = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const share = path.join(home, ".local/share")
    const files = (yield* fs.readDirectory(share, { recursive: true }).pipe(Effect.mapError(failed("store")))).filter((file) => file.endsWith(".db")).map((file) => path.join(share, file))
    const held = yield* Effect.filter(files, (file) =>
      sqlite("store", file, true, (db) => db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").all().length > 0).pipe(Effect.orElseSucceed(() => false)),
    )
    return yield* Option.match(Arr.head(held), { onNone: () => Effect.fail(new ScenarioFailed({ step: "store", reason: `no session store under ${share}` })), onSome: Effect.succeed })
  })

/** Sets every time of each session to `at` (busy just before idle: quiet, not running). */
export const age = (file: string, ids: ReadonlyArray<string>, at: number) =>
  sqlite("age", file, false, (db) => {
    const set = db.query("UPDATE session_v2 SET time_created = ?, time_updated = ?, time_busy = ?, time_idle = ?, time_viewed = NULL WHERE id = ?")
    for (const id of ids) set.run(at, at, at - 1000, at, id)
  })
