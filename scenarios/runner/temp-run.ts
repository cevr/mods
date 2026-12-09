// The run folder a scenario run makes under the temp dir when no `--run` is given, and who removes it. The run that made
// it removes it whole as it ends: a pass, a fail, or an interrupt (SIGINT, or SIGTERM from a time limit's wrapper; both
// end the run's scope). A run killed outright (SIGKILL) cannot, so each folder holds its maker's pid in `OWNER`, and
// every run sweeps, as it starts, the folders of its prefix whose maker is gone: the pid no process has, or (a folder
// from before the pid file) last changed more than `STALE` ago. A folder whose maker still runs is never touched, and
// a name alone never takes one. A `--run` folder is the caller's: it is made, marked `CALLERS`, kept and never swept.
// Every run sweeps, a `--run` one too (the verifier's runs all give one).
import * as os from "node:os"
import { Clock, Duration, Effect, FileSystem, Option, Path, Schema } from "effect"
import { exec } from "./server.ts"

/** The file in a run folder that names the process that made it. */
export const OWNER = ".owner-pid"

/** The file in a caller's `--run` folder: the sweep never takes one, whatever its name or age. */
export const CALLERS = ".callers-run"

/** A folder without an owner file is taken for left behind only past this age. */
export const STALE = Duration.hours(6)

const ErrorCode = Schema.Struct({ code: Schema.String })
const decodeCode = Schema.decodeUnknownOption(ErrorCode)

/** Whether a process has `pid`: signal 0 checks without signalling; only "no such process" says none. */
export const alive = (pid: number) =>
  Effect.try({ try: () => process.kill(pid, 0), catch: (error) => error }).pipe(
    Effect.as(true),
    Effect.catch((error) => Effect.succeed(Option.exists(decodeCode(error), (said) => said.code !== "ESRCH"))),
  )

/** A folder and everything in it, read-only parts included (a Go module cache is). */
const removeAll = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* exec("cleanup", "/bin/chmod", ["-R", "u+w", dir], { cwd: "/", env: {} }).pipe(Effect.ignore)
    yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
  })

/** Whether `dir`'s maker is gone: its recorded pid is dead, or it has no pid file and is older than `STALE`. */
const leftBehind = (dir: string, now: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const info = yield* fs.stat(dir)
    if (info.type !== "Directory") return false
    if (yield* fs.exists(path.join(dir, CALLERS))) return false
    const recorded = yield* fs.readFileString(path.join(dir, OWNER)).pipe(Effect.option)
    return yield* Option.match(recorded, {
      onNone: () => Effect.succeed(Option.exists(info.mtime, (mtime) => now - mtime.getTime() > Duration.toMillis(STALE))),
      onSome: (text) => {
        const pid = Number.parseInt(text.trim(), 10)
        // An owner file that names no pid is one being written: its maker is taken to run.
        if (!Number.isInteger(pid) || pid <= 0) return Effect.succeed(false)
        return Effect.map(alive(pid), (live) => !live)
      },
    })
  }).pipe(Effect.orElseSucceed(() => false))

/** Removes each `<tmp>/<prefix>*` folder whose maker is gone; answers the folders it removed. */
export const sweep = (tmp: string, prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* fs.readDirectory(tmp).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const now = yield* Clock.currentTimeMillis
    const gone = yield* Effect.filter(
      names.filter((name) => name.startsWith(prefix)).map((name) => path.join(tmp, name)),
      (dir) => leftBehind(dir, now),
      { concurrency: 8 },
    )
    yield* Effect.forEach(gone, removeAll, { discard: true, concurrency: 4 })
    return gone
  })

/**
 * The run's folder, after a sweep of the left-behind ones: the caller's `given` one, made if missing and kept; else a
 * new `<prefix>*` folder under the temp dir with this process's pid in it, removed whole as the scope ends.
 */
export const runFolder = (prefix: string, given: Option.Option<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const tmp = yield* Effect.sync(() => os.tmpdir())
    yield* sweep(tmp, prefix)
    if (Option.isSome(given)) {
      const dir = path.resolve(given.value)
      yield* fs.makeDirectory(dir, { recursive: true })
      yield* fs.writeFileString(path.join(dir, CALLERS), "")
      return { dir, owned: false }
    }
    const dir = yield* Effect.acquireRelease(fs.makeTempDirectory({ directory: tmp, prefix }), removeAll)
    yield* fs.writeFileString(path.join(dir, OWNER), `${process.pid}\n`)
    return { dir, owned: true }
  })
