// One ledger for every project on a host (schema 11), over the real binary on a scratch store: each call is made as
// its checkout sees it, the binary resolves the project from the checkout's git origin, and a session sees only its
// own project's rows. The laws need a binary that knows projects (`ORCHESTRATE_BIN`, else ~/.local/bin/orchestrate);
// without one they skip by name. An older binary (`ORCHESTRATE_OLD_BIN`, a schema 9 one) is the "too old" case.
import { describe, expect, test } from "bun:test"
import { env, file, spawnSync } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Context, Effect, Exit, FileSystem, Layer, Option, Schema, Scope } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import * as Ledger from "../ledger-store.ts"
import { LedgerStore, type LedgerUnavailable } from "../service.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const OLD = Option.getOrElse(Option.fromUndefinedOr(env.ORCHESTRATE_OLD_BIN), () => "/nonexistent/loop-probe-x/orchestrate-v9")
const MISSING = "/nonexistent/loop-probe-x/orchestrate"
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Ledger.QueryAnswer))

/** A scratch dir with a store, projects alpha and beta registered on it, and checkouts: two of alpha (a base and a work lane of it), one of beta, and a folder that is no checkout. */
const host = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-projects-" })
  const store = `${dir}/ledger.db`
  for (const key of ["alpha", "beta"]) {
    const failed = ledgerProject(store, key)
    if (Option.isSome(failed)) return yield* Effect.die(failed.value)
  }
  yield* fs.makeDirectory(`${dir}/plain`)
  return {
    dir,
    store,
    alpha: checkoutAt(`${dir}/alpha`, projectRemote("alpha")),
    lane: checkoutAt(`${dir}/work/alpha-lane`, projectRemote("alpha")),
    beta: checkoutAt(`${dir}/beta`, projectRemote("beta")),
    plain: `${dir}/plain`,
  }
})

/** The ledger a plugin at `directory` uses: the server process's one client for `binary` and `store`, held in `scope`. */
const ledgerAt = (scope: Scope.Scope, binary: string, store: string, directory: string) =>
  Effect.map(Layer.buildWithScope(ProcessLedgerStore.fromOptions(Option.some(store), binary, directory).pipe(Layer.provide(BunServices.layer)), scope), (built) => Context.get(built, LedgerStore))

const written = (ledger: LedgerStore["Service"], writes: ReadonlyArray<Ledger.LedgerWrite>) => Effect.andThen(ledger.write(writes), ledger.settled)
/** Each session row the ledger shows: its id, its project and its outcome ("" for none). */
const rowsOf = (ledger: LedgerStore["Service"]) => Effect.map(ledger.sessions(Ledger.sessionsWhere({})), (rows) => rows.map((row) => [row.id, Option.getOrElse(row.repo, () => ""), Option.getOrElse(row.outcome, () => "")]))
/** What `store` holds for `sql`, read through the binary as any reader does (a reader of the file itself races the child's last checkpoint as it ends). */
const stored = (store: string, sql: string) => {
  const run = spawnSync([LEDGER_BINARY, "--store", store, "query", "-sql", sql], { stdout: "pipe", stderr: "pipe" })
  return Option.match(decodeAnswer(run.stdout.toString()), { onNone: () => [[run.stderr.toString()]], onSome: (answer) => answer.rows.map((row) => row.map((_cell, n) => Option.getOrElse(Ledger.textAt(row, n), () => ""))) })
}
const start = (id: string) => Ledger.sessionReport(id, 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" })

if (!real) test.skip(`SKIPPED the project laws: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("one ledger, every project apart", () => {
  platformTest(
    "two sessions in two projects' checkouts on one server write to one store and never see each other's rows",
    Effect.gen(function* () {
      const at = yield* host
      const scope = yield* Scope.make()
      const alpha = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.alpha)
      const beta = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.beta)
      yield* written(alpha, [start("ses_alpha")])
      yield* written(beta, [start("ses_beta")])
      yield* written(alpha, [Ledger.unitOpen({ repo: "alpha", run: "r", unit: "u-alpha" }, Option.none(), Option.none())])
      expect([yield* rowsOf(alpha), yield* rowsOf(beta)]).toEqual([[["ses_alpha", "alpha", ""]], [["ses_beta", "beta", ""]]])
      expect([(yield* alpha.units("beta")).map((unit) => unit.id), (yield* beta.units("alpha")).map((unit) => unit.id)]).toEqual([["u-alpha"], []])
      yield* Scope.close(scope, Exit.void)
      expect(stored(at.store, "SELECT id, repo FROM sessions ORDER BY id")).toEqual([["ses_alpha", "alpha"], ["ses_beta", "beta"]])
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a base checkout and a work lane of it (one origin) are one project: each sees what the other wrote",
    Effect.gen(function* () {
      const at = yield* host
      const scope = yield* Scope.make()
      const base = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.alpha)
      const lane = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.lane)
      yield* written(base, [start("ses_base")])
      yield* written(lane, [start("ses_lane")])
      expect([yield* rowsOf(base), yield* rowsOf(lane)]).toEqual([
        [["ses_base", "alpha", ""], ["ses_lane", "alpha", ""]],
        [["ses_base", "alpha", ""], ["ses_lane", "alpha", ""]],
      ])
      yield* Scope.close(scope, Exit.void)
      expect(stored(at.store, "SELECT key FROM projects ORDER BY key")).toEqual([["alpha"], ["beta"]])
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a session whose directory is no git checkout is in no project: nothing is written, a read says so, and no call fails",
    Effect.gen(function* () {
      const at = yield* host
      const scope = yield* Scope.make()
      const plain = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.plain)
      yield* written(plain, [start("ses_plain"), Ledger.eventRecord({ repo: "plain", run: "r", kind: "denied", unit: Option.none(), summary: "tool=subagent", sourceKey: "k1" })])
      const read: LedgerUnavailable = yield* Effect.flip(plain.sessions(Ledger.sessionsWhere({})))
      expect([read.noProject, read.reason, Option.map(yield* plain.down, (line) => line.startsWith("no project: "))]).toEqual([true, "it has no origin remote", Option.some(true)])
      expect(Ledger.unavailableLine(read)).toBe("no project: it has no origin remote")
      yield* Scope.close(scope, Exit.void)
      expect([stored(at.store, "SELECT id FROM sessions"), stored(at.store, "SELECT id FROM event_log")]).toEqual([[], []])
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a checkout given its origin after a first no-project answer is in its project at once: the next write lands",
    Effect.gen(function* () {
      const at = yield* host
      const scope = yield* Scope.make()
      const later = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.plain)
      yield* written(later, [start("ses_before")])
      checkoutAt(at.plain, projectRemote("beta"))
      yield* written(later, [start("ses_after")])
      expect(yield* rowsOf(later)).toEqual([["ses_after", "beta", ""]])
      yield* Scope.close(scope, Exit.void)
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a session ending in each way records its end under its own project",
    Effect.gen(function* () {
      const at = yield* host
      const scope = yield* Scope.make()
      const alpha = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.lane)
      const beta = yield* ledgerAt(scope, LEDGER_BINARY, at.store, at.beta)
      const ends = ["succeeded", "failed", "stopped", "timed out", "removed"] as const
      const ended = (prefix: string) =>
        ends.flatMap((outcome, n) => [start(`${prefix}_${n}`), Ledger.sessionReport(`${prefix}_${n}`, 2, "end", { ended: "2026-12-03T10:05:00.000Z", outcome })])
      yield* written(alpha, ended("ses_a"))
      yield* written(beta, ended("ses_b"))
      expect(yield* rowsOf(alpha)).toEqual(ends.map((outcome, n) => [`ses_a_${n}`, "alpha", outcome]))
      expect(yield* rowsOf(beta)).toEqual(ends.map((outcome, n) => [`ses_b_${n}`, "beta", outcome]))
      yield* Scope.close(scope, Exit.void)
    }),
    hangGuard("local-pair"),
  )
})

describe.skipIf(!real)("a binary this client cannot use fails no call", () => {
  /** A write and a read through a ledger on `binary`: the write returns, the read's reason, and whether it is a no-project one. */
  const through = (binary: string, store: string, directory: string) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const ledger = yield* ledgerAt(scope, binary, store, directory)
      yield* written(ledger, [start("ses_any")])
      const read = yield* Effect.flip(ledger.sessions(Ledger.sessionsWhere({})))
      yield* Scope.close(scope, Exit.void)
      return [Ledger.unavailableLine(read), read.noProject === true]
    })

  platformTest(
    "missing: ledger unavailable, no binary runs there",
    Effect.gen(function* () {
      const at = yield* host
      const [line, homeless] = yield* through(MISSING, `${at.dir}/other.db`, at.alpha)
      expect([String(line).startsWith(`ledger unavailable: no orchestrate binary runs at ${MISSING}`), homeless]).toEqual([true, false])
    }),
    hangGuard("local-pair"),
  )

  if (file(OLD).size === 0) test.skip(`SKIPPED the older-binary law: no schema 9 binary at ORCHESTRATE_OLD_BIN (${OLD})`, () => {})
  platformTest(
    "older (schema 9, a host not yet upgraded): ledger unavailable, it is too old",
    Effect.gen(function* () {
      if (file(OLD).size === 0) return
      const at = yield* host
      const [line, homeless] = yield* through(OLD, `${at.dir}/old.db`, at.alpha)
      expect([line, homeless]).toEqual([`ledger unavailable: the orchestrate binary at ${OLD} is too old: it has no project-resolve (schema 11 needed)`, false])
    }),
    hangGuard("local-pair"),
  )

  /** The real binary, its schema answer read as `version`: a binary of a later schema. */
  const answering = (dir: string, version: number) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const newer = `${dir}/orchestrate-v${version}`
      yield* fs.writeFileString(
        newer,
        [
          "#!/usr/bin/env bun",
          `const child = Bun.spawn(["${LEDGER_BINARY}", ...Bun.argv.slice(2)], { stdin: "inherit", stdout: "pipe", stderr: "inherit" })`,
          "const lines = child.stdout.pipeThrough(new TextDecoderStream())",
          `for await (const chunk of lines) process.stdout.write(chunk.replaceAll('{\\\\"_tag\\\\":\\\\"CellInt\\\\",\\\\"value\\\\":11}', '{\\\\"_tag\\\\":\\\\"CellInt\\\\",\\\\"value\\\\":${version}}'))`,
          "process.exit(await child.exited)",
        ].join("\n"),
      )
      yield* fs.chmod(newer, 0o755)
      return newer
    })

  platformTest(
    "the next schema (a store at 12, Ergo's changes additive): taken, its rows read",
    Effect.gen(function* () {
      const at = yield* host
      const scope = yield* Scope.make()
      const ledger = yield* ledgerAt(scope, yield* answering(at.dir, 12), at.store, at.alpha)
      yield* written(ledger, [start("ses_next")])
      const read = yield* ledger.sessions(Ledger.sessionsWhere({}))
      yield* Scope.close(scope, Exit.void)
      expect(read.map((row) => row.id)).toEqual(["ses_next"])
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "two schemas on (a store at 13): ledger unavailable, newer than this client takes",
    Effect.gen(function* () {
      const at = yield* host
      const [line, homeless] = yield* through(yield* answering(at.dir, 13), at.store, at.alpha)
      expect([line, homeless]).toEqual(["ledger unavailable: the ledger's store is at schema 13, newer than this client takes (11 to 12)", false])
    }),
    hangGuard("local-pair"),
  )
})
