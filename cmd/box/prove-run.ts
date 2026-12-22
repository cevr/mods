/**
 * One proof run of boxed children on the BUILT host (cmd/box/prove.ts and prove-agy.ts): the real-host fixture
 * (testbeds/box/real-host.fixture.ts: the fork through its SDK with every server plugin daily installs, in daily's order, a scripted
 * model) on a scratch HOME, XDG dirs and workspace, with agy the FAKE agy (scenarios/fake-agy.ts: no Antigravity
 * request, no sign-in; its sign-in marker is written in a scratch login).
 *
 * First a preflight, before any box exists: the same host with one unboxed worker, an instabox and an ssh that refuse
 * everything. The host must answer (the worker's script runs out); one that did not load stops the proof with no box
 * made. Then the run: real boxes through the mods-fix- naming wrapper (testbeds/box/named-instabox.ts: 2 vCPUs, 4096 MiB,
 * --delete-after 30m), or with --dry-run the fake instabox and ssh over scratch directories (fixtures/fake-cli.ts).
 * Whatever box of the run is still listed at its end is removed, and the run's boxes as instabox lists them are printed.
 */
import { Config, Console, Data, Effect, Match, FileSystem, Option, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { quote } from "@dotfiles/opencode-box/cli/instabox"
import { fakeCli } from "./fixtures/fake-cli.ts"
import { namedCli, PREFIX } from "../../testbeds/box/named-instabox.ts"
import { type Child, type Plan, Result } from "../../testbeds/box/real-host.fixture.ts"

/** One check's verdict, as the proof prints it. */
export interface Checked {
  readonly item: string
  readonly pass: boolean
  readonly detail: string
}

class ProveFailed extends Data.TaggedError("ProveFailed")<{ readonly message: string }> {}

const Call = Schema.fromJsonString(Schema.Struct({ at: Schema.Number, argv: Schema.Array(Schema.String), exit: Schema.Number }))
export type Call = Schema.Schema.Type<typeof Call>
const Listed = Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.String })))
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A check's line as a proof prints it: PASS, or FAIL with why. */
export const lineOf = (each: Checked) =>
  Match.value(each.pass).pipe(
    Match.when(true, () => `PASS ${each.item}`),
    Match.orElse(() => `FAIL ${each.item}: ${each.detail}`),
  )
const decodeResult = Schema.decodeUnknownEffect(Schema.fromJsonString(Result))

/** What one proof run saw: the fixture's result, the instabox calls, the scratch workspace, how it ended. */
export interface Ran {
  readonly result: Result
  readonly calls: ReadonlyArray<Call>
  readonly workspace: string
  /** The second workspace (the agy child's). */
  readonly second: string
  readonly boxes: string
  readonly homeLog: string
  /** The second workspace's log (the agy child's: two boxes do not commit to one branch). */
  readonly secondLog: string
  readonly said: string
}

/** The search path's first executable of that name. */
const which = (search: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const dir of search.split(":").filter((each) => each !== "")) {
      const file = path.join(dir, name)
      if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) return Option.some(file)
    }
    return Option.none<string>()
  })
const need = (search: string, name: string) =>
  Effect.flatMap(which(search, name), Option.match({ onNone: () => Effect.fail(new ProveFailed({ message: `no ${name} on PATH` })), onSome: Effect.succeed }))

export interface ProveOptions {
  /** The children, their plan; sizes are the wrapper's whatever a child asks. */
  readonly plan: (workspace: string, unit: string, second: string) => Plan
  /** The fake instabox and ssh instead of real boxes. */
  readonly dryRun: boolean
  /** How long the fake's create stays "creating", ms (a dry run). */
  readonly createMs: number
}

/** The preflight and the run: the run's view, or the preflight's refusal (no box made). */
export const proveRun = (options: ProveOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fork = yield* Config.String("OPENCODE_DEV")
    const search = yield* Config.String("PATH")
    const realHome = yield* Config.String("HOME")
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-prove-" }))
    const home = path.join(base, "home")
    const state = path.join(home, ".local/state")
    const fixture = yield* path.fromFileUrl(new URL("../../testbeds/box/real-host.fixture.ts", import.meta.url))
    const fakeAgy = yield* path.fromFileUrl(new URL("../../scenarios/fake-agy.ts", import.meta.url))
    const root = path.dirname(path.dirname(fixture))

    // The fake agy as agy, signed in on one scratch login, its usage sample's resets dated from now.
    const agyBin = path.join(base, "agy-bin")
    yield* fs.makeDirectory(agyBin, { recursive: true })
    yield* fs.writeFileString(path.join(agyBin, "agy"), `#!/bin/sh\nFAKE_AGY_USAGE_NOW=1 exec bun ${quote(fakeAgy)} "$@"\n`, { mode: 0o755 })
    const signedIn = path.join(state, "opencode-agy", "main", ".gemini", "antigravity-cli")
    yield* fs.makeDirectory(signedIn, { recursive: true })
    yield* fs.writeFileString(path.join(signedIn, "fake-agy-signed-in"), "")

    /** One fixture run on a fresh workspace, with \`tools\` first on its PATH. */
    const once = (name: string, plan: (workspace: string, unit: string, second: string) => Plan, tools: string, boxes: string) =>
      Effect.gen(function* () {
        const dir = path.join(base, name)
        const workspace = path.join(dir, "workspace")
        const second = path.join(dir, "second")
        const unit = path.join(dir, "unit")
        yield* fs.makeDirectory(unit, { recursive: true })
        const git = (where: string, ...argv: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.flatMap(spawner.spawn(ChildProcess.make("git", ["-C", where, "-c", "user.name=Home", "-c", "user.email=home@example.invalid", ...argv], { forceKillAfter: "5 seconds" })), (child) =>
              Effect.zipWith(child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode, (out) => out.trim()),
            ),
          )
        for (const where of [workspace, second]) {
          yield* fs.makeDirectory(where, { recursive: true })
          yield* git(where, "init", "-q", "-b", "unit")
          yield* fs.writeFileString(path.join(where, "a.txt"), "home side\n")
          yield* git(where, "add", "a.txt")
          yield* git(where, "commit", "-q", "-m", "first")
        }
        const planFile = path.join(dir, "plan.json")
        yield* fs.writeFileString(planFile, toJson(plan(workspace, unit, second)))
        const said = yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(
              ChildProcess.make("bun", ["--no-env-file", fixture], {
                cwd: root,
                extendEnv: false,
                stdin: "ignore",
                forceKillAfter: "3 seconds",
                env: {
                  PATH: `${tools}:${agyBin}:${search}`,
                  HOME: home,
                  TMPDIR: dir,
                  XDG_CONFIG_HOME: path.join(home, ".config"),
                  XDG_DATA_HOME: path.join(home, ".local/share"),
                  XDG_STATE_HOME: state,
                  XDG_CACHE_HOME: path.join(home, ".cache"),
                  OPENCODE_DISABLE_MODELS_FETCH: "1",
                  OPENCODE_DEV: fork,
                  REAL_HOST_BASE: dir,
                  REAL_HOST_FORK: fork,
                  REAL_HOST_PLAN: planFile,
                  REAL_HOST_BOXES: boxes,
                },
              }),
            )
            const [out, err, code] = yield* Effect.all([child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode], { concurrency: 3 })
            return `exit ${code}\n${out}\n${err}`.slice(-4000)
          }),
        )
        const file = path.join(dir, "result.json")
        const result = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeResult), Effect.option)
        const log = yield* fs.readFileString(path.join(boxes, "calls.log")).pipe(Effect.orElseSucceed(() => ""))
        const calls = log.split("\n").flatMap((line) => Option.toArray(Schema.decodeUnknownOption(Call)(line)))
        const homeLog = yield* git(workspace, "log", "--format=%s", "-3")
        const secondLog = yield* git(second, "log", "--format=%s", "-3")
        return { result, calls, workspace, second, boxes, homeLog, secondLog, said }
      })

    // Preflight: one unboxed worker on a host whose instabox and ssh refuse everything.
    const refusing = path.join(base, "refusing")
    yield* fs.makeDirectory(path.join(refusing, "bin"), { recursive: true })
    for (const tool of ["instabox", "ssh"])
      yield* fs.writeFileString(path.join(refusing, "bin", tool), `#!/bin/sh\necho "prove preflight: ${tool} refused" >&2\nexit 3\n`, { mode: 0o755 })
    const probe: Child = { agent: "worker", script: { name: "P", steps: [{ tool: "kernel", input: { code: '"preflight " + (1 + 1)' } }, { text: "P: done" }] } }
    const pre = yield* once("preflight", () => ({ children: [probe], limitMs: 120_000 }), path.join(refusing, "bin"), refusing)
    const answered = Option.exists(pre.result, (result) => result.problems.length === 0 && (result.results["P"]?.[0] ?? "").includes("preflight 2"))
    if (!answered) return { preflight: { item: "preflight", pass: false, detail: `the scratch host did not answer before any box was made: ${pre.said}` } satisfies Checked, ran: Option.none<Ran>() }
    yield* Console.log("PASS preflight: the scratch host with every plugin answers; no box made yet")

    // The run: the fake, or real boxes under the prove's names.
    const boxes = path.join(base, "boxes")
    const bin = yield* Match.value(options.dryRun).pipe(
      Match.when(true, () => fakeCli(boxes, search)),
      Match.orElse(() =>
        Effect.gen(function* () {
          return yield* namedCli(boxes, yield* need(search, "instabox"), yield* need(search, "ssh"), realHome)
        }),
      ),
    )
    if (options.dryRun) yield* fs.writeFileString(path.join(boxes, "create-delay-ms"), String(options.createMs))
    const instaboxAt = path.join(bin, "instabox")
    /** The run's boxes as instabox lists them (the plugin's names). */
    const listed = Effect.scoped(
      Effect.flatMap(spawner.spawn(ChildProcess.make(instaboxAt, ["ls", "--json"], { forceKillAfter: "5 seconds" })), (child) => child.stdout.pipe(Stream.decodeText(), Stream.mkString)),
    ).pipe(
      Effect.map((text) => Option.getOrElse(Schema.decodeUnknownOption(Listed)(text.trim()), () => [])),
      Effect.orElseSucceed(() => []),
    )
    // The run's instabox lists before the run (signed in, reachable): else it stops here, with no box made.
    const lists = yield* Effect.scoped(
      Effect.flatMap(spawner.spawn(ChildProcess.make(instaboxAt, ["ls", "--json"], { forceKillAfter: "5 seconds" })), (child) =>
        Effect.all([child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode], { concurrency: 2 }),
      ),
    )
    if (Number(lists[1]) !== 0) return { preflight: { item: "preflight", pass: false, detail: `the run's instabox does not list (exit ${lists[1]}): ${lists[0].slice(-600)}` } satisfies Checked, ran: Option.none<Ran>() }
    const ran = yield* once("run", options.plan, bin, boxes).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          // Whatever box this run made and instabox still lists is removed, whatever happened.
          const log = yield* fs.readFileString(path.join(boxes, "calls.log")).pipe(Effect.orElseSucceed(() => ""))
          const made = new Set(log.split("\n").flatMap((line) => Option.toArray(Schema.decodeUnknownOption(Call)(line))).filter((call) => call.argv[0] === "create").map((call) => call.argv[call.argv.indexOf("--name") + 1] ?? ""))
          const left = (yield* listed).filter((box) => made.has(box.name))
          for (const box of left) yield* Effect.ignore(Effect.scoped(Effect.flatMap(spawner.spawn(ChildProcess.make(instaboxAt, ["rm", box.name, "--yes"], { forceKillAfter: "5 seconds" })), (child) => child.exitCode)))
          yield* Console.log(`left of this run at its end: ${left.length}, removed`)
          const after = (yield* listed).filter((box) => made.has(box.name))
          const named = Option.getOrElse(Option.liftPredicate(after.map((box) => `${box.name} ${box.state}`).join(", "), (text) => text !== ""), () => "none")
          yield* Console.log(`instabox ls, this run's boxes (${PREFIX}*): ${named}`)
        }).pipe(Effect.ignore),
      ),
    )
    const result = yield* Option.match(ran.result, { onNone: () => Effect.fail(new ProveFailed({ message: `the run wrote no result: ${ran.said}` })), onSome: Effect.succeed })
    return { preflight: { item: "preflight", pass: true, detail: "" } satisfies Checked, ran: Option.some<Ran>({ ...ran, result }) }
  })
