// The host's ledger as a test or scenario names it: the `orchestrate` binary (`ORCHESTRATE_BIN`, else
// ~/.local/bin/orchestrate) and a scratch store in the test's own directory. A test never opens the host's ledger: every
// plugin it starts is given `ledgerOptions(<its scratch dir>)`, and the store is the one file there.
import { env, spawnSync, which } from "bun"
import { Option, Schema } from "effect"
import { QueryAnswer, sessionRowsOf, sessionsSql, sessionsWhere, textAt, unitRowsOf, unitsSql } from "../mods/orchestrate/ledger-store.ts"

/** The `orchestrate` binary the tests run: `ORCHESTRATE_BIN`, else the one installed at ~/.local/bin/orchestrate. */
export const LEDGER_BINARY = Option.getOrElse(Option.fromUndefinedOr(env.ORCHESTRATE_BIN), () => `${Option.getOrElse(Option.fromUndefinedOr(env.HOME), () => "/nonexistent/loop-probe-x")}/.local/bin/orchestrate`)

/** Whether this host has the binary, runnable; a test that needs it skips, by name, without it. */
export const hasLedgerBinary = (): boolean => Option.isSome(Option.fromNullishOr(which(LEDGER_BINARY)))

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
