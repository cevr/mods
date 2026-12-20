// @reads all
// @reads-reason the child cmd/box/real-host.fixture.ts loads every server plugin daily installs (scripts/daily.ts serverEntries) and the fork's SDK through loadKernelSdk, the approved loader
// accept: one at a time (it boots real OpenCode with every server plugin twice, a home restart, over the fake instabox).
// A boxed child on the REAL host: the fork through its SDK with every server plugin daily installs, in daily's order
// (cmd/box/real-host.fixture.ts), on a scripted model, its boxes the fake instabox and ssh over scratch directories
// (fixtures/fake-cli.ts), each create held a few seconds in "creating". One run, three children started from a root
// kernel cell:
// - A, a boxed worker (the kernel is its runtime): its first cell runs while its box is still being made; a direct
//   shell call answers as the unboxed worker's does (the host does not offer it); a cell's tools.shell, write, read,
//   edit, glob, grep and job act in its box; the home restarts at a hold and its next cell runs; its commit comes home.
// - B, a boxed child of an agent without the kernel (the host offers it the tools directly): its direct shell, write,
//   read, edit, glob and grep act in its box.
// - D, the same worker unboxed: its direct shell call's answer, the one A's must equal.
// Each child gets exactly one create and its box one rm, after its work.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Deferred, Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hangGuard } from "../../tests/hang-guard.ts"
import { gitInit } from "../../tests/git-repo.ts"
import { scratchInput } from "../../tests/read-path.ts"
import { checkoutBun } from "../../tests/scratch-child.ts"
import { fakeCli } from "./fixtures/fake-cli.ts"
import type { Plan, Result } from "./real-host.fixture.ts"
import { Result as ResultSchema } from "./real-host.fixture.ts"

/** How long one run may take before it is stopped. */
const LIMIT_MS = 300_000
/** How long a fake create stays "creating": the first cell asks for its worker's place meanwhile. */
const CREATE_MS = 3_000

const CALL = Schema.fromJsonString(Schema.Struct({ at: Schema.Number, argv: Schema.Array(Schema.String), exit: Schema.Number }))
const decodeCall = Schema.decodeUnknownOption(CALL)

/** A cell that writes a file with node:fs where it runs, and says where its shell is. */
/** What a tool answered, as text (a shell's answer is its handle, an object). */
const SAID = "const said = (value) => (typeof value === \"string\" ? value : JSON.stringify(value))"

const FIRST_CELL = [
  SAID,
  'import { writeFileSync } from "node:fs"',
  'writeFileSync("cell-made.txt", "made by the first cell\\n")',
  'said(await tools.shell({ command: "pwd", description: "where the cell is" }))',
].join(";\n")

/** A cell that calls every routed tool, job too, and answers what each said, as JSON. */
const TOOLS_CELL = [
  SAID,
  "const out = {}",
  'out.shell = said(await tools.shell({ command: "pwd", description: "where" }))',
  'out.write = said(await tools.write({ path: "w.txt", content: "alpha\\n" }))',
  'out.read = said(await tools.read({ path: "w.txt" }))',
  'out.edit = said(await tools.edit({ path: "w.txt", oldString: "alpha", newString: "beta" }))',
  'out.glob = said(await tools.glob({ pattern: "*.txt" }))',
  'out.grep = said(await tools.grep({ pattern: "beta" }))',
  'const started = said(await tools.job({ command: "pwd; echo job-ran" }))',
  'const id = (/job_[A-Za-z0-9_-]+/.exec(started) ?? ["none"])[0]',
  'out.job = started + "\\n" + said(await tools.job({ action: "wait", id, ms: 30000 }))',
  "JSON.stringify(out)",
].join(";\n")

const COMMIT = "git add -A && git -c user.name=boxed -c user.email=boxed@example.invalid commit -q -m 'box commit' && git rev-parse HEAD"

const planOf = (workspace: string, unit: string): Plan => ({
  limitMs: LIMIT_MS - 30_000,
  restartAt: "restart",
  agents: {
    "plain-tools": {
      mode: "subagent",
      description: "A scratch agent without the kernel: the host offers it its tools directly.",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "kernel", resource: "*", effect: "deny" },
      ],
    },
  },
  children: [
    {
      agent: "worker",
      box: { workspace, unit },
      script: {
        name: "A",
        steps: [
          { tool: "kernel", input: { code: FIRST_CELL } },
          { tool: "shell", input: { command: "pwd", description: "a direct call" } },
          { tool: "kernel", input: { code: TOOLS_CELL } },
          { hold: "restart", tool: "kernel", input: { code: '"after the restart"' } },
          { tool: "kernel", input: { code: `${SAID};\nsaid(await tools.shell({ command: ${JSON.stringify(COMMIT)}, description: "commit" }))` } },
          { text: "A: done" },
        ],
      },
    },
    {
      agent: "plain-tools",
      box: { workspace },
      script: {
        name: "B",
        steps: [
          { tool: "shell", input: { command: "pwd", description: "where" } },
          { tool: "write", input: { path: "w.txt", content: "alpha\n" } },
          { tool: "read", input: { path: "w.txt" } },
          { tool: "edit", input: { path: "w.txt", oldString: "alpha", newString: "beta" } },
          { tool: "glob", input: { pattern: "*.txt" } },
          { tool: "grep", input: { pattern: "beta" } },
          { text: "B: done" },
        ],
      },
    },
    {
      agent: "worker",
      script: { name: "D", steps: [{ tool: "shell", input: { command: "pwd", description: "a direct call" } }, { text: "D: done" }] },
    },
  ],
})

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

interface Ran {
  readonly result: Result
  readonly calls: ReadonlyArray<{ readonly at: number; readonly argv: ReadonlyArray<string>; readonly exit: number }>
  readonly boxRoot: string
  readonly workspace: string
  readonly homeLog: string
  readonly said: string
}

/** One run of the real host over the fake boxes. */
const boot = Effect.gen(function* () {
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
    Effect.flatMap(spawner.spawn(ChildProcess.make("git", ["-C", workspace, "-c", "user.name=Home", "-c", "user.email=home@example.invalid", ...argv])), (child) =>
      Effect.zipWith(text(child.stdout), child.exitCode, (out) => out.trim()),
    ).pipe(Effect.scoped)
  yield* git("add", "a.txt")
  yield* git("commit", "-q", "-m", "first")
  const planFile = path.join(base, "plan.json")
  yield* fs.writeFileString(planFile, Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(planOf(workspace, unit)))
  const { argv, cwd, env } = checkoutBun("cmd/box/real-host.fixture.ts", {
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
  yield* fs.writeFileString(path.join(boxRoot, "create-delay-ms"), String(CREATE_MS))
  const [bun = "bun", ...args] = argv
  const child = yield* spawner.spawn(
    ChildProcess.make(bun, args, { cwd, env: { ...env, PATH: `${bin}:${searched}` }, extendEnv: false, stdin: "ignore", forceKillAfter: "3 seconds" }),
  )
  const output = yield* Effect.all([text(child.stdout), text(child.stderr)], { concurrency: 2 }).pipe(Effect.forkScoped)
  const code = yield* child.exitCode.pipe(Effect.timeoutOption(`${LIMIT_MS} millis`))
  const [stdout, stderr] = Option.getOrElse(yield* Fiber.join(output).pipe(Effect.timeoutOption("5 seconds")), () => ["", ""])
  const said = `exit ${Option.getOrElse(Option.map(code, String), () => "none: past its time")}\n${stdout}\n${stderr}`.slice(-6000)
  const file = path.join(base, "result.json")
  if (!(yield* fs.exists(scratchInput(file)))) return yield* Effect.die(`the real host run wrote no result: ${said}`)
  const result = yield* fs.readFileString(scratchInput(file)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ResultSchema))))
  const log = yield* fs.readFileString(path.join(boxRoot, "calls.log")).pipe(Effect.orElseSucceed(() => ""))
  const calls = log.split("\n").flatMap((line) => Option.toArray(decodeCall(line)))
  const homeLog = yield* git("log", "--format=%s", "-3")
  const ran: Ran = { result, calls, boxRoot, workspace, homeLog, said }
  return ran
}).pipe(Effect.scoped, Effect.orDie)

/** The one boot, shared by every test: the first starts it, the rest wait for it. */
const shared = { boot: Option.none<Deferred.Deferred<Ran>>() }
const ran = Effect.gen(function* () {
  if (Option.isSome(shared.boot)) return yield* Deferred.await(shared.boot.value)
  const started = yield* Deferred.make<Ran>()
  shared.boot = Option.some(started)
  yield* Deferred.complete(started, boot)
  return yield* Deferred.await(started)
})

const resultsOf = (run: Ran, name: string) => Option.getOrElse(Option.fromUndefinedOr(run.result.results[name]), () => [])
const nameAfter = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1] ?? ""

describe("a boxed child on the real host, with every plugin daily installs", () => {
  it.live.layer(BunServices.layer)(
    "the run finishes: every child's script ran out, the home restarted once, every box went",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        expect({ problems: run.result.problems, restarted: run.result.restarted, done: Object.keys(run.result.doneAt).toSorted(), gone: run.result.goneAt !== undefined }).toEqual({
          problems: [],
          restarted: true,
          done: ["A", "B", "D", "root"],
          gone: true,
        })
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "a boxed worker's cells run in its box, its first while the box is still being made, and every routed tool and job act there",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const [first = "", , tools = "", after = ""] = resultsOf(run, "A")
        expect(first).toContain(run.boxRoot + "/boxes/box-")
        expect(first).not.toContain("box:")
        const out = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))(tools.slice(tools.indexOf("{"), tools.lastIndexOf("}") + 1))
        expect(out["shell"]).toContain(run.boxRoot + "/boxes/box-")
        expect(out["read"]).toContain("alpha")
        expect(out["glob"]).toContain("w.txt")
        expect(out["grep"]).toContain("beta")
        expect(out["job"]).toContain("job-ran")
        expect(out["job"]).toContain(run.boxRoot + "/boxes/box-")
        expect(after).toContain("after the restart")
        const fs = yield* FileSystem.FileSystem
        expect(yield* fs.exists(run.workspace + "/w.txt")).toBe(false)
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "a boxed worker's direct call to a tool its host does not offer answers as the unboxed worker's does, not with a box refusal",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const direct = resultsOf(run, "A")[1] ?? ""
        expect(direct).not.toContain("box:")
        expect(direct).toBe(resultsOf(run, "D")[0] ?? "missing")
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "a boxed child offered the tools directly runs its shell, write, read, edit, glob and grep in its box",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const [shell = "", write = "", read = "", edit = "", glob = "", grep = ""] = resultsOf(run, "B")
        for (const said of [shell, write, read, edit, glob, grep]) expect(said).not.toContain("box:")
        expect(shell).toContain(run.boxRoot + "/boxes/box-")
        expect(read).toContain("alpha")
        expect(glob).toContain("w.txt")
        expect(grep).toContain("beta")
      }),
    hangGuard("long-fork-scenario"),
  )

  it.live.layer(BunServices.layer)(
    "each boxed child gets exactly one create and its box one rm, after its work; the worker's commit comes home",
    () =>
      Effect.gen(function* () {
        const run = yield* ran
        const creates = run.calls.filter((call) => call.argv[0] === "create").map((call) => nameAfter(call.argv, "--name"))
        const rms = run.calls.filter((call) => call.argv[0] === "rm").map((call) => call.argv[1] ?? "")
        expect(creates.length).toBe(2)
        expect(new Set(creates).size).toBe(2)
        expect(rms.toSorted()).toEqual(creates.toSorted())
        const lastDone = Math.max(...["A", "B"].map((name) => Option.getOrElse(Option.fromUndefinedOr(run.result.doneAt[name]), () => Infinity)))
        expect(run.calls.filter((call) => call.argv[0] === "rm" && call.at < Math.min(...["A", "B"].map((name) => run.result.doneAt[name] ?? 0))).length).toBe(0)
        expect(lastDone).toBeLessThan(Infinity)
        expect(run.homeLog.split("\n")[0]).toBe("box commit")
      }),
    hangGuard("long-fork-scenario"),
  )
})
