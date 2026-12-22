// One run of the real host (testbeds/box/real-host.fixture.ts) over the fake instabox and ssh (fixtures/fake-cli.ts), in a
// scratch home with a git workspace and a unit folder: the real-host law and the box lifecycle law boot it.
import { Array as Arr, Config, Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { gitInit } from "../../tests/git-repo.ts"
import { scratchInput } from "../../tests/read-path.ts"
import { checkoutBun } from "../../tests/scratch-child.ts"
import { fakeCli } from "./fixtures/fake-cli.ts"
import { type Plan, type Result, Result as ResultSchema } from "../../testbeds/box/real-host.fixture.ts"

const CALL = Schema.fromJsonString(Schema.Struct({ at: Schema.Number, argv: Schema.Array(Schema.String), exit: Schema.Number }))
const decodeCall = Schema.decodeUnknownOption(CALL)

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

export interface Ran {
  readonly result: Result
  readonly calls: ReadonlyArray<{ readonly at: number; readonly argv: ReadonlyArray<string>; readonly exit: number }>
  readonly boxRoot: string
  readonly workspace: string
  readonly homeLog: string
  readonly said: string
}

/** How a run goes: its plan (over the run's workspace and unit folder), how long a create stays "creating", the phases. */
export interface Boot {
  readonly plan: (workspace: string, unit: string) => Plan
  readonly createMs: number
  readonly limitMs: number
  /** Each phase a process of its own over the same scratch (REAL_HOST_PHASE); none: one process. */
  readonly phases?: ReadonlyArray<"first" | "second">
}

/** One run of the real host over the fake boxes. */
export const boot = (given: Boot) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fork = yield* Config.String("OPENCODE_DEV")
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-real-host-" }))
  const home = path.join(base, "home")
  const workspace = path.join(base, "workspace")
  const unit = path.join(base, "unit")
  const boxRoot = path.join(base, "fake-instabox")
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(unit, { recursive: true })
  yield* fs.makeDirectory(workspace, { recursive: true })
  yield* Effect.sync(() => gitInit(workspace, ["-q", "-b", "unit"]))
  yield* fs.writeFileString(path.join(workspace, "a.txt"), "home side\n")
  const git = (...argv: ReadonlyArray<string>) =>
    Effect.flatMap(spawner.spawn(ChildProcess.make("git", ["-C", workspace, "-c", "user.name=Home", "-c", "user.email=home@example.invalid", ...argv], { forceKillAfter: "5 seconds" })), (child) =>
      Effect.zipWith(text(child.stdout), child.exitCode, (out) => out.trim()),
    ).pipe(Effect.scoped)
  yield* git("add", "a.txt")
  yield* git("commit", "-q", "-m", "first")
  const planFile = path.join(base, "plan.json")
  yield* fs.writeFileString(planFile, Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(given.plan(workspace, unit)))
  const { argv, cwd, env } = checkoutBun("testbeds/box/real-host.fixture.ts", {
    scratch: {
      HOME: home,
      TMPDIR: base,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      REAL_HOST_BASE: base,
      REAL_HOST_PLAN: planFile,
      REAL_HOST_BOXES: boxRoot,
    },
    external: { REAL_HOST_FORK: path.resolve(fork) },
    values: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
  })
  const searched = Option.getOrElse(Option.fromUndefinedOr(env["PATH"]), () => "/usr/bin:/bin")
  const bin = yield* fakeCli(boxRoot, searched)
  yield* fs.writeFileString(path.join(boxRoot, "create-delay-ms"), String(given.createMs))
  const [bun = "bun", ...args] = argv
  const once = (phase: Option.Option<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const phased = Option.match(phase, { onNone: () => ({}), onSome: (named) => ({ REAL_HOST_PHASE: named }) })
        const child = yield* spawner.spawn(
          ChildProcess.make(bun, args, { cwd, env: { ...env, ...phased, PATH: `${bin}:${searched}` }, extendEnv: false, stdin: "ignore", forceKillAfter: "3 seconds" }),
        )
        const output = yield* Effect.all([text(child.stdout), text(child.stderr)], { concurrency: 2 }).pipe(Effect.forkScoped)
        // A phase that kills itself (the home killed) ends by a signal: its exit says so.
        const code = yield* child.exitCode.pipe(Effect.map(String), Effect.orElseSucceed(() => "a signal"), Effect.timeoutOption(`${given.limitMs} millis`))
        const [stdout, stderr] = Option.getOrElse(yield* Fiber.join(output).pipe(Effect.timeoutOption("5 seconds")), () => ["", ""])
        return `${Option.getOrElse(phase, () => "run")}: exit ${Option.getOrElse(code, () => "none: past its time")}\n${stdout}\n${stderr}`.slice(-6000)
      }),
    )
  const phases = Option.getOrElse(Option.fromUndefinedOr(given.phases), (): ReadonlyArray<string> => [])
  const saids = yield* Effect.forEach(Arr.match(phases, { onEmpty: () => [Option.none<string>()], onNonEmpty: (named) => named.map((each) => Option.some(each)) }), once)
  const said = saids.join("\n")
  const file = path.join(base, "result.json")
  if (!(yield* fs.exists(scratchInput(file)))) return yield* Effect.die(`the real host run wrote no result: ${said}`)
  const result = yield* fs.readFileString(scratchInput(file)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ResultSchema))))
  const log = yield* fs.readFileString(path.join(boxRoot, "calls.log")).pipe(Effect.orElseSucceed(() => ""))
  const calls = log.split("\n").flatMap((line) => Option.toArray(decodeCall(line)))
  const homeLog = yield* git("log", "--format=%s", "-3")
  const ran: Ran = { result, calls, boxRoot, workspace, homeLog, said }
  return ran
}).pipe(Effect.scoped, Effect.orDie)


/** A script's tool results, in order, as its last request carried them. */
export const resultsOf = (run: Ran, name: string) => Option.getOrElse(Option.fromUndefinedOr(run.result.results[name]), () => [])
export const nameAfter = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1] ?? ""
