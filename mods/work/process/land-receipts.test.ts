// @reads all
// @reads-reason computed read at mods/work/process/land-receipts.test.ts: const record = Schema.decodeUnknownSync(LandRecordJson)(readFileSync(join(made.logs, "receipts"
// A land by receipts over real Git in a scratch directory and a scratch ledger (orchestrate run-receipt,
// query, project-resolve): a bare origin, a warm source, its kept Rifts and two Rift clones on their
// branches, the process Landing and the rift tool's handler. Each Rift's receipt is written to the ledger
// (in-memory LedgerCalls seam and, once L0 is merged, the real orchestrate binary on a scratch store); raw
// check logs stay files under logs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join } from "node:path"
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect, test } from "bun:test"
import { LedgerCalls } from "@dotfiles/opencode-orchestrate/ledger-calls"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import { LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"
import { Deferred, Effect, Fiber, Layer, Match, Option, Predicate, Schema, type Scope } from "effect"
import { gitClone, gitInit } from "../../../tests/git-repo.ts"
import { measured } from "../../../tests/hang-guard.ts"
import { LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, ledgerQuery, ledgerStoreIn } from "../../../tests/ledger.ts"
import * as MemoryDebts from "../memory/debts.ts"
import * as MemoryNotices from "../memory/notices.ts"
import * as MemoryRifts from "../memory/rifts.ts"
import * as MemorySessionDirectories from "../memory/session-directories.ts"
import * as MemoryWorkbox from "../memory/workbox.ts"
import * as Model from "../model.ts"
import { CellInt, CellNull, CellText, LandRecordJson, QueryAnswer, ReceiptKind, receiptRowsOf, standing as standingOf } from "../receipt.ts"
import { hold, type LockMode } from "./flock.ts"
import * as ProcessLanding from "./landing.ts"

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Rift Test",
  GIT_AUTHOR_EMAIL: "rift@example.invalid",
  GIT_COMMITTER_NAME: "Rift Test",
  GIT_COMMITTER_EMAIL: "rift@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
}

const sh = (cwd: string, ...argv: ReadonlyArray<string>): string => {
  const ran = Bun.spawnSync([...argv], { cwd, env: { ...process.env, ...GIT_ENV }, stdout: "pipe", stderr: "pipe" })
  expect({ argv, code: ran.exitCode, stderr: ran.stderr.toString() }).toMatchObject({ code: 0 })
  return ran.stdout.toString().trim()
}

const commit = (root: string, file: string, text: string) => {
  writeFileSync(join(root, file), text)
  sh(root, "git", "add", file)
  sh(root, "git", "commit", "-q", "-m", `change ${file}`)
}

/** A check that appends `<name> <checkout>` to `marks`, then exits `code`. */
const marking = (marks: string, name: string, code: number) => `echo "${name} $(pwd)" >> "${marks}"; exit ${code}`

interface StoredRow {
  readonly id: string
  readonly seqOrder: number
  readonly repo: string
  readonly run: string
  readonly kind: string
  readonly command: string
  readonly head: string
  readonly tree: Option.Option<string>
  readonly exitCode: number
  readonly recordedAt: string
  readonly durationMs: Option.Option<number>
}

const RunReceiptInput = Schema.Struct({
  commandID: Schema.String,
  repo: Schema.String,
  run: Schema.String,
  kind: ReceiptKind,
  command: Schema.String,
  head: Schema.String,
  exitCode: Schema.Number,
  tree: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Schema.Number),
})

const QueryInput = Schema.Struct({ sql: Schema.String, cwd: Schema.optionalKey(Schema.String) })
const ResolveInput = Schema.Struct({ cwd: Schema.String })

/**
 * In-memory LedgerCalls implementation of the receipts contract: resolves projects by git origin remote,
 * stores unit-less run-receipt rows idempotently by commandID, and evaluates the round receipt SQL queries.
 */
const memoryLedgerCalls = (projects: ReadonlyMap<string, string>, down: { reason: Option.Option<string> } = { reason: Option.none() }) => {
  const rows: Array<StoredRow> = []
  let seq = 0
  const remoteOf = (cwd: string) => sh(cwd, "git", "remote", "get-url", "origin")
  const matchField = (sql: string, field: string): Option.Option<string> => {
    const found = new RegExp(`${field} = '((?:[^']|'')*)'`).exec(sql)
    return Option.map(Option.fromNullishOr(found?.[1]), (value) => value.replaceAll("''", "'"))
  }

  const service: typeof LedgerCalls.Service = {
    needs: (tools) =>
      Effect.suspend(() => {
        if (Option.isSome(down.reason)) return Effect.fail(new LedgerUnavailable({ reason: down.reason.value }))
        const missing = tools.filter((tool) => !["run-receipt", "query", "project-resolve"].includes(tool))
        if (missing.length > 0) return Effect.fail(new LedgerUnavailable({ reason: `missing tools: ${missing.join(", ")}` }))
        return Effect.void
      }),
    call: (tool, args) =>
      Effect.suspend((): Effect.Effect<Schema.Json, LedgerUnavailable> => {
        if (Option.isSome(down.reason)) return Effect.fail(new LedgerUnavailable({ reason: down.reason.value }))
        if (tool === "project-resolve") {
          const parsed = Schema.decodeUnknownOption(ResolveInput)(args)
          if (Option.isNone(parsed)) return Effect.fail(new LedgerUnavailable({ reason: "bad project-resolve args" }))
          const found = Option.fromUndefinedOr(projects.get(remoteOf(parsed.value.cwd)))
          return Option.match(found, {
            onNone: () => Effect.fail(new LedgerUnavailable({ reason: `no project for ${parsed.value.cwd}`, noProject: true })),
            onSome: Effect.succeed,
          })
        }
        if (tool === "run-receipt") {
          const parsed = Schema.decodeUnknownOption(RunReceiptInput)(args)
          if (Option.isNone(parsed)) return Effect.fail(new LedgerUnavailable({ reason: "bad run-receipt args" }))
          const input = parsed.value
          const existing = Option.fromUndefinedOr(rows.find((row) => row.id === input.commandID))
          if (Option.isSome(existing)) return Effect.succeed({ id: existing.value.id })
          seq += 1
          const row: StoredRow = {
            id: input.commandID,
            seqOrder: seq,
            repo: input.repo,
            run: input.run,
            kind: input.kind,
            command: input.command,
            head: input.head,
            tree: Option.fromUndefinedOr(input.tree),
            exitCode: input.exitCode,
            recordedAt: new Date().toISOString(),
            durationMs: Option.fromUndefinedOr(input.durationMs),
          }
          rows.push(row)
          return Effect.succeed({ id: row.id })
        }
        if (tool === "query") {
          const parsed = Schema.decodeUnknownOption(QueryInput)(args)
          if (Option.isNone(parsed)) return Effect.fail(new LedgerUnavailable({ reason: "bad query args" }))
          const sql = parsed.value.sql
          const repo = matchField(sql, "repo")
          const head = matchField(sql, "head")
          const tree = matchField(sql, "tree")
          const matched = rows
            .filter((row) => row.kind === "round")
            .filter((row) => Option.match(repo, { onNone: () => true, onSome: (value) => row.repo === value }))
            .filter((row) => Option.match(head, { onNone: () => true, onSome: (value) => row.head === value }))
            .filter((row) => Option.match(tree, { onNone: () => true, onSome: (value) => Option.contains(row.tree, value) }))
            .sort((left, right) => right.seqOrder - left.seqOrder)
            .slice(0, 50)
          return Effect.succeed(
            QueryAnswer.make({
              columns: ["id", "head", "tree", "kind", "command", "exit_code", "recorded_at", "duration_ms"],
              rows: matched.map((row) => [
                CellText.make({ value: row.id }),
                CellText.make({ value: row.head }),
                Option.match(row.tree, { onNone: () => CellNull.make({}), onSome: (value) => CellText.make({ value }) }),
                CellText.make({ value: row.kind }),
                CellText.make({ value: row.command }),
                CellInt.make({ value: row.exitCode }),
                CellText.make({ value: row.recordedAt }),
                Option.match(row.durationMs, { onNone: () => CellNull.make({}), onSome: (value) => CellInt.make({ value }) }),
              ]),
              truncated: false,
            }),
          )
        }
        return Effect.fail(new LedgerUnavailable({ reason: `unknown tool ${tool}` }))
      }),
  }

  return { service, rows }
}

/** The scratch world: origin, the source and its Rifts laid out as Rift lays them, the land logs, and the marks. */
const bench = (exits: { readonly merge?: number; readonly focus?: number } = {}) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rift-receipts-")))
  const origin = join(scratch, "origin.git")
  const source = join(scratch, "app")
  const logs = join(scratch, "logs")
  const marks = join(scratch, "marks")
  const store = ledgerStoreIn(scratch)
  gitInit(origin, ["-q", "--bare", "-b", "main"])
  gitClone(origin, source, ["-q"])
  writeFileSync(join(source, "README.md"), "app\n")
  sh(source, "git", "add", "README.md")
  sh(source, "git", "commit", "-q", "-m", "init")
  sh(source, "git", "push", "-q", "-u", "origin", "main")
  sh(source, "git", "remote", "set-head", "origin", "main")
  sh(source, "git", "config", "rift.gate", marking(marks, "full-gate", 0))
  sh(source, "git", "config", "rift.mergeCheck", marking(marks, "merge-check", exits.merge ?? 0))
  sh(source, "git", "config", "rift.focus", `echo focus "$(pwd)" {threads} {paths} >> "${marks}"; exit ${exits.focus ?? 0}`)
  const rifts = join(scratch, ".work", "app")
  mkdirSync(rifts, { recursive: true })
  const clone = (name: string, branch: string) => {
    const path = join(rifts, name)
    gitClone(origin, path, ["-q"])
    sh(path, "git", "checkout", "-q", "-B", branch)
    return path
  }
  const integrate = clone("integrate", "integrate")
  const accept = clone("land-accept", "land-accept")
  const x = clone("feat-x", "feat/x")
  const y = clone("feat-y", "feat/y")
  commit(x, "x.txt", "x\n")
  commit(y, "y.txt", "y\n")
  const world = MemoryRifts.world(
    [source],
    [
      [integrate, "integrate"],
      [accept, "land-accept"],
      [x, "feat/x"],
      [y, "feat/y"],
    ].map(([path, branch]) => MemoryRifts.clean(path!, branch)),
  )
  const down = { reason: Option.none<string>() }
  const ledger = memoryLedgerCalls(new Map([[origin, "app"]]), down)
  const layer = Model.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        MemoryRifts.layer(world),
        MemorySessionDirectories.layer({ ses_1: source }),
        ProcessLanding.layer({ logs, env: GIT_ENV, ledger: ledger.service }),
        MemoryNotices.layer([]),
        MemoryWorkbox.layer(false, []),
        MemoryDebts.layer(MemoryDebts.world()),
      ),
    ),
  )
  const kit = ProcessLanding.receipts(logs, GIT_ENV, ledger.service)
  /** Writes the green round receipt the Rift at `path`'s round gate would write for it now. */
  const receipt = (path: string) =>
    Effect.flatMap(kit.snapshot(path), (at) => Effect.flatMap(kit.made(path, at, "round", [{ command: "bun run gate --focused", code: 0, seconds: 1, durationMs: 1000 }]), kit.write))
  /** The marks so far, one `<name> <checkout> …` per check run. */
  const marked = (): ReadonlyArray<string> => Option.match(Option.liftPredicate(marks, existsSync), { onNone: () => [], onSome: (file) => readFileSync(file, "utf8").trim().split("\n") })
  /** One land's answer, or the words of its failure. */
  const land = (names: ReadonlyArray<string>) =>
    Effect.flatMap(Model.RiftTool, (tool) =>
      tool.run("ses_1", { action: "land", rifts: [...names] }).pipe(
        Effect.map((answer) => answer.text),
        Effect.catch((failure) => Effect.succeed(`${Match.value(Predicate.isTagged(failure, "RiftFailed")).pipe(Match.when(true, () => "failed"), Match.orElse(() => "refused"))}: ${Model.explain(failure)}`)),
      ),
    )
  const run = <A, E>(body: Effect.Effect<A, E, Model.RiftTool | Scope.Scope>) =>
    Effect.runPromise(Effect.scoped(Effect.provide(body, layer)).pipe(Effect.ensuring(Effect.sync(() => rmSync(scratch, { recursive: true, force: true })))))
  const head = (path: string) => sh(path, "git", "rev-parse", "HEAD")
  return { scratch, origin, store, logs, integrate, x, y, clone, receipt, marked, land, run, head, ledger, down, locks: ProcessLanding.lockFiles(logs) }
}

/** Holds `file` in `mode` from a fiber of this process, until the test's scope ends; answers once it holds it. */
const held = (file: string, mode: LockMode) =>
  Effect.gen(function* () {
    const holding = yield* Deferred.make<boolean>()
    yield* Effect.forkScoped(Effect.scoped(hold(file, mode).pipe(Effect.andThen(Deferred.succeed(holding, true)), Effect.andThen(Effect.never))))
    yield* Deferred.await(holding)
  })

const mainSubjects = (origin: string) => sh(origin, "git", "log", "--format=%s", "main").split("\n")

describe("a land by receipts, on real Git", () => {
  test("two Rifts with receipts land with only the merge check run, in the integration Rift; receipts live in the ledger and raw logs stay files", () => {
    const made = bench()
    return made.run(
      Effect.gen(function* () {
        yield* made.receipt(made.x)
        yield* made.receipt(made.y)
        const [x, y] = [made.head(made.x), made.head(made.y)]
        const answer = yield* measured("land two receipted Rifts including Git", "< 60000 ms", ({ begin, end }) =>
          Effect.gen(function* () {
            begin()
            const landed = yield* made.land(["feat-x", "feat-y"])
            end()
            return landed
          }),
        )
        expect(answer.split("\n")[0]).toMatch(/^Landed 2 workspace\(s\) as one push: \w+ Merge feat\/y to main \(merged feat\/x, feat\/y; by their receipts, no full gate\)\.$/)
        expect(made.marked()).toEqual([`merge-check ${made.integrate}`])
        expect(mainSubjects(made.origin).sort()).toEqual(["Merge feat/y", "change x.txt", "change y.txt", "init"])
        const pushed = sh(made.origin, "git", "rev-parse", "main")
        const record = Schema.decodeUnknownSync(LandRecordJson)(readFileSync(join(made.logs, "receipts", `${pushed}.land.json`), "utf8"))
        expect(record.units.map((unit) => [unit.branch, unit.by, unit.receipt.head])).toEqual([
          ["feat/x", "held", x],
          ["feat/y", "held", y],
        ])
        expect(Option.map(record.merge, (receipt) => [receipt.kind, receipt.head, receipt.checks.map((check) => check.code)])).toEqual(Option.some(["merge", pushed, [0]]))
        // No Rift-local or host JSON receipt files are written; only raw logs stay files (land.json goes in J-B).
        expect(existsSync(join(made.x, ".git", "rift-receipt.json"))).toBe(false)
        expect(existsSync(join(made.logs, "integrate.merge.log"))).toBe(true)
        expect(readdirSync(join(made.logs, "receipts")).sort()).toEqual([`${pushed}.land.json`])
        expect(made.ledger.rows.map((row) => [row.kind, row.head, row.exitCode])).toEqual([
          ["round", x, 0],
          ["round", y, 0],
          ["merge", pushed, 0],
        ])
        expect(made.ledger.rows.every((row) => /^work:[^:]+:(round|merge):.+:\d+$/.test(row.id) && Option.isSome(row.tree) && Option.isSome(row.durationMs))).toBe(true)
      }),
    )
  })

  test("a receipt written by one checkout is read as Current by another session's checkout at the same head and tree", () => {
    const made = bench()
    const kit = ProcessLanding.receipts(made.logs, GIT_ENV, made.ledger.service)
    return made.run(
      Effect.gen(function* () {
        yield* made.receipt(made.x)
        const second = made.clone("feat-x-other", "feat/x")
        sh(second, "git", "fetch", "-q", made.x, "feat/x")
        sh(second, "git", "checkout", "-q", "-B", "feat/x", "FETCH_HEAD")
        const now = yield* kit.snapshot(second)
        expect(standingOf(yield* kit.newest(second), now)._tag).toBe("Current")
      }),
    )
  })

  test("a Rift whose head moved since its receipt runs its focused gate (rift.focus, on the files it changed) in the land; the other's receipt is taken", () => {
    const made = bench()
    return made.run(
      Effect.gen(function* () {
        yield* made.receipt(made.x)
        commit(made.x, "x2.txt", "x2\n")
        yield* made.receipt(made.y)
        const answer = yield* made.land(["feat-x", "feat-y"])
        expect(answer).toContain("  feat/x: its head moved since its receipt, so its focused gate ran in the land")
        expect(answer).toContain("  feat/y: its receipt:")
        // `{paths}`: every file the Rift changed since it left main, absolute and quoted; `{threads}`: a quarter of the cores.
        expect(made.marked()).toEqual([
          `focus ${made.x} ${Math.max(1, Math.floor(availableParallelism() / 4))} ${join(made.x, "x.txt")} ${join(made.x, "x2.txt")}`,
          `merge-check ${made.integrate}`,
        ])
      }),
    )
  })

  test("a Rift whose head moved to a commit of the same tree runs its focused gate: a receipt for another head is refused", () => {
    const made = bench()
    return made.run(
      Effect.gen(function* () {
        yield* made.receipt(made.x)
        sh(made.x, "git", "commit", "-q", "--allow-empty", "-m", "same tree")
        yield* made.receipt(made.y)
        const answer = yield* made.land(["feat-x", "feat-y"])
        expect(answer).toContain("  feat/x: its head moved since its receipt, so its focused gate ran in the land")
        expect(made.marked().map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual([`focus ${made.x}`, `merge-check ${made.integrate}`])
      }),
    )
  })

  test("a Rift's receipt stands current for its head and tracked files as they were; a tracked file edited on disk, a new head, a red run or none says so", () => {
    const made = bench()
    const kit = ProcessLanding.receipts(made.logs, GIT_ENV, made.ledger.service)
    return made.run(
      Effect.gen(function* () {
        const standing = Effect.map(
          Effect.flatMap(kit.newest(made.x), (newest) => Effect.map(kit.snapshot(made.x), (now) => standingOf(newest, now))),
          (now) => now._tag,
        )
        expect(yield* standing).toBe("Missing")
        // Another branch's receipt on the same repo never counts as this branch's receipt.
        yield* made.receipt(made.y)
        expect(yield* standing).toBe("Missing")
        yield* made.receipt(made.x)
        expect(yield* standing).toBe("Current")
        // The scratch index the snapshot reads through is gone, and the Rift's own index untouched.
        expect(readdirSync(join(made.x, ".git")).some((file) => file.endsWith(".rift-receipt"))).toBe(false)
        expect(sh(made.x, "git", "status", "--porcelain")).toBe("")
        // A new head with the same tree (an empty commit, an amend) is not the head the receipt names.
        const named = made.head(made.x)
        sh(made.x, "git", "commit", "-q", "--allow-empty", "-m", "same tree")
        expect(sh(made.x, "git", "rev-parse", "HEAD^{tree}")).toBe(sh(made.x, "git", "rev-parse", `${named}^{tree}`))
        expect(yield* standing).toBe("Moved")
        yield* made.receipt(made.x)
        expect(yield* standing).toBe("Current")
        writeFileSync(join(made.x, "x.txt"), "x, edited\n")
        expect(yield* standing).toBe("Moved")
        expect(sh(made.x, "git", "status", "--porcelain")).toBe("M x.txt")
        writeFileSync(join(made.x, "x.txt"), "x\n")
        expect(yield* standing).toBe("Current")
        // An untracked file is no part of the tree a receipt names.
        writeFileSync(join(made.x, "scratch.log"), "noise\n")
        expect(yield* standing).toBe("Current")
        commit(made.x, "x3.txt", "x3\n")
        expect(yield* standing).toBe("Moved")
        const at = yield* kit.snapshot(made.x)
        yield* kit.write(yield* kit.made(made.x, at, "round", [{ command: "bun test", code: 1, seconds: 2, durationMs: 2000 }]))
        expect(yield* standing).toBe("Red")
      }),
    )
  })

  test("when the ledger is down, standing, receipted and land fail loudly and never read as green", () => {
    const made = bench()
    const kit = ProcessLanding.receipts(made.logs, GIT_ENV, made.ledger.service)
    return made.run(
      Effect.gen(function* () {
        yield* made.receipt(made.x)
        made.down.reason = Option.some("ledger binary unavailable")
        const standingFailed = yield* Effect.flip(kit.newest(made.x))
        expect(standingFailed.message).toContain("ledger binary unavailable")
        const roundFailed = yield* Effect.flip(kit.write(yield* kit.made(made.x, yield* kit.snapshot(made.x), "round", [{ command: "true", code: 0, seconds: 0 }])))
        expect(roundFailed.message).toContain("ledger binary unavailable")
        const answer = yield* made.land(["feat-x"])
        expect(answer).toContain("ledger binary unavailable")
        expect(mainSubjects(made.origin)).toEqual(["init"])
        expect(made.marked()).toEqual([])
      }),
    )
  })

  test("a red focused gate stops the land before any merge: main does not move", () => {
    const focusRed = bench({ focus: 3 })
    return focusRed.run(
      Effect.gen(function* () {
        const answer = yield* focusRed.land(["feat-x"])
        expect(answer).toStartWith(`refused: The focused gate of ${focusRed.x} failed (it held no current receipt, so the land ran it); nothing was pushed.`)
        expect(answer).toContain("exit 3 in")
        expect(mainSubjects(focusRed.origin)).toEqual(["init"])
        expect(focusRed.marked().map((line) => line.split(" ")[0])).toEqual(["focus"])
      }),
    )
  })

  test("a red merge check stops the push: main does not move, and every Rift stays", () => {
    const mergeRed = bench({ merge: 4 })
    return mergeRed.run(
      Effect.gen(function* () {
        yield* mergeRed.receipt(mergeRed.x)
        yield* mergeRed.receipt(mergeRed.y)
        const answer = yield* mergeRed.land(["feat-x", "feat-y"])
        expect(answer).toStartWith(`refused: The merge check failed on the merged batch in ${mergeRed.integrate}; nothing was pushed.`)
        expect(answer).toContain("exit 4 in")
        expect(mainSubjects(mergeRed.origin)).toEqual(["init"])
        expect(existsSync(mergeRed.x) && existsSync(mergeRed.y)).toBe(true)
        expect(existsSync(join(mergeRed.logs, "receipts"))).toBe(false)
      }),
    )
  })

  test("a land while a full gate holds the checks lock, an accept check or a post-land step's fork tests the accept lock, and a waiting gate the wanted lock, does not wait for any of them", () => {
    const made = bench()
    return made.run(
      Effect.gen(function* () {
        yield* made.receipt(made.x)
        yield* made.receipt(made.y)
        yield* held(made.locks.checks, "exclusive")
        yield* held(made.locks.accept, "exclusive")
        yield* held(made.locks.wanted, "exclusive")
        const answer = yield* made.land(["feat-x", "feat-y"]).pipe(Effect.timeoutOption("30 seconds"))
        expect(Option.map(answer, (text) => text.split("\n")[0]?.startsWith("Landed 2 workspace(s) as one push"))).toEqual(Option.some(true))
      }),
    )
  })

  test("a land's own checks wait only for a fork move: one holding the fork lock holds the merge check until it lets go", () => {
    const made = bench()
    return made.run(
      Effect.gen(function* () {
        yield* made.receipt(made.x)
        yield* made.receipt(made.y)
        const release = yield* Deferred.make<boolean>()
        const holding = yield* Deferred.make<boolean>()
        yield* Effect.forkScoped(Effect.scoped(hold(made.locks.fork, "exclusive").pipe(Effect.andThen(Deferred.succeed(holding, true)), Effect.andThen(Deferred.await(release)))))
        yield* Deferred.await(holding)
        const landing = yield* Effect.forkChild(made.land(["feat-x", "feat-y"]))
        const early = yield* Fiber.join(landing).pipe(Effect.timeoutOption("1500 millis"))
        expect(Option.isNone(early)).toBe(true)
        expect(made.marked()).toEqual([])
        yield* Deferred.succeed(release, true)
        expect((yield* Fiber.join(landing)).split("\n")[0]).toStartWith("Landed 2 workspace(s) as one push")
        expect(made.marked()).toEqual([`merge-check ${made.integrate}`])
      }),
    )
  })
})

const real = ledgerKnowsProjects(LEDGER_BINARY)
if (real)
  describe("a land by receipts on a real scratch ledger", () => {
    const realBench = (binary = LEDGER_BINARY) => {
      const made = bench()
      const home = join(made.scratch, "home")
      mkdirSync(home, { recursive: true })
      if (binary === LEDGER_BINARY) expect(ledgerProject(made.store, "app", LEDGER_BINARY, made.origin)).toEqual(Option.none())
      const world = MemoryRifts.world(
        [join(made.scratch, "app")],
        [
          [made.integrate, "integrate"],
          [join(made.scratch, ".work", "app", "land-accept"), "land-accept"],
          [made.x, "feat/x"],
          [made.y, "feat/y"],
        ].map(([path, branch]) => MemoryRifts.clean(path!, branch)),
      )
      const callsLayer = ProcessLedgerStore.callsLayer({
        binary,
        store: Option.some(made.store),
        directory: made.x,
        retryMs: Option.some(60_000),
      }).pipe(Layer.provide(BunServices.layer))
      const realLayer = Model.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            MemoryRifts.layer(world),
            MemorySessionDirectories.layer({ ses_1: join(made.scratch, "app") }),
            ProcessLanding.layer({ logs: made.logs, env: { ...GIT_ENV, HOME: home, ORCHESTRATE_BIN: binary, ORCHESTRATE_STORE: made.store } }),
            MemoryNotices.layer([]),
            MemoryWorkbox.layer(false, []),
            MemoryDebts.layer(MemoryDebts.world()),
          ),
        ),
        Layer.provideMerge(callsLayer),
        Layer.provide(BunServices.layer),
      )
      const kit = ProcessLanding.receipts(made.logs, GIT_ENV)
      const runReal = <A, E>(body: Effect.Effect<A, E, Model.RiftTool | LedgerCalls | Scope.Scope>) =>
        Effect.runPromise(
          Effect.scoped(Effect.provide(body, realLayer)).pipe(Effect.ensuring(Effect.sync(() => rmSync(made.scratch, { recursive: true, force: true })))),
        )
      return { made, home, kit, runReal }
    }

    test("scripts/receipt.ts, standing, receipted and land read and write unit-less run-receipt rows on the scratch ledger; raw logs stay files", () => {
      const { made, home, kit, runReal } = realBench()
      const script = Bun.fileURLToPath(new URL("../../../scripts/receipt.ts", import.meta.url))
      const receipt = (...args: ReadonlyArray<string>) =>
        Bun.spawnSync([process.execPath, script, "--store", made.store, ...args], {
          cwd: made.x,
          env: { ...process.env, ...GIT_ENV, HOME: home, ORCHESTRATE_BIN: LEDGER_BINARY },
          stdout: "pipe",
          stderr: "pipe",
        })
      return runReal(
        Effect.gen(function* () {
          expect(receipt().exitCode).toBe(2)
          const nowX = yield* kit.snapshot(made.x)
          expect(standingOf(yield* kit.newest(made.x), nowX)._tag).toBe("Missing")
          const red = receipt("--", "true", "exit 3")
          expect(red.exitCode).toBe(1)
          expect(red.stderr.toString()).toContain("receipt: RED (1 of 2 failed)")
          expect(standingOf(yield* kit.newest(made.x), nowX)._tag).toBe("Red")
          expect(Option.map(yield* kit.newest(made.x), (kept) => kept.checks.map((check) => [check.command, check.code]))).toEqual(
            Option.some([["true", 0], ["exit 3", 3]]),
          )
          expect(receipt("--attest", "verifier batch-7 r1: accepted /run/batch-7-findings.md").exitCode).toBe(0)
          expect(standingOf(yield* kit.newest(made.x), nowX)._tag).toBe("Current")
          // Another checkout on the host at the same head and tree reads Current from the shared ledger.
          const second = made.clone("feat-x-host", "feat/x")
          sh(second, "git", "fetch", "-q", made.x, "feat/x")
          sh(second, "git", "checkout", "-q", "-B", "feat/x", "FETCH_HEAD")
          expect(standingOf(yield* kit.newest(second), yield* kit.snapshot(second))._tag).toBe("Current")
          // feat-y has no receipt, so its focused gate runs in the land and writes its run-receipt; merge-check writes merge.
          const [xHead, yHead] = [made.head(made.x), made.head(made.y)]
          const answer = yield* made.land(["feat-x", "feat-y"])
          expect(answer).toContain("  feat/x: its receipt: 1 check(s) green at")
          expect(answer).toContain("  feat/y: no receipt, so its focused gate ran in the land")
          const pushed = sh(made.origin, "git", "rev-parse", "main")
          expect(existsSync(join(made.x, ".git", "rift-receipt.json"))).toBe(false)
          expect(existsSync(join(made.logs, "integrate.merge.log"))).toBe(true)
          const rows = ledgerQuery(
            made.scratch,
            "SELECT id, head, tree, kind, command, exit_code, recorded_at, duration_ms FROM receipts WHERE unit_id IS NULL ORDER BY seq_order",
          )
          const decoded = receiptRowsOf(Schema.decodeUnknownSync(QueryAnswer)(rows))
          expect(decoded.map((each) => [each.kind, each.head, each.exitCode, Option.isSome(each.tree), Option.isSome(each.durationMs)])).toEqual([
            ["round", xHead, 0, true, true],
            ["round", xHead, 3, true, true],
            ["round", xHead, 0, true, true],
            ["round", yHead, 0, true, true],
            ["merge", pushed, 0, true, true],
          ])
          expect(decoded.every((each) => /^work:[^:]+:(round|merge):.+:\d+$/.test(each.id))).toBe(true)
        }),
      )
    })

    test("a missing ledger binary fails standing, land and scripts/receipt.ts loudly and never reads as green", () => {
      const missing = "/nonexistent/loop-probe-x/orchestrate"
      const { made, home, kit, runReal } = realBench(missing)
      const script = Bun.fileURLToPath(new URL("../../../scripts/receipt.ts", import.meta.url))
      const failedCli = Bun.spawnSync([process.execPath, script, "--store", made.store, "--", "true"], {
        cwd: made.x,
        env: { ...process.env, ...GIT_ENV, HOME: home, ORCHESTRATE_BIN: missing },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(failedCli.exitCode).not.toBe(0)
      return runReal(
        Effect.gen(function* () {
          const failure = yield* Effect.flip(kit.newest(made.x))
          expect(failure.message).toContain(missing)
          const answer = yield* made.land(["feat-x"])
          expect(answer).toContain(missing)
          expect(mainSubjects(made.origin)).toEqual(["init"])
          expect(made.marked()).toEqual([])
        }),
      )
    })
  })
else test.skip(`SKIPPED the real-binary receipt law: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})
