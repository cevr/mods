// The host's keep.tokens as the live plugin reads it: the same setting the fork's config loader resolves for the
// session's location (host-keep.ts), from the process environment, the config files and state beside the executable,
// macOS managed preferences and the host's well-known config sources in its database. The plugin context carries no
// config or database service, so this platform adapter reads the host's process state directly, synchronously and
// read-only; anything it cannot read for certain answers a failure and a root does not fold.
import { Database } from "bun:sqlite"
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { resolve as resolvePath } from "node:path"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { Effect, Layer, Option, Result, Schema } from "effect"
import {
  resolveTailTokens,
  wellKnownDatabasePath,
  wellKnownStateFromStored,
  type HostKeepEnv,
  type HostKeepFiles,
  type HostKeepInput,
  type WellKnownState,
} from "../host-keep.ts"
import { HostKeep } from "../service.ts"

/** What the plugin context tells the adapter of one session and the host process. */
export interface Port {
  readonly session: (sessionID: string) => Effect.Effect<{ readonly directory: string; readonly projectID: string }, unknown>
  readonly channel: string
  readonly consoleActive: Effect.Effect<boolean>
}

const WELLKNOWN_KEY = "wellknown:sources"
const decodeRow = Schema.decodeUnknownOption(Schema.Struct({ value: Schema.String }))

const env: HostKeepEnv = {
  get: (name) => Option.fromUndefinedOr(process.env[name]),
}

const tryStat = Option.liftThrowable((path: string) => statSync(path))
const tryReadText = Option.liftThrowable((path: string) => readFileSync(path, "utf8"))
const tryReadDirectory = Option.liftThrowable((path: string) => readdirSync(path))
const tryRealpath = Option.liftThrowable((path: string) => realpathSync(resolvePath(path)))
const tryOpenDatabase = Option.liftThrowable((path: string) => new Database(path, { readonly: true, create: false }))
const tryStored = Option.liftThrowable((db: Database) => db.query("select value from kv where key = ?").get(WELLKNOWN_KEY))
const tryClose = Option.liftThrowable((db: Database) => db.close())

const files: HostKeepFiles = {
  readText: tryReadText,
  isFile: (path) => Option.exists(tryStat(path), (stat) => stat.isFile()),
  isDir: (path) => Option.exists(tryStat(path), (stat) => stat.isDirectory()),
  exists: (path) => Option.isSome(tryStat(path)),
  resolve: (path) => Option.getOrElse(tryRealpath(path), () => resolvePath(path)),
  readDirectory: tryReadDirectory,
}

/** The well-known sources state in the host's database at `path`: none when absent or empty, unknown when unread. */
const wellKnownStateAt = (path: string): WellKnownState => {
  if (path === ":memory:") return "unknown"
  const opened = tryOpenDatabase(path)
  if (Option.isNone(opened)) return "unknown"
  const db = opened.value
  const queried = tryStored(db)
  tryClose(db)
  return Option.match(queried, {
    onNone: () => "unknown",
    onSome: (raw) =>
      Option.match(Option.fromNullishOr(raw), {
        onNone: () => "none",
        onSome: (found) =>
          Option.match(decodeRow(found), {
            onNone: () => "none",
            onSome: (row) => wellKnownStateFromStored(Option.some(row.value)),
          }),
      }),
  })
}

const inputOf = (
  session: { readonly directory: string; readonly projectID: string },
  channel: string,
  consoleActive: boolean,
): HostKeepInput => {
  const osHome = TuiDirs.dirs().home
  const cwd = process.cwd()
  return {
    directory: session.directory,
    projectID: Option.some(session.projectID),
    channel,
    env,
    platform: process.platform,
    osHome,
    cwd,
    execPath: process.execPath,
    consoleActive,
    wellknown: wellKnownStateAt(wellKnownDatabasePath({ env, channel, osHome, cwd })),
    files,
  }
}

/** The host's HostKeep over the plugin context's reads of a session. */
export const layer = (port: Port): Layer.Layer<HostKeep> =>
  Layer.succeed(
    HostKeep,
    HostKeep.of({
      tailTokens: (sessionID) =>
        Effect.all(
          { session: Effect.result(port.session(sessionID)), console: Effect.result(port.consoleActive) },
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap(({ session, console }) =>
            Result.match(session, {
              onFailure: () => Effect.fail("the session could not be read"),
              onSuccess: (found) =>
                Result.match(console, {
                  onFailure: () => Effect.fail("the Console connection could not be read"),
                  onSuccess: (active) => Effect.fromResult(resolveTailTokens(inputOf(found, port.channel, active))),
                }),
            }),
          ),
        ),
    }),
  )
