// The kernel eval: an Opus model working through the kernel tool, on the Luau engine against the Bun engine, on the
// same tasks (tasks.ts). Each episode is one task on one engine (episode.ts): the real kernel plugin on the stand-in
// host, the engine's real worker, its own description and input. The report (report.ts) has a row per task and
// engine, the totals, the failure classes and every Luau failure verbatim, and what to change.
//
//   KERNEL_LUAU_WORKER=<atlas-kernel> bun scripts/kernel-eval/main.ts --dry [--tasks a,b] [--engines bun,luau] [--out <dir>]
//   KERNEL_LUAU_WORKER=<atlas-kernel> bun scripts/kernel-eval/main.ts --model claude-opus-5-5 --owner-approved-opus [--cap 20] [--store-dir <dir>] [--check]
//
// --check opens the pool exactly as a run does and prints the number of accounts it may use and the pool's pace (go or
// wait); it sends no model request and exits 0 only if a run could start now. Nothing it prints names an account.
// --dry plays each task's scripted cells (fake/<task>.<engine>.txt) and fails unless every episode passes: the
// harness's own check, with no model call. Without it the requests go out on the pool's Claude accounts as
// memory-eval sends them (effort medium), the pool's pace asked before each episode; the run stops starting requests
// once --cap dollars (API prices) are spent. Episodes run one at a time. Out: episodes.jsonl, transcripts/, report.md.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Console, Data, DateTime, Effect, FileSystem, Match, Option, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { Ledger, MODEL, poolTransport, useModel, useTransport } from "../memory-eval/api.ts"
import { liveServer, Pool, storeSource } from "../memory-eval/pool.ts"
import { type Engine, type EpisodeResult, LIMITS, runEpisode } from "./episode.ts"
import { loadScript, type Model, realModel } from "./model.ts"
import { report } from "./report.ts"
import { TASKS } from "./tasks.ts"

/** The run could not start or did not pass. */
export class EvalFailed extends Data.TaggedError("EvalFailed")<{ readonly message: string }> {}

const textOf = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const prettyOf = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

/** An episode as its JSON line has it: each cell's failure as its class id ("" for none). */
const lineOf = (result: EpisodeResult) =>
  textOf({ ...result, description: result.description.length, transcript: [], cells: result.cells.map((cell) => ({ ...cell, failure: Option.getOrElse(Option.map(cell.failure, (failure) => failure.id), () => "") })) })

const ENGINES: ReadonlyArray<Engine> = ["bun", "luau"]
const isEngine = (name: string): name is Engine => ENGINES.some((engine) => engine === name)

const run = Effect.fn("kernelEval.run")(function* (flags: {
  readonly dry: boolean
  readonly check: boolean
  readonly tasks: Option.Option<string>
  readonly engines: string
  readonly out: Option.Option<string>
  readonly model: string
  readonly ownerApprovedOpus: boolean
  readonly cap: number
  readonly storeDir: Option.Option<string>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = Option.match(flags.tasks, { onNone: () => TASKS.map((task) => task.id), onSome: (list) => list.split(",") })
  const tasks = TASKS.filter((task) => names.includes(task.id))
  if (tasks.length !== names.length) return yield* new EvalFailed({ message: `no such task among: ${names.join(", ")}` })
  const engines = flags.engines.split(",").filter(isEngine)
  if (engines.length === 0) return yield* new EvalFailed({ message: "--engines names bun, luau or both" })
  const worker = yield* Config.option(Config.String("KERNEL_LUAU_WORKER")).pipe(
    Effect.map((given) => Option.toArray(Option.filter(given, (text) => text !== ""))),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )
  if (engines.includes("luau") && worker.length === 0) return yield* new EvalFailed({ message: "the luau engine needs KERNEL_LUAU_WORKER: the Luau worker binary" })
  const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-")
  const out = Option.getOrElse(flags.out, () => path.join("out", "kernel-eval", stamp))
  yield* fs.makeDirectory(path.join(out, "transcripts"), { recursive: true })

  const ledger = new Ledger(flags.cap)
  const pool = yield* Match.value(flags.dry).pipe(
    Match.when(true, () => Effect.succeedNone),
    Match.orElse(() =>
      Effect.gen(function* () {
        yield* Effect.try({ try: () => useModel(flags.model, flags.ownerApprovedOpus), catch: (cause) => new EvalFailed({ message: String(cause) }) })
        const opened = new Pool({ source: storeSource(...Option.toArray(flags.storeDir)), live: liveServer() })
        useTransport(poolTransport(opened))
        return Option.some(opened)
      }),
    ),
  )
  const real = realModel(MODEL, ledger)
  const modelFor = (task: string, engine: Engine): Effect.Effect<Model, EvalFailed, FileSystem.FileSystem | Path.Path> =>
    Match.value(flags.dry).pipe(
      Match.when(true, () => loadScript(task, engine).pipe(Effect.mapError((error) => new EvalFailed({ message: `no script for ${task} on ${engine}: ${error.message}` })))),
      Match.orElse(() => Effect.succeed(real)),
    )
  /** Whether the pool lets the next episode start (its reason is not printed: it names accounts). */
  const paced = Option.match(pool, {
    onNone: () => Effect.succeed(true),
    onSome: (opened) =>
      Effect.tryPromise(() => opened.pace()).pipe(
        Effect.map((pace) => pace.ok),
        Effect.orElseSucceed(() => false),
        Effect.tap((ok) => Effect.when(Console.log("■ the pool says wait"), Effect.succeed(!ok))),
      ),
  })
  const accounts = Option.match(pool, { onNone: () => 0, onSome: (opened) => opened.accounts.length })
  if (Option.isSome(pool) && accounts === 0) return yield* new EvalFailed({ message: "the login store lists no account: pass --store-dir" })
  if (flags.check) {
    const go = yield* paced
    yield* Console.log(`check: ${accounts} accounts the run may use · pool pace: ${Match.value(go).pipe(Match.when(true, () => "go"), Match.orElse(() => "wait"))} · no model request sent`)
    if (!go || Option.isNone(pool)) return yield* new EvalFailed({ message: "a run could not start now" })
    return
  }

  const results: Array<EpisodeResult> = []
  const state = { halted: false }
  const jobs = tasks.flatMap((task) => engines.map((engine) => ({ task, engine })))
  yield* Console.log(`kernel-eval: ${jobs.length} episodes on ${Match.value(flags.dry).pipe(Match.when(true, () => "the scripted fake"), Match.orElse(() => MODEL))}, out ${out}`)
  yield* Effect.forEach(
    jobs,
    ({ task, engine }) =>
      Effect.gen(function* () {
        if (state.halted) return
        if (!(yield* paced)) {
          state.halted = true
          return
        }
        const model = yield* modelFor(task.id, engine)
        const result = yield* runEpisode(task, engine, model, worker, LIMITS).pipe(
          Effect.map(Option.some),
          Effect.catchTag("ModelFailed", (failed) => Effect.sync(() => void (state.halted = true)).pipe(Effect.andThen(Console.log(`■ ${task.id} on ${engine}: ${failed.message}; stopping`)), Effect.as(Option.none<EpisodeResult>()))),
        )
        yield* Option.match(result, {
          onNone: () => Effect.void,
          onSome: (done) =>
            Effect.gen(function* () {
              results.push(done)
              yield* fs.writeFileString(path.join(out, "episodes.jsonl"), lineOf(done) + "\n", { flag: "a" })
              yield* fs.writeFileString(path.join(out, "transcripts", `${done.task}.${done.engine}.json`), prettyOf({ ...done, cells: done.cells.map((cell) => ({ ...cell, failure: Option.getOrElse(Option.map(cell.failure, (failure) => failure.id), () => "") })) }))
              yield* Console.log(`${Match.value(done.passed).pipe(Match.when(true, () => "✓"), Match.orElse(() => "✗"))} ${done.task} on ${done.engine}: ${done.cells.length} cells, ${done.cells.filter((cell) => !cell.ok).length} failed, ${done.requests} requests, ${(done.wallMs / 1000).toFixed(1)} s · ${ledger.line()}`)
            }),
        })
      }),
    { discard: true },
  )
  const header = Match.value(flags.dry).pipe(
    Match.when(true, () => "Model: the scripted fake (dry run; no model call)."),
    Match.orElse(() => `Model ${MODEL} (effort medium) via the pool (${accounts} accounts); ${ledger.line()}.`),
  )
  const text = report(results, `${header} Bounds per episode: ${LIMITS.maxCells} cells, ${LIMITS.maxRequests} requests, ${LIMITS.maxTokens} tokens, ${LIMITS.maxMinutes} minutes.`)
  yield* fs.writeFileString(path.join(out, "report.md"), text)
  yield* Console.log(`report: ${path.join(out, "report.md")}`)
  const missed = jobs.length - results.filter((result) => result.passed).length
  if (flags.dry && missed > 0) return yield* new EvalFailed({ message: `dry run: ${missed} of ${jobs.length} scripted episodes did not pass` })
})

const command = Command.make(
  "kernel-eval",
  {
    dry: Flag.Boolean("dry").pipe(Flag.withDescription("Play the scripted fake: no model call"), Flag.withDefault(false)),
    check: Flag.Boolean("check").pipe(Flag.withDescription("Open the pool as a run does, print how many accounts it may use and the pace; send no request"), Flag.withDefault(false)),
    tasks: Flag.String("tasks").pipe(Flag.withDescription("Task ids, comma-separated (default all)"), Flag.optional),
    engines: Flag.String("engines").pipe(Flag.withDescription("bun, luau or both"), Flag.withDefault("bun,luau")),
    out: Flag.String("out").pipe(Flag.withDescription("Where the run's files go (default out/kernel-eval/<stamp>)"), Flag.optional),
    model: Flag.String("model").pipe(Flag.withDescription("The model (memory-eval's MODELS)"), Flag.withDefault("claude-opus-5-5")),
    ownerApprovedOpus: Flag.Boolean("owner-approved-opus").pipe(Flag.withDescription("The owner approved this Opus run"), Flag.withDefault(false)),
    cap: Flag.Finite("cap").pipe(Flag.withDescription("Dollars (API prices) the run may spend"), Flag.withDefault(20)),
    storeDir: Flag.String("store-dir").pipe(Flag.withDescription("Another login store"), Flag.optional),
  },
  run,
).pipe(Command.withDescription("The Luau kernel against the Bun kernel, with a model working through it"))

const main = Command.run(command, { version: "1.0.0" }).pipe(Effect.tapError((error: { readonly message?: string }) => Console.error(Option.getOrElse(Option.fromUndefinedOr(error.message), () => "kernel-eval failed"))))

if (import.meta.main) BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)), { disableErrorReporting: true })
