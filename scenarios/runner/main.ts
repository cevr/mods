// `bun scenarios/run.ts --fork <fork checkout> [--only a,b] [--changed <base>..<head>] [--resume-compiled <dir>] [--run <dir>]`:
// builds the pair once (scenarios/runner/pair.ts) or takes a compiled one, starts the scratch server on the first
// scenario that asks for it (scenarios/runner/server.ts), runs the kept scenarios (those touching the diff with
// `--changed`, and the always ones), one line each, and ends with `scenarios: <n> pass, <m> fail`; exit 0 only when
// none failed. Evidence goes under `<run>/evidence`, the compiled pair under `<run>/compiled` (kept for
// `--resume-compiled`). On any end, a fail or SIGINT included, the server stops, every process the run started
// (every descendant sampled while it ran, scripts/leaks.ts) is stopped, and the scratch `<run>/s` is removed. A
// failing scenario's scratch is kept first, under `<run>/evidence/<name>-kept` (`keep`), its FAIL line naming it.
import { Array as Arr, Cause, Clock, Config, Console, Data, Duration, Effect, Exit, FileSystem, Match, Option, Path, Ref, Schema, Scope, SynchronizedRef } from "effect"
import { Command, Flag } from "effect/cli"
import { stop as stopProcs, watch } from "../../scripts/leaks.ts"
import { build, checkDisk, resume, type Built } from "./pair.ts"
import { type Outcome, pick, type Scenario, ScenarioFailed, Scratch, unknownNames } from "./scenario.ts"
import { exec, placesOf, type Server, startServer } from "./server.ts"

/** How long one scenario may take. */
const SCENARIO_LIMIT = Duration.minutes(4)

export class Exited extends Data.TaggedError("ScenariosExit")<{ readonly code: number }> {}
const decodeExited = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.Literal("ScenariosExit"), code: Schema.Number }))

/** The process's exit code for the run's end: its own, else 2; an interrupt (SIGINT) 130. */
export const exitCodeOf = <A, E>(exit: Exit.Exit<A, E>): number =>
  Exit.match(exit, {
    onSuccess: () => 0,
    onFailure: (cause) => {
      if (Cause.hasInterruptsOnly(cause)) return 130
      return Option.getOrElse(Option.map(Option.flatMap(Cause.findErrorOption(cause), decodeExited), (exited) => exited.code), () => 2)
    },
  })

/** Any failure of the server's start, as a step that could not be taken. */
const asFailed = (cause: unknown): ScenarioFailed =>
  Match.value(cause).pipe(
    Match.when(Match.instanceOf(ScenarioFailed), (failed) => failed),
    Match.orElse((other) => new ScenarioFailed({ step: "server", reason: String(other) })),
  )

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** The files `<base>..<head>` changes, in `repo`. */
const changedFiles = (repo: string, range: string) =>
  Effect.gen(function* () {
    const [base, head] = range.split("..")
    if (!base || !head) return yield* new ScenarioFailed({ step: "changed", reason: `--changed takes <base>..<head>, not ${range}` })
    const said = yield* exec("changed", "git", ["-C", repo, "diff", "--name-only", base, head], { cwd: repo, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" } })
    return said.split("\n").filter((file) => file !== "")
  })

/** A scenario's limit: its own, else the runner's. */
const limitOf = (scenario: Scenario) => Option.match(Option.fromNullishOr(scenario.limitMinutes), { onNone: () => SCENARIO_LIMIT, onSome: Duration.minutes })

/** One scenario's outcome: its run under its limit, a step that could not be taken or a defect as a fail. */
const outcomeOf = (scenario: Scenario) =>
  scenario.run.pipe(
    Effect.timeoutOrElse({ duration: limitOf(scenario), orElse: () => Effect.succeed<Outcome>({ pass: false, evidence: [`FAIL ran past ${Duration.format(limitOf(scenario))}`] }) }),
    Effect.catchCause((cause) => Effect.succeed<Outcome>({ pass: false, evidence: [`FAIL could not run: ${Cause.pretty(cause).slice(0, 1500)}`] })),
  )

interface RunInput {
  readonly fork: string
  readonly repo: string
  readonly run: string
  readonly bun: string
  readonly home: string
  readonly resumeFrom: Option.Option<string>
}

/** The pair, built or resumed; the time it took goes to `spent`. */
const pairOf = (input: RunInput, scratch: string, spent: Ref.Ref<Option.Option<string>>) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const built: Built = yield* Option.match(input.resumeFrom, {
      onNone: () => build({ fork: input.fork, repo: input.repo, run: input.run, scratch, bun: input.bun, home: input.home }),
      onSome: (dir) => Effect.catch(resume(dir), () => resume(`${dir}/compiled`)),
    })
    const took = (yield* Clock.currentTimeMillis) - started
    const how = Option.match(input.resumeFrom, { onNone: () => `built in ${seconds(took)}`, onSome: (dir) => `reused ${dir} (${seconds(took)})` })
    yield* Ref.set(spent, Option.some(how))
    yield* Console.log(`build: ${how}`)
    return built
  })

/** The server's scratch a kept copy leaves out: its binaries and caches, the made-up logins, and the database files. */
const KEEP_EXCLUDED = ["bin", "bun-cache", ".cache", "node_modules", "agy-logins", "*.db", "*.db-wal", "*.db-shm"]
const SessionIds = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const decodeSessionIds = Schema.decodeUnknownOption(SessionIds)

/**
 * A failing scenario's scratch, kept under `dest` before the run removes it: the scenario's own dir, the server's
 * (the project with each run dir and unit log, the lanes, the log folder, the plugins' files), and every session the
 * server holds with its messages as the API returns them. What cannot be kept is said in `dest/keep-errors.txt`.
 */
const keep = (dir: string, serverRoot: string, dest: string, server: Option.Option<Server>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const errors: Array<string> = []
    const noted = (what: string) => (cause: unknown) => Effect.sync(() => void errors.push(`${what}: ${Match.value(cause).pipe(Match.when(Match.instanceOf(ScenarioFailed), (failed) => `${failed.step}: ${failed.reason}`), Match.orElse(String)).slice(0, 400)}`))
    const copy = (from: string, to: string) =>
      Effect.flatMap(fs.exists(from), (there) =>
        Effect.when(
          exec("keep", "/usr/bin/rsync", ["-a", ...KEEP_EXCLUDED.flatMap((each) => ["--exclude", each]), `${from}/`, `${to}/`], { cwd: "/", env: { PATH: "/usr/bin:/bin" } }).pipe(Effect.catch(noted(`copy ${from}`))),
          Effect.succeed(there),
        ),
      ).pipe(Effect.catch(noted(`copy ${from}`)))
    yield* fs.makeDirectory(`${dest}/sessions`, { recursive: true })
    yield* copy(dir, `${dest}/scenario`)
    yield* copy(serverRoot, `${dest}/server`)
    yield* Effect.forEach(Option.toArray(server), (up) =>
      Effect.gen(function* () {
        const listed = yield* up.get("/api/session?limit=500")
        yield* fs.writeFileString(`${dest}/sessions.json`, listed)
        const ids = Option.getOrElse(Option.map(decodeSessionIds(listed), (read) => read.data.map((each) => each.id)), () => [])
        yield* Effect.forEach(ids, (id) =>
          up.get(`/api/session/${id}/message?limit=200`).pipe(
            Effect.flatMap((text) => fs.writeFileString(`${dest}/sessions/${id}.json`, text)),
            Effect.catch(noted(`session ${id}`)),
          ),
        )
      }).pipe(Effect.catch(noted("sessions"))),
    )
    if (errors.length > 0) yield* fs.writeFileString(`${dest}/keep-errors.txt`, `${errors.join("\n")}\n`)
  }).pipe(Effect.catch((cause) => Console.error(`scenarios: ${dest} could not be kept: ${String(cause)}`)))

/** Runs `scenarios`, prints a line each, writes their evidence; answers how many failed. */
const runAll = Effect.fn("scenarios.runAll")(function* (input: RunInput, chosen: ReadonlyArray<Scenario>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = path.join(input.run, "s")
  const evidence = path.join(input.run, "evidence")
  const outer = yield* Effect.scope
  const spent = yield* Ref.make(Option.none<string>())
  const work = yield* exec("work", "/usr/bin/which", ["work"], { cwd: input.run, env: { PATH: `${input.home}/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin` } }).pipe(
    Effect.map((said) => Option.some(said.trim())),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
  const start = Effect.exit(
    Effect.gen(function* () {
      const built = yield* pairOf(input, scratch, spent)
      const started = yield* Clock.currentTimeMillis
      const skills = { owner: input.home, names: [...new Set(chosen.flatMap((scenario) => scenario.skills ?? []))] }
      const up = yield* startServer(built, placesOf(path, path.join(scratch, "server"), evidence), work, skills)
      yield* Console.log(`server: up in ${seconds((yield* Clock.currentTimeMillis) - started)} (${up.entries} plugin entries)`)
      return up
    }).pipe(Scope.provide(outer), Effect.mapError(asFailed)),
  )
  // The server is started once, by the first scenario that asks; a failed start answers every later ask the same.
  const held = yield* SynchronizedRef.make(Option.none<Exit.Exit<Server, ScenarioFailed>>())
  const server = SynchronizedRef.modifyEffect(held, (current) =>
    Option.match(current, {
      onSome: (exit) => Effect.succeed([exit, current] as const),
      onNone: () => Effect.map(start, (exit) => [exit, Option.some(exit)] as const),
    }),
  ).pipe(Effect.flatMap((exit) => exit))
  const one = (scenario: Scenario) =>
    Effect.gen(function* () {
      const dir = path.join(scratch, scenario.name)
      yield* fs.makeDirectory(dir, { recursive: true })
      const started = yield* Clock.currentTimeMillis
      const outcome = yield* outcomeOf(scenario).pipe(
        Effect.provideService(Scratch, { dir, root: scratch, evidence, fork: input.fork, repo: input.repo, server }),
      )
      const took = seconds((yield* Clock.currentTimeMillis) - started)
      yield* fs.writeFileString(path.join(evidence, `${scenario.name}.txt`), `${outcome.evidence.join("\n")}\n`)
      const first = Option.getOrElse(Arr.findFirst(outcome.evidence, (each) => each.startsWith("FAIL")), () => "")
      // A failing scenario's scratch stays, under its evidence; a passing one's goes with the run's scratch.
      const kept = path.join(evidence, `${scenario.name}-kept`)
      const started_ = Option.flatMap(yield* SynchronizedRef.get(held), (exit) => Exit.getSuccess(exit))
      if (!outcome.pass) yield* keep(dir, path.join(scratch, "server"), kept, Option.filter(started_, () => scenario.server))
      yield* Console.log(Option.getOrElse(Option.map(Option.liftPredicate(first, () => !outcome.pass), (why) => `FAIL ${scenario.name} (${took}): ${why.slice(5, 400)} [evidence: ${path.join(evidence, `${scenario.name}.txt`)}] [kept: ${kept}]`), () => `PASS ${scenario.name} (${took})`))
      return outcome.pass
    })
  const started = yield* Clock.currentTimeMillis
  const [onServer, beside] = yield* Effect.all(
    [Effect.forEach(chosen.filter((each) => each.server), one), Effect.forEach(chosen.filter((each) => !each.server), one, { concurrency: 2 })],
    { concurrency: 2 },
  )
  const passes = [...onServer, ...beside]
  const failed = passes.filter((pass) => !pass).length
  yield* Console.log(`scenarios: wall ${seconds((yield* Clock.currentTimeMillis) - started)}; evidence ${evidence}`)
  yield* Console.log(`scenarios: ${passes.length - failed} pass, ${failed} fail`)
  return failed
})

/** The cleanup the run's scope ends with: the processes the run started, then the scratch. */
const cleanup = (scratch: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const sampler = watch(process.pid, 500)
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Effect.promise(() => stopProcs(sampler.stop()))
        yield* exec("cleanup", "/bin/chmod", ["-R", "u+w", scratch], { cwd: "/", env: {} }).pipe(Effect.ignore)
        yield* fs.remove(scratch, { recursive: true, force: true }).pipe(Effect.ignore)
      }),
    )
  })

/** The run, on the scenarios it is given. */
export const runScenarios = Effect.fn("scenarios.run")(function* (all: ReadonlyArray<Scenario>, flags: Flags) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const named = Option.getOrElse(Option.map(flags.only, (list) => list.split(",").map((name) => name.trim()).filter((name) => name !== "")), () => [])
  const unknown = unknownNames(all, named)
  if (unknown.length > 0) return yield* Console.error(`scenarios: no scenario named ${unknown.join(", ")}`).pipe(Effect.andThen(new Exited({ code: 2 })))
  const here = yield* path.fromFileUrl(new URL("../..", import.meta.url))
  const repo = path.resolve(Option.getOrElse(flags.repo, () => here))
  const home = yield* Config.String("HOME")
  const changed = yield* Option.match(flags.changed, {
    onNone: () => Effect.succeed(Option.none<ReadonlyArray<string>>()),
    onSome: (range) => Effect.map(changedFiles(repo, range), (files) => Option.some<ReadonlyArray<string>>(files)),
  })
  const chosen = pick(all, named, changed)
  const run = yield* Option.match(flags.run, {
    onNone: () => fs.makeTempDirectory({ prefix: "scenarios-" }),
    onSome: (dir) => Effect.as(fs.makeDirectory(dir, { recursive: true }), path.resolve(dir)),
  })
  const scratch = path.join(run, "s")
  if (yield* fs.exists(scratch)) return yield* Console.error(`scenarios: ${scratch} is left from another run; remove it first`).pipe(Effect.andThen(new Exited({ code: 2 })))
  yield* Effect.all([fs.makeDirectory(scratch, { recursive: true }), fs.makeDirectory(path.join(run, "evidence"), { recursive: true })])
  yield* cleanup(scratch)
  yield* checkDisk(run)
  yield* Console.log(`scenarios: ${chosen.length} of ${all.length} (${chosen.map((each) => each.name).join(", ")}); run ${run}`)
  const failed = yield* runAll(
    { fork: path.resolve(flags.fork), repo, run, bun: process.execPath, home, resumeFrom: Option.map(flags.resumeCompiled, (dir) => path.resolve(dir)) },
    chosen,
  )
  if (failed > 0) return yield* new Exited({ code: 1 })
}, Effect.scoped)

interface Flags {
  readonly fork: string
  readonly only: Option.Option<string>
  readonly changed: Option.Option<string>
  readonly resumeCompiled: Option.Option<string>
  readonly run: Option.Option<string>
  readonly repo: Option.Option<string>
}

/** The command over a scenario set: `scenarios/run.ts` gives the kept ones, the runner's test a fake set. */
export const scenariosCommand = (all: ReadonlyArray<Scenario>) =>
  Command.make(
    "scenarios",
    {
      fork: Flag.String("fork").pipe(Flag.withDescription("The fork checkout to build (read only)")),
      only: Flag.String("only").pipe(Flag.withDescription("Comma-separated scenario names"), Flag.optional),
      changed: Flag.String("changed").pipe(Flag.withDescription("<base>..<head>: only the scenarios covering a changed path, and the always ones"), Flag.optional),
      resumeCompiled: Flag.String("resume-compiled").pipe(Flag.withDescription("An earlier run's folder or its compiled folder: skip the build"), Flag.optional),
      run: Flag.String("run").pipe(Flag.withDescription("The run folder (default: a new one under TMPDIR)"), Flag.optional),
      repo: Flag.String("repo").pipe(Flag.withDescription("The repository the diff and the tree come from (default: this one)"), Flag.optional),
    },
    (flags) => runScenarios(all, flags),
  )
