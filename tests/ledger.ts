// The host's ledger as a test or scenario names it: the `orchestrate` binary (`ORCHESTRATE_BIN`, else
// ~/.local/bin/orchestrate) and a scratch store in the test's own directory. A test never opens the host's ledger: every
// plugin it starts is given `ledgerOptions(<its scratch dir>)`, and the store is the one file there. Every call of the
// binary here names its store (`--store`): one naming none opens, and migrates, the host's.
import { env, spawnSync, which } from "bun"
import { Effect, Option, Schema } from "effect"
import { gitInit } from "./git-repo.ts"
import { QueryAnswer, sessionRowsOf, sessionsSql, sessionsWhere, textAt, unitRowsOf, unitsSql } from "../mods/orchestrate/ledger-store.ts"

/** The `orchestrate` binary the tests run: `ORCHESTRATE_BIN`, else the one installed at ~/.local/bin/orchestrate. */
export const LEDGER_BINARY = Option.getOrElse(Option.fromUndefinedOr(env.ORCHESTRATE_BIN), () => `${Option.getOrElse(Option.fromUndefinedOr(env.HOME), () => "/nonexistent/loop-probe-x")}/.local/bin/orchestrate`)

/** A binary older than the plugins' schema (`ORCHESTRATE_OLD_BIN`, a schema 9 one): the "too old" ledger; nothing there when unset. */
export const OLD_LEDGER_BINARY = Option.getOrElse(Option.fromUndefinedOr(env.ORCHESTRATE_OLD_BIN), () => "/nonexistent/loop-probe-x/orchestrate-v9")

/** Whether this host has the binary, runnable; a test that needs it skips, by name, without it. */
export const hasLedgerBinary = (): boolean => Option.isSome(Option.fromNullishOr(which(LEDGER_BINARY)))

/**
 * Whether `binary` knows projects (schema 11): the plugin uses no older one, so a law that needs it skips without it.
 * Asked of a store in memory: the binary opens, and migrates, its default store on any call naming none, `-h` included.
 */
export const ledgerKnowsProjects = (binary: string = LEDGER_BINARY): boolean =>
  Option.isSome(Option.fromNullishOr(which(binary))) && spawnSync([binary, "--store", ":memory:", "project-resolve", "-h"]).exitCode === 0

/** The origin a test checkout of project `key` has: no real host, only a name the binary resolves. */
export const projectRemote = (key: string): string => `https://example.invalid/${key}.git`

/** A git checkout at `checkout` whose origin is `remote`: what the binary resolves a project from. */
export const checkoutAt = (checkout: string, remote: string): string => {
  spawnSync(["mkdir", "-p", checkout])
  gitInit(checkout, ["-q"])
  spawnSync(["git", "remote", "add", "origin", remote], { cwd: checkout })
  return checkout
}

/**
 * Project `key` on the scratch store `store` (`project-set`, as the owner registers one): a checkout whose origin is
 * `remote` (by default `projectRemote(key)`) resolves to it. Why it failed, when it did (a store the binary refuses).
 * The plugin never names a project; a test registers the ones its checkouts are in.
 */
export const ledgerProject = (store: string, key: string, binary: string = LEDGER_BINARY, remote: string = projectRemote(key)): Option.Option<string> => {
  const run = spawnSync([binary, "--store", store, "project-set", "-actor", "test", "-command-id", `project:${key}`, "-key", key, "-remote", remote], { stdout: "pipe", stderr: "pipe" })
  return Option.liftPredicate(`project-set ${key} on ${store} failed: ${run.stderr.toString()}`, () => run.exitCode !== 0)
}

/**
 * The project a drive scenario's sessions are in: its project `directory` given an origin (a git checkout made if it is
 * none) and project `key` registered for that origin on the scratch store in `dir`; a failure to register is a defect.
 */
export const inLedgerProject = (dir: string, directory: string, key: string = "scenario"): Effect.Effect<void> =>
  Effect.suspend(() => {
    checkoutAt(directory, projectRemote(key))
    return Option.match(ledgerProject(ledgerStoreIn(dir), key), { onNone: () => Effect.void, onSome: (why) => Effect.die(why) })
  })

/** The scratch store in `dir`. */
export const ledgerStoreIn = (dir: string): string => `${dir.replace(/\/+$/, "")}/ledger.db`

/** A plugin's ledger options for a test whose scratch directory is `dir`: its store there, and the binary. */
export const ledgerOptions = (dir: string, binary: string = LEDGER_BINARY) => ({ ledgerStore: ledgerStoreIn(dir), ledgerBinary: binary })

const decodeAnswer = Schema.decodeUnknownSync(Schema.fromJsonString(QueryAnswer))

/** What the binary answers `sql` on the scratch store in `dir`, read-only, as the plugin's own reads do. */
export const ledgerQuery = (dir: string, sql: string): QueryAnswer => {
  const run = spawnSync([LEDGER_BINARY, "--store", ledgerStoreIn(dir), "query", "-sql", sql], { stdout: "pipe", stderr: "pipe" })
  return decodeAnswer(run.stdout.toString())
}

/** Every session the scratch store in `dir` holds, as the plugin reads them. */
export const ledgerSessions = (dir: string) => sessionRowsOf(ledgerQuery(dir, sessionsSql(sessionsWhere({}))))

/** Every unit of `repo` the scratch store in `dir` holds. */
export const ledgerUnits = (dir: string, repo: string) => unitRowsOf(ledgerQuery(dir, unitsSql(repo)))

/** Each event row's kind and summary, oldest first. */
export const ledgerEvents = (dir: string) =>
  ledgerQuery(dir, "SELECT kind, summary FROM event_log ORDER BY id").rows.map((row) => ({
    kind: Option.getOrElse(textAt(row, 0), () => ""),
    summary: Option.getOrElse(textAt(row, 1), () => ""),
  }))
