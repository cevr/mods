// @reads all
// @reads-reason subprocess reads at mods/status/process/run-tables.test.ts: spawnSync(["chmod", "+x", host])
// The runs of a real git repository in a scratch directory, read through a
// stand-in for the orchestrate skill's status script: it prints the
// `table.md` each run holds, and fails with a message on stderr for a run
// holding `broken`; an `orchestrate.dir` run is read beside `tmp/orchestrate`.
import { env, spawnSync, write } from "bun"
import { expect, test } from "bun:test"
import { Context, Effect, Layer, type Scope } from "effect"
import { gitInit } from "../../../tests/git-repo.ts"
import { scratch as scratchDir } from "../../../tests/scratch.ts"
import { runTablesLaws } from "../laws.ts"
import { type RunTable, unitsOf } from "../run-table.ts"
import { RunTables } from "../service.ts"
import * as RunScript from "./run-tables.ts"

/** `parts` joined as one path. */
const join = (...parts: ReadonlyArray<string>) => parts.join("/")

/** A path with its links resolved, as git and the status script name it. */
const realOf = (path: string) => spawnSync(["realpath", path], { stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()

/** Files written at their paths, their directories made. */
const put = (files: ReadonlyArray<readonly [string, string]>) =>
  Effect.forEach(files, ([path, text]) => Effect.promise(() => write(path, text, { createPath: true })), { concurrency: 8, discard: true })

/** A scratch directory, links resolved, removed when the test's scope ends. */
const scratch = Effect.map(
  Effect.acquireRelease(
    Effect.sync(() => scratchDir("status-run-tables-")),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  ),
  (dir) => realOf(dir.path),
)

const STATUS_SCRIPT = `
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
const dir = process.argv[2]
if (existsSync(join(dir, "broken"))) { console.error("cannot read " + dir); process.exit(1) }
process.stdout.write(readFileSync(join(dir, "table.md"), "utf8"))
`

/** A repository holding `tables`, read by the stand-in status script. */
const repositoryOf = (tables: ReadonlyArray<RunTable>) =>
  Effect.gen(function* () {
    const dir = yield* scratch
    const repository = join(dir, "repo")
    const outside = join(dir, "outside")
    gitInit(repository, ["-q"])
    const runs = join(repository, "tmp/orchestrate")
    const script = join(dir, "status.ts")
    yield* put([[join(outside, ".keep"), ""], [script, STATUS_SCRIPT], ...tables.map(({ name, table }) => [join(runs, name, "table.md"), table] as const)])
    return {
      layer: RunScript.layer(script),
      repository,
      outside,
      dir,
      spoil: (name: string) => put([[join(runs, name, "broken"), ""]]),
    }
  })

runTablesLaws("the status script's RunTables", repositoryOf)

/** A test's program, its scratch removed when it ends. */
const scoped = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body))

test("each run names its dir: tmp/orchestrate/<run> at the repository's main checkout", () =>
  scoped(
    Effect.gen(function* () {
        const probe = yield* repositoryOf([{ name: "p5", table: "| Unit | State |\n" }])
        const { runs } = yield* RunTables.use((runs) => runs.list(probe.repository)).pipe(Effect.provide(probe.layer))
        expect(runs.map((run) => run.dir)).toEqual([join(probe.repository, "tmp/orchestrate/p5")])
    }),
  ))

const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" }

/** Git in `repo`: its output, trimmed. */
const git = (repo: string, args: ReadonlyArray<string>) =>
  spawnSync(["git", "-C", repo, ...args], { env: { ...env, ...IDENTITY }, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()

test("each directory `git config --get-all orchestrate.dir` names is one run more, beside tmp/orchestrate; one that is gone is none", () =>
  scoped(
    Effect.gen(function* () {
        const probe = yield* repositoryOf([{ name: "p5", table: "| Unit | State |\n| a | plan |\n" }])
        const flat = join(probe.dir, "flat")
        yield* put([[join(flat, "table.md"), "| Unit | State |\n| b | implement |\n"]])
        for (const named of [flat, join(probe.dir, "gone")]) git(probe.repository, ["config", "--add", "orchestrate.dir", named])
        const tables = Context.get(yield* Layer.build(probe.layer), RunTables)
        const { runs } = yield* tables.list(probe.repository)
        expect(runs.map((run) => ({ name: run.name, dir: run.dir, units: unitsOf(run.table).map((unit) => unit.unit) }))).toEqual([
          { name: "p5", dir: join(probe.repository, "tmp/orchestrate/p5"), units: ["a"] },
          { name: "flat", dir: flat, units: ["b"] },
        ])
    }),
  ))
