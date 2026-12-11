// `bun scenarios/run.ts --fork <fork checkout> [--only a,b] [--changed <base>..<head>] [--rerun-failed <run>] [--jobs N]
// [--candidate <mods commit>] [--resume-compiled <dir>] [--run <dir>]`: takes the pair from the host's pair cache
// (scenarios/runner/cache.ts; made there once per fork and mods commit) or from a compiled folder, then runs the kept
// scenarios (those a diff can touch with `--changed`, and the always ones) `--jobs` at a time, the longest known first.
// Each scenario has a scratch of its own: its folder, and on its first ask a server of its own (scenarios/runner/server.ts)
// with its own home, store, ports, scripted model and refusing proxy; the run checks that no two scenarios shared a home,
// a store or a port (`<run>/isolation.json`). One line each, and `scenarios: <n> pass, <m> fail`; exit 0 only when none
// failed. Evidence goes under `<run>/evidence` (a scenario's server logs under `<run>/evidence/<name>/`), the verdicts
// under `<run>/verdicts.json` (`--rerun-failed <run>` runs that run's failed ones alone). On any end, a fail or SIGINT
// included, every server stops, every process the run started (every descendant sampled while it ran,
// scripts/leaks.ts) is stopped, and the scratch `<run>/s` is removed. A failing scenario's scratch is kept first,
// under `<run>/evidence/<name>-kept` (`keep`), its FAIL line naming it. A run folder the run made under TMPDIR (no
// `--run`) goes whole as the run ends, and each start sweeps those a killed run left (scenarios/runner/temp-run.ts).
import { Array as Arr, Boolean as Bool, Cause, Clock, Config, Console, Data, Duration, Effect, Exit, FileSystem, Match, Option, Order, Path, PubSub, Ref, Schema, Scope, Stream, SynchronizedRef } from "effect"
import { Command, Flag } from "effect/cli"
import { stop as stopProcs, watch } from "../../scripts/leaks.ts"
import { cacheRoot } from "./cache.ts"
import { isolationClashes, type Isolation } from "./isolation.ts"
import { cachedPair, checkDisk, resume } from "./pair.ts"
import { type Outcome, pick, type Scenario, ScenarioFailed, Scratch, unknownNames } from "./scenario.ts"
import { scenarioFiles } from "./impact.ts"
import { exec, placesOf, type Ports, type Server, startServer } from "./server.ts"
import { runFolder } from "./temp-run.ts"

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
    Effect.catchCause((cause) =>
      Effect.succeed<Outcome>({
        pass: false,
        evidence: [`FAIL could not run: ${Option.match(Option.filter(Cause.findErrorOption(cause), (error) => error instanceof ScenarioFailed), { onNone: () => Cause.pretty(cause).slice(0, 1500), onSome: (error) => `${error.step}: ${error.reason}`.slice(0, 1500) })}`],
      }),
    ),
  )

interface RunInput {
  readonly fork: string
  readonly repo: string
  readonly run: string
  /** Whether the run made `run` under the temp dir, to remove as it ends (`--run` absent). */
  readonly owned: boolean
  readonly bun: string
  readonly home: string
  readonly resumeFrom: Option.Option<string>
  /** How many scenarios run at once. */
  readonly jobs: number
  /** The host's pair cache. */
  readonly cache: string
  /** The mods commit the tree is made of: absent, the repository's HEAD. */
  readonly candidate: Option.Option<string>
  /** The fork commit the build is made of: absent, the fork checkout's HEAD. */
  readonly forkCommit: Option.Option<string>
}

/** The pair, built or resumed; the time it took goes to `spent`. */
const pairOf = (input: RunInput, scratch: string) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const had = yield* Option.match(input.resumeFrom, {
      onNone: () => cachedPair({ fork: input.fork, repo: input.repo, run: input.run, scratch, bun: input.bun, home: input.home }, input.cache, input.candidate, input.forkCommit),
      onSome: (dir) => Effect.map(Effect.catch(resume(dir), () => resume(`${dir}/compiled`)), (built) => ({ built, how: `reused ${dir}` })),
    })
    yield* Console.log(`build: ${had.how} (${seconds((yield* Clock.currentTimeMillis) - started)}; fork ${had.built.forkHead.slice(0, 12)}, mods ${had.built.modsHead.slice(0, 12)})`)
    return had.built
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
  const work = yield* exec("work", "/usr/bin/which", ["work"], { cwd: input.run, env: { PATH: `${input.home}/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin` } }).pipe(
    Effect.map((said) => Option.some(said.trim())),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
  // The pair is had once, by the first scenario that needs a server; a failure answers every later ask the same.
  const pair = yield* onceOf(Effect.exit(pairOf(input, scratch)))
  // The ports the run's live starts hold (server.ts `hold`): a start plans its numbers here before anything binds
  // them and lets them go when its scope ends, so a number a finished start held is free for the next start.
  const ports: Ports = yield* Ref.make<ReadonlySet<number>>(new Set())
  const isolation = yield* Ref.make<ReadonlyArray<Isolation>>([])
  // The run's turns: one each time a start plans its ports and one when its scenario ends. Two starts were live together
  // exactly when their turns interleave, which is what the isolation proof asks of a port two starts used (isolation.ts).
  const turns = yield* Ref.make(0)
  const turn = Ref.updateAndGet(turns, (count) => count + 1)
  const one = (scenario: Scenario) =>
    Effect.gen(function* () {
      const dir = path.join(scratch, scenario.name)
      const logs = path.join(evidence, scenario.name)
      yield* Effect.all([fs.makeDirectory(dir, { recursive: true }), fs.makeDirectory(logs, { recursive: true })], { concurrency: 2 })
      // Every change the scenario could wait on is a signal: its server's events, and any file written under its
      // scratch or its server's log folder (a store row, a log line, a marker). `until` (drive.ts) reads again on each.
      const changes = yield* PubSub.sliding<true>(1)
      const signal = PubSub.publish(changes, true).pipe(Effect.asVoid)
      yield* Effect.forEach([dir, logs], (folder) => fs.watch(folder, { recursive: true }).pipe(Stream.runForEach(() => signal), Effect.ignore, Effect.forkScoped), { discard: true })
      const scope = yield* Effect.scope
      const live = yield* Ref.make(Option.none<Server>())
      const startOne = Effect.gen(function* () {
        const built = yield* Effect.flatten(pair)
        const started = yield* Clock.currentTimeMillis
        const from = yield* turn
        const up = yield* startServer(built, placesOf(path, path.join(dir, "server"), logs), work, ports, signal)
        yield* Ref.set(live, Option.some(up))
        yield* Ref.update(isolation, (seen) => [...seen, { scenario: scenario.name, home: up.home, store: up.ledgerDir, ports: [up.ports.server, up.ports.model, up.ports.proxy], from, to: from }])
        yield* Console.log(`server: ${scenario.name} up in ${seconds((yield* Clock.currentTimeMillis) - started)} (${up.entries} plugin entries, port ${up.ports.server})`)
        return up
      }).pipe(Scope.provide(scope), Effect.mapError(asFailed))
      const server = yield* onceOf(Effect.exit(startOne))
      const seconds_ = yield* Ref.make(0)
      const another = (store: string) =>
        Effect.gen(function* () {
          const built = yield* Effect.flatten(pair)
          const n = yield* Ref.updateAndGet(seconds_, (count) => count + 1)
          const from = yield* turn
          const up = yield* startServer(built, placesOf(path, path.join(dir, `another-${n}`), path.join(logs, `another-${n}`), store), work, ports, signal)
          yield* Ref.update(isolation, (seen) => [...seen, { scenario: scenario.name, home: up.home, store: up.ledgerDir, ports: [up.ports.server, up.ports.model, up.ports.proxy], from, to: from }])
          return up
        }).pipe(Scope.provide(scope), Effect.mapError(asFailed))
      const started = yield* Clock.currentTimeMillis
      const ran = yield* outcomeOf(scenario).pipe(
        Effect.provideService(Scratch, { dir, root: dir, evidence, fork: input.fork, repo: input.repo, server: Effect.flatten(server), changes, another }),
      )
      // A request that reached the refusing proxy would have left for a provider: a fail, whatever the checks said.
      const asked = yield* Ref.get(live)
      const proxied = yield* Option.match(asked, { onNone: () => Effect.succeed<ReadonlyArray<string>>([]), onSome: (each) => each.proxied })
      const outcome: Outcome = Option.match(Arr.head(proxied), {
        onNone: () => ran,
        onSome: () => ({ pass: false, evidence: [...ran.evidence, `FAIL ${proxied.length} request(s) reached the refusing proxy: ${proxied.slice(0, 5).join(", ")}`] }),
      })
      // This scenario's starts are over: its turn says when, for the isolation proof (isolation.ts).
      const ended = yield* turn
      yield* Ref.update(isolation, (seen) => seen.map((each) => Bool.match(each.scenario === scenario.name, { onTrue: () => ({ ...each, to: ended }), onFalse: () => each })))
      const tookMs = (yield* Clock.currentTimeMillis) - started
      const took = seconds(tookMs)
      yield* fs.writeFileString(path.join(evidence, `${scenario.name}.txt`), `${outcome.evidence.join("\n")}\n`)
      const first = Option.getOrElse(Arr.findFirst(outcome.evidence, (each) => each.startsWith("FAIL")), () => "")
      // A failing scenario's scratch stays, under its evidence; a passing one's goes with the run's scratch.
      const kept = path.join(evidence, `${scenario.name}-kept`)
      if (!outcome.pass) yield* keep(dir, path.join(dir, "server"), kept, asked)
      yield* Console.log(Option.getOrElse(Option.map(Option.liftPredicate(first, () => !outcome.pass), (why) => `FAIL ${scenario.name} (${took}): ${why.slice(5, 400)} [evidence: ${path.join(evidence, `${scenario.name}.txt`)}] [kept: ${kept}]`), () => `PASS ${scenario.name} (${took})`))
      return { name: scenario.name, pass: outcome.pass, ms: tookMs }
    }).pipe(Effect.scoped)
  const known = yield* readDurations(input.cache)
  const ordered = Arr.sort(chosen, Order.mapInput(Order.flip(Order.Number), (scenario: Scenario) => known[scenario.name] ?? 60_000))
  const started = yield* Clock.currentTimeMillis
  const verdicts = yield* Effect.forEach(ordered, one, { concurrency: input.jobs })
  // A warm run makes no new executable: a new Mach-O file is one macOS checks (Gatekeeper), with a dialog on the
  // owner's screen. Every start runs the cached build by a link, its native libraries unpacked beside the build.
  const made = yield* machOsUnder(scratch)
  yield* fs.writeFileString(path.join(input.run, "executables.json"), `${Schema.encodeSync(Executables)(made)}\n`)
  yield* Effect.forEach(made, (file) => Console.log(`FAIL executables: a new executable under the run: ${file}`), { discard: true })
  const clashes = [...isolationClashes(yield* Ref.get(isolation)), ...made.map((file) => `new executable ${file}`)]
  yield* fs.writeFileString(path.join(input.run, "isolation.json"), `${Schema.encodeSync(IsolationRecord)({ starts: yield* Ref.get(isolation), clashes })}\n`)
  yield* Effect.forEach(clashes, (clash) => Console.log(`FAIL isolation: ${clash}`), { discard: true })
  yield* fs.writeFileString(path.join(input.run, "verdicts.json"), `${Schema.encodeSync(Verdicts)(Object.fromEntries(verdicts.map((each) => [each.name, each.pass])))}\n`)
  yield* fs.writeFileString(path.join(input.run, "seconds.json"), `${Schema.encodeSync(Seconds)(Object.fromEntries(verdicts.map((each) => [each.name, Math.round(each.ms / 100) / 10])))}\n`)
  yield* writeDurations(input.cache, { ...known, ...Object.fromEntries(verdicts.map((each) => [each.name, each.ms])) })
  const failed = verdicts.filter((each) => !each.pass).length + clashes.length
  yield* Console.log(`scenarios: wall ${seconds((yield* Clock.currentTimeMillis) - started)} at --jobs ${input.jobs}; evidence ${evidence}${Bool.match(input.owned, { onTrue: () => " (removed as the run ends; --run <dir> keeps it)", onFalse: () => "" })}`)
  yield* Console.log(`scenarios: ${verdicts.length - verdicts.filter((each) => !each.pass).length} pass, ${verdicts.filter((each) => !each.pass).length} fail`)
  return failed
})

const Executables = Schema.fromJsonString(Schema.Array(Schema.String))

/** The four bytes a Mach-O file (thin or fat, either order) or an ELF file (Linux) opens with. */
const MACH_O = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0x7f454c46])

/** Every regular Mach-O or ELF file under `dir` (a link is not one: it adds no file to check), by its opening bytes. */
export const machOsUnder = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* fs.readDirectory(dir, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const isMachO = (file: string) =>
      Effect.gen(function* () {
        const link = yield* fs.readLink(file).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
        if (link) return false
        const info = yield* fs.stat(file)
        if (info.type !== "File" || (info.mode & 0o111) === 0 || Number(info.size) < 4) return false
        const head = new Uint8Array(4)
        yield* Effect.scoped(Effect.flatMap(fs.open(file, { flag: "r" }), (opened) => opened.read(head)))
        return MACH_O.has(new DataView(head.buffer, head.byteOffset, 4).getUint32(0))
      }).pipe(Effect.orElseSucceed(() => false))
    return yield* Effect.filter(names.map((name) => path.join(dir, name)), isMachO, { concurrency: 8 })
  })

/** `effect` run on its first ask only; every later ask answers the first's exit. */
const onceOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(SynchronizedRef.make(Option.none<A>()), (held) =>
    SynchronizedRef.modifyEffect(held, (current) =>
      Option.match(current, {
        onSome: (value) => Effect.succeed([value, current] as const),
        onNone: () => Effect.map(effect, (value) => [value, Option.some(value)] as const),
      }),
    ),
  )

const IsolationRecord = Schema.fromJsonString(
  Schema.Struct({ starts: Schema.Array(Schema.Struct({ scenario: Schema.String, home: Schema.String, store: Schema.String, ports: Schema.Array(Schema.Number), from: Schema.optional(Schema.Number), to: Schema.optional(Schema.Number) })), clashes: Schema.Array(Schema.String) }),
)

const Durations = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number))

/** Each scenario's last time, ms, from the cache: the run starts the longest first, so the wall is the slowest one. */
const readDurations = (cache: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs: FileSystem.FileSystem) =>
    fs.readFileString(`${cache}/durations.json`).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Durations)), Effect.orElseSucceed((): Record<string, number> => ({}))),
  )

const writeDurations = (cache: string, durations: Record<string, number>) =>
  Effect.flatMap(FileSystem.FileSystem, (fs: FileSystem.FileSystem) =>
    fs.makeDirectory(cache, { recursive: true }).pipe(Effect.andThen(fs.writeFileString(`${cache}/durations.json`, `${Schema.encodeSync(Durations)(durations)}\n`)), Effect.ignore),
  )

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
  const failedBefore = yield* Option.match(flags.rerunFailed, { onNone: () => Effect.succeed<ReadonlyArray<string>>([]), onSome: (dir) => failedIn(path.resolve(dir)) })
  const asked = [...named, ...failedBefore]
  if (Option.isSome(flags.rerunFailed) && failedBefore.length === 0) return yield* Console.log(`scenarios: ${flags.rerunFailed.value} has no failed scenario to run again`)
  const reaches = yield* Option.match(changed, { onNone: () => Effect.succeed(new Map<string, ReadonlySet<string>>()), onSome: () => scenarioFiles(all.map((each) => each.name)) })
  const chosen = pick(all, asked, changed, reaches)
  // Made before the scratch's cleanup, so it is removed after it (a scope's finalizers run last first).
  const { dir: run, owned } = yield* runFolder("scenarios-", flags.run)
  const scratch = path.join(run, "s")
  if (yield* fs.exists(scratch)) return yield* Console.error(`scenarios: ${scratch} is left from another run; remove it first`).pipe(Effect.andThen(new Exited({ code: 2 })))
  yield* Effect.all([fs.makeDirectory(scratch, { recursive: true }), fs.makeDirectory(path.join(run, "evidence"), { recursive: true })])
  yield* cleanup(scratch)
  yield* checkDisk(run)
  yield* Console.log(`scenarios: ${chosen.length} of ${all.length} (${chosen.map((each) => each.name).join(", ")}); run ${run}`)
  const cache = cacheRoot({ HOME: home, MODS_SCENARIOS_CACHE: Option.getOrUndefined(yield* Config.option(Config.String("MODS_SCENARIOS_CACHE"))), XDG_CACHE_HOME: Option.getOrUndefined(yield* Config.option(Config.String("XDG_CACHE_HOME"))) })
  const jobs = Option.getOrElse(flags.jobs, () => defaultJobs())
  const input: RunInput = { fork: path.resolve(flags.fork), repo, run, owned, bun: process.execPath, home, resumeFrom: Option.map(flags.resumeCompiled, (dir) => path.resolve(dir)), jobs, cache, candidate: flags.candidate, forkCommit: flags.forkCommit }
  // A prewarm makes (or finds) the pair in the cache and runs nothing: what a land or a timer runs when the fork or main moves.
  if (flags.prewarm) return yield* pairOf(input, scratch).pipe(Effect.asVoid)
  const failed = yield* runAll(input, chosen)
  if (failed > 0) return yield* new Exited({ code: 1 })
}, Effect.scoped)

/** The scenarios a run's `verdicts.json` holds as failed. */
const failedIn = (run: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs: FileSystem.FileSystem) =>
    fs.readFileString(`${run}/verdicts.json`).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Verdicts)),
      Effect.map((verdicts) => Object.entries(verdicts).filter(([, pass]) => !pass).map(([name]) => name)),
      Effect.mapError(() => new Exited({ code: 2 })),
      Effect.tapError(() => Console.error(`scenarios: ${run}/verdicts.json cannot be read`)),
    ),
  )
const Verdicts = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean))
/** Each scenario's own time, seconds: `<run>/seconds.json`, the verify command's table. */
export const Seconds = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number))

/** As many scenarios at once as the host has cores: each is mostly a server waiting on its own events. */
/**
 * Scenarios at once when `--jobs` is not given: on macOS a quarter of the cores, at most 3 (every server is a full
 * OpenCode, and the owner works on that host); on Linux every core.
 */
export const defaultJobs = (platform: string = process.platform, cores: number = navigator.hardwareConcurrency): number =>
  Math.max(1, Bool.match(platform === "darwin", { onTrue: () => Math.min(Math.floor(cores / 4), 3), onFalse: () => cores }))

export interface Flags {
  readonly jobs: Option.Option<number>
  readonly forkCommit: Option.Option<string>
  readonly prewarm: boolean
  readonly rerunFailed: Option.Option<string>
  readonly candidate: Option.Option<string>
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
      forkCommit: Flag.String("fork-commit").pipe(Flag.withDescription("The fork commit to build (default: the fork checkout's HEAD)"), Flag.optional),
      prewarm: Flag.Boolean("prewarm").pipe(Flag.withDescription("Make or find the pair in the host's cache, run nothing"), Flag.withDefault(false)),
      jobs: Flag.Int("jobs").pipe(Flag.withDescription("How many scenarios run at once (default: min(cores/4, 3) on macOS, the cores on Linux)"), Flag.optional),
      rerunFailed: Flag.String("rerun-failed").pipe(Flag.withDescription("An earlier run's folder: run its failed scenarios alone"), Flag.optional),
      candidate: Flag.String("candidate").pipe(Flag.withDescription("The mods commit the plugin tree is made of (default: the repository's HEAD)"), Flag.optional),
      only: Flag.String("only").pipe(Flag.withDescription("Comma-separated scenario names"), Flag.optional),
      changed: Flag.String("changed").pipe(Flag.withDescription("<base>..<head>: only the scenarios covering a changed path, and the always ones"), Flag.optional),
      resumeCompiled: Flag.String("resume-compiled").pipe(Flag.withDescription("An earlier run's folder or its compiled folder: skip the build"), Flag.optional),
      run: Flag.String("run").pipe(Flag.withDescription("The run folder (default: a new one under TMPDIR)"), Flag.optional),
      repo: Flag.String("repo").pipe(Flag.withDescription("The repository the diff and the tree come from (default: this one)"), Flag.optional),
    },
    // A run stopped by a failed step (a bad range, the disk floor, a compile running elsewhere) says why: the entry
    // reports no error itself, so the exit code alone would be all it left.
    (flags) => runScenarios(all, flags).pipe(Effect.tapErrorTag("ScenarioFailed", (failed) => Console.error(`scenarios: stopped at ${failed.step}: ${failed.reason}`))),
  )
