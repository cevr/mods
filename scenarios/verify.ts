// `bun scenarios/verify.ts [--candidate <mods commit>] [--fork <fork commit>] [--fork-repo <checkout>]
// [--changed <base>..<head> | --only a,b] [--jobs N] [--run <dir>] [--prewarm]`: a verifier round's mechanical part as one
// command a job can run with no agent. It takes the pair from the host's cache (the fork's build of `--fork`, the plugin
// tree of `--candidate` made the way the update delivers one; scenarios/runner/cache.ts, made once and reused), runs
// the specs stage (scripts/spec.ts, when this checkout has it) beside the kept scenarios this checkout holds (those the
// diff can touch with `--changed`, all without), `--jobs` at a time, and prints a verdict table: one line per stage
// and per scenario. Exit 0 only when every stage passed. `--prewarm` makes the pair and runs nothing: what a land or a
// timer runs when the fork or main moves, so no round compiles.
//
// The fork checkout is `--fork-repo`, else OPENCODE_DEV; `--fork` defaults to its HEAD and `--candidate` to this
// checkout's HEAD. The scenarios are this checkout's: run from a checkout of the candidate. The specs stage is given
// ORCHESTRATE_BIN explicitly (the caller's, else ~/.local/bin/orchestrate), so its journal law runs under a scratch HOME.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Boolean as Bool, Clock, Config, Console, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect"
import { Command, Flag } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { KEPT } from "./kept/index.ts"
import { exitCodeOf, Exited, runScenarios, Seconds } from "./runner/main.ts"

const Verdicts = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean))

/** A stage's row in the table. */
interface Row {
  readonly stage: string
  readonly pass: boolean
  readonly seconds: number
  readonly note: string
}

const secondsOf = (ms: number) => Math.round(ms / 100) / 10

/** The specs stage: scripts/spec.ts (`--changed` or `--all`) when this checkout has it; none when it has not. */
const specs = (repo: string, changed: Option.Option<string>, run: string, orchestrate: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    if (!(yield* fs.exists(`${repo}/scripts/spec.ts`))) return Option.none<Row>()
    const started = yield* Clock.currentTimeMillis
    const args = Option.match(changed, { onNone: () => ["--all"], onSome: (range) => ["--changed", range] })
    const log = `${run}/specs.log`
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, ["scripts/spec.ts", ...args], { cwd: repo, env: { ORCHESTRATE_BIN: orchestrate }, extendEnv: true, stdin: "ignore", forceKillAfter: "5 seconds" }))
    yield* handle.all.pipe(Stream.run(fs.sink(log)))
    const code = Number(yield* handle.exitCode)
    return Option.some<Row>({ stage: "specs", pass: code === 0, seconds: secondsOf((yield* Clock.currentTimeMillis) - started), note: `exit ${code}; ${log}` })
  }).pipe(Effect.scoped)

/** The table: a line per stage and per scenario. */
const table = (rows: ReadonlyArray<Row>) => rows.map((row) => `${Bool.match(row.pass, { onTrue: () => "PASS", onFalse: () => "FAIL" })}  ${row.stage.padEnd(28)} ${String(row.seconds).padStart(7)}s  ${row.note}`).join("\n")

interface VerifyFlags {
  readonly candidate: Option.Option<string>
  readonly fork: Option.Option<string>
  readonly forkRepo: Option.Option<string>
  readonly changed: Option.Option<string>
  readonly only: Option.Option<string>
  readonly jobs: Option.Option<number>
  readonly run: Option.Option<string>
  readonly prewarm: boolean
}

const verify = Effect.fn("verify")(function* (flags: VerifyFlags) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repo = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const home = yield* Config.String("HOME")
  const dev = yield* Config.option(Config.String("OPENCODE_DEV"))
  const forkRepo = Option.orElse(flags.forkRepo, () => dev)
  if (Option.isNone(forkRepo)) return yield* Console.error("verify: no fork checkout: give --fork-repo or set OPENCODE_DEV").pipe(Effect.andThen(new Exited({ code: 2 })))
  const orchestrate = Option.getOrElse(yield* Config.option(Config.String("ORCHESTRATE_BIN")), () => `${home}/.local/bin/orchestrate`)
  const run = yield* Option.match(flags.run, { onNone: () => fs.makeTempDirectory({ prefix: "verify-" }), onSome: (dir) => Effect.as(fs.makeDirectory(dir, { recursive: true }), path.resolve(dir)) })
  const started = yield* Clock.currentTimeMillis
  const scenarioFlags = {
    fork: forkRepo.value,
    forkCommit: flags.fork,
    candidate: flags.candidate,
    prewarm: flags.prewarm,
    jobs: flags.jobs,
    rerunFailed: Option.none<string>(),
    only: flags.only,
    changed: flags.changed,
    resumeCompiled: Option.none<string>(),
    run: Option.some(`${run}/scenarios`),
    repo: Option.none<string>(),
  }
  const [specRow, scenarios] = yield* Effect.all(
    [
      Effect.flatMap(Effect.succeed(flags.prewarm), (prewarm) => Effect.when(specs(repo, flags.changed, run, orchestrate), Effect.succeed(!prewarm)).pipe(Effect.map(Option.flatten))),
      Effect.exit(runScenarios(KEPT, scenarioFlags)),
    ],
    { concurrency: 2 },
  )
  const took = secondsOf((yield* Clock.currentTimeMillis) - started)
  const verdicts = yield* fs.readFileString(`${run}/scenarios/verdicts.json`).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Verdicts)), Effect.orElseSucceed((): Record<string, boolean> => ({})))
  const seconds = yield* fs.readFileString(`${run}/scenarios/seconds.json`).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Seconds)), Effect.orElseSucceed((): Record<string, number> => ({})))
  const code = exitCodeOf(scenarios)
  const rows: ReadonlyArray<Row> = [
    ...Option.toArray(specRow),
    { stage: Bool.match(flags.prewarm, { onTrue: () => "pair (prewarm)", onFalse: () => "scenarios" }), pass: code === 0, seconds: took, note: `exit ${code}; ${Object.keys(verdicts).length} scenarios; evidence ${run}/scenarios/evidence` },
    ...Object.entries(verdicts).map(([name, pass]): Row => ({ stage: `  ${name}`, pass, seconds: Option.getOrElse(Option.fromUndefinedOr(seconds[name]), () => 0), note: "" })),
  ]
  yield* Console.log(`\nverify: ${took}s wall; run ${run}\n${table(rows)}`)
  if (rows.some((row) => !row.pass)) return yield* new Exited({ code: 1 })
})

const command = Command.make(
  "verify",
  {
    candidate: Flag.String("candidate").pipe(Flag.withDescription("The mods commit to deliver (default: this checkout's HEAD)"), Flag.optional),
    fork: Flag.String("fork").pipe(Flag.withDescription("The fork commit to build (default: the fork checkout's HEAD)"), Flag.optional),
    forkRepo: Flag.String("fork-repo").pipe(Flag.withDescription("The fork checkout (default: OPENCODE_DEV)"), Flag.optional),
    changed: Flag.String("changed").pipe(Flag.withDescription("<base>..<head>: the scenarios and specs that diff can touch"), Flag.optional),
    only: Flag.String("only").pipe(Flag.withDescription("Comma-separated scenario names"), Flag.optional),
    jobs: Flag.Int("jobs").pipe(Flag.withDescription("Scenarios at once (default: min(cores/4, 3) on macOS, the cores on Linux)"), Flag.optional),
    run: Flag.String("run").pipe(Flag.withDescription("The run folder (default: a new one under TMPDIR)"), Flag.optional),
    prewarm: Flag.Boolean("prewarm").pipe(Flag.withDescription("Make or find the pair in the cache and run nothing"), Flag.withDefault(false)),
  },
  verify,
)

const live = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))

if (import.meta.main)
  BunRuntime.runMain(Command.run(command, { version: "1.0.0" }).pipe(Effect.provide(live)), {
    disableErrorReporting: true,
    teardown: (exit, onExit) => onExit(exitCodeOf(exit)),
  })
