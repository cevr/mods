// NoBoxlessRun for a boxed child's kernel (the owner's ruling: a boxed child keeps the kernel, and its worker runs IN
// its box): nothing a boxed child's cell does acts on the home host except through a home-server-only tool. Over the
// fixture box (a scratch directory per box, run as ssh would: a clean environment, HOME the box's directory) the kernel's
// real worker is placed by the plugin (WORKER_PLACE "place": the bundle carried in, the box's channel), and cell
// programs made of five steps in every order are run: a file written with node:fs, a process spawned, an environment
// variable read, tools.read and tools.subagent. The first three are seen only in the box, tools.read reads the box, and
// tools.subagent reaches home. Without box nothing changes: the place is home.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Tool } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect, FileSystem, Layer, Match, Option, Path, Schema } from "effect"
import { carry } from "@dotfiles/opencode-box/carry"
import { dirRunner } from "@dotfiles/opencode-box/dir.fixture"
import { fakeInstabox } from "@dotfiles/opencode-box/fake"
import { type BoxName, boxNameOf } from "@dotfiles/opencode-box/instabox"
import type { Place } from "@dotfiles/opencode-box/place"
import { runner, type Run } from "@dotfiles/opencode-box/process/run"
import { type BoxFailed, Boxes, type BoxesService } from "@dotfiles/opencode-box/service"
import { layer } from "@dotfiles/opencode-box/supervisor"
import { buildBundle, NO_BUN, PROBE, type WorkerBundle } from "@dotfiles/opencode-box/worker"
import { Workers, type Cell } from "../../mods/kernel/service.ts"
import { KernelSessionId } from "../../mods/kernel/session.ts"
import { CallFailed } from "../../mods/kernel/tools.ts"
import * as ProcessWorkers from "../../mods/kernel/worker/workers.ts"
import { place as placeOver } from "../../mods/kernel/opencode/place.ts"
import { gitInit } from "../../tests/git-repo.ts"
import { BOX_RULES, type Sessions, wire } from "./server.ts"

const PARENT = "ses_parent"
const CHILD = "ses_child"
/** A variable only the home has: a cell in the box never sees it. */

const contextOf = (session: string): Tool.Context => ({
  sessionID: Schema.decodeUnknownSync(Session.ID)(session),
  agent: Schema.decodeUnknownSync(Agent.ID)("worker"),
  messageID: Schema.decodeUnknownSync(SessionMessage.ID)("msg_1"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_1"),
  progress: () => Effect.void,
  tool: { call: (name) => Effect.fail(new Tool.Error({ message: "no nested call: " + name })) },
})

const ok = (run: Run, cwd: string, ...argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* run(cwd, argv)
    if (ran.exitCode !== 0) return yield* Effect.die(argv.join(" ") + ": " + ran.stderr)
    return new TextDecoder().decode(ran.stdout).trim()
  })

const memorySessions = () => {
  const places = new Map<string, Place>()
  const sessions: Sessions = {
    registered: () => Effect.succeed(Option.none()),
    placeOf: (session) => Effect.succeed(Option.fromUndefinedOr(places.get(session))),
    box: (session, place) => Effect.sync(() => void places.set(session, place)),
    notify: () => Effect.void,
    gone: () => Effect.succeed(false),
  }
  return { sessions, places }
}

/** A box's answer to an exec, in place of the fixture's (a box without bun). */
type Answering = (argv: ReadonlyArray<string>) => Option.Option<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>

/** A home repository on branch "unit", a unit directory, the fixture boxes, the supervisor and the worker bundle. */
const worldWith = (answering: Answering) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-kernel-" }))
  const workspace = path.join(dir, "home", "workspace")
  const unit = path.join(dir, "home", "unit")
  yield* fs.makeDirectory(workspace, { recursive: true })
  yield* fs.makeDirectory(unit, { recursive: true })
  yield* Effect.sync(() => gitInit(workspace, ["-q", "-b", "unit"]))
  yield* ok(run, workspace, "git", "config", "user.name", "Home")
  yield* ok(run, workspace, "git", "config", "user.email", "home@example.invalid")
  yield* fs.writeFileString(path.join(workspace, "a.txt"), "home side\n")
  yield* ok(run, workspace, "git", "add", "a.txt")
  yield* ok(run, workspace, "git", "commit", "-q", "-m", "first")
  const boxRoot = path.join(dir, "boxes")
  const inDir = yield* dirRunner(boxRoot)
  const fake = fakeInstabox({ run: Object.assign((box: BoxName, argv: ReadonlyArray<string>, stdin: string) => Option.match(answering(argv), { onNone: () => inDir(box, argv, stdin), onSome: Effect.succeed }), { stream: inDir.stream, tunnel: inDir.tunnel }) })
  const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
  const scratch = path.join(dir, "scratch")
  yield* fs.makeDirectory(scratch)
  const bundle = yield* Effect.cached(buildBundle(run, scratch).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)))
  return { run, workspace, unit, fake, boxes, boxRoot, bundle, dir }
})
const world = worldWith(() => Option.none())

const externalsOf = (boxes: BoxesService, home: Run, bundle: Effect.Effect<WorkerBundle, BoxFailed>) => ({
  boxes,
  home,
  busy: Effect.succeed(false),
  patience: () => ({ tries: 3, pause: Effect.ignore(boxes.reconcile()) }),
  bundle,
})

/** The subagent tool as the host runs it: names the child in its progress, then answers that it runs. */
const subagentTool: Tool.Info["execute"] = (_input, context) =>
  Effect.gen(function* () {
    yield* context.progress({ sessionID: CHILD })
    return { output: { sessionID: CHILD, status: "running" }, content: "running" }
  })

/** One step of a cell program: its source (ending in a value), and what it must show where. */
type Step = "write" | "spawn" | "env" | "read" | "subagent"
const STEPS: ReadonlyArray<Step> = ["write", "spawn", "env", "read", "subagent"]
/** The step's source; `homeOnly` names a variable of the home's environment the box's has not. */
const sourceOf = (homeOnly: string): Readonly<Record<Step, string>> => ({
  write: '(writeFileSync("cell-wrote", "x"), writeFileSync("a.txt", "box side\\n"), "wrote")',
  spawn: 'Bun.spawnSync(["/bin/sh", "-c", "pwd > cell-spawned"]).exitCode',
  env: '[process.env.HOME, process.env.' + homeOnly + ' ?? "absent"].join("|")',
  read: '(await tools.read({ path: "a.txt" })).content',
  subagent: 'JSON.stringify(await tools.subagent({ agent: "worker", prompt: "hello" }))',
})

/**
 * A variable the home's environment has and a box's never does (it carries only HOME and PATH; bun itself gives any
 * process a NODE_ENV): read from `env` at home.
 */
const homeOnlyOf = (run: Run, cwd: string) =>
  Effect.map(ok(run, cwd, "/usr/bin/env"), (listed) => {
    const name = listed.split("\n").map((line) => line.slice(0, line.indexOf("="))).find((each) => /^[A-Z][A-Z0-9_]*$/.test(each) && !["HOME", "PATH", "PWD", "OLDPWD", "SHLVL", "_", "NODE_ENV"].includes(each))
    expect(name).toBeDefined()
    return Option.getOrElse(Option.fromUndefinedOr(name), () => "")
  })

/** Every order of the five steps, a sample of them: the identity, its reverse, and three seeded shuffles. */
const orders = (): ReadonlyArray<ReadonlyArray<Step>> => {
  let seed = 20261220
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31)
  const shuffled = () => {
    const all = [...STEPS]
    for (let at = all.length - 1; at > 0; at--) {
      const to = next() % (at + 1)
      const kept = all[at] ?? "write"
      all[at] = all[to] ?? "write"
      all[to] = kept
    }
    return all
  }
  return [STEPS, [...STEPS].reverse(), shuffled(), shuffled(), shuffled()]
}

describe("a boxed child's kernel", () => {
  it.live("runs its worker in its box: in any order, a cell's files, processes and environment are the box's, tools.read reads the box, tools.subagent reaches home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, boxes, fake, boxRoot, bundle } = yield* world
      const SOURCE = sourceOf(yield* homeOnlyOf(run, workspace))
      const memory = memorySessions()
      const wired = yield* wire(memory.sessions, externalsOf(boxes, run, bundle))
      yield* wired.start(subagentTool)({ agent: "worker", prompt: "go", box: { workspace, unit } }, contextOf(PARENT))
      // The kernel is no longer denied: a boxed child keeps it (the owner's ruling), and the guard lets it through.
      expect(BOX_RULES.map((rule) => rule.action)).not.toContain("kernel")
      yield* wired.guard({ tool: "kernel", sessionID: CHILD })
      const box = boxRoot + "/" + boxNameOf(CHILD)
      const boxWorkspace = box + "/workspace"
      // The kernel's placer over the plugin, as cmd/kernel asks it over the RPC.
      const place = placeOver({ ask: (session, program) => wired.place(session, program), marked: () => Effect.succeed(false) })
      const reachedHome: Array<string> = []
      const call: Cell["call"] = (name, input) =>
        Effect.gen(function* () {
          if (name === "read") {
            const answered = yield* wired.routed("read", () => Effect.sync(() => (reachedHome.push("read"), { output: "home", content: "home" })))(Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String }))(input), contextOf(CHILD))
            return { content: Option.getOrElse(Option.fromUndefinedOr(answered.content), () => "") }
          }
          if (name === "subagent") return yield* Effect.sync(() => (reachedHome.push("subagent"), { sessionID: "ses_home_child", description: "started at home", status: "running" }))
          return yield* Effect.fail(new CallFailed({ message: "no tool " + name }))
        }).pipe(Effect.mapError((error) => new CallFailed({ message: error.message })))
      const tools = [
        { id: "read", description: "read a file" },
        { id: "subagent", description: "start a subagent" },
      ]
      const session = KernelSessionId.make(CHILD)
      const workers = Context.get(yield* Layer.build(ProcessWorkers.layer({ timeoutMs: 30_000, place })), Workers)
      for (const order of orders()) {
        yield* workers.start(session, workspace)
        const source = ['import { writeFileSync } from "node:fs"', "const said = []", ...order.map((step) => "said.push('" + step + "' + '=' + String(await (async () => { return " + SOURCE[step] + " })()))"), 'said.join("\\n")'].join("\n")
        const ran = yield* workers.evaluate(session, { source, tools, call })
        expect([order.join(","), ran.ok]).toEqual([order.join(","), true])
        const lines = new Map(ran.display.trim().split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const))
        // The environment: the box's HOME, none of the home's variables.
        expect(lines.get("env")).toBe(box + "|absent")
        // tools.read reads the box: after the cell's own write it reads that, before it the box's clone of the branch.
        expect(lines.get("read")).toContain(Match.value(order.indexOf("write") < order.indexOf("read")).pipe(Match.when(true, () => "box side"), Match.orElse(() => "home side")))
        // The handle of the child the home server started.
        expect(lines.get("subagent")).toContain('"sessionID":"ses_home_child"')
        yield* workers.stop(session)
        // Reset the box's a.txt for the next order.
        yield* fs.writeFileString(boxWorkspace + "/a.txt", "home side\n")
      }
      // Files and processes: only in the box; the home workspace has none of them, its a.txt as it was.
      expect(yield* fs.exists(boxWorkspace + "/cell-wrote")).toBe(true)
      expect((yield* fs.readFileString(boxWorkspace + "/cell-spawned")).trim()).toBe(boxWorkspace)
      for (const made of ["cell-wrote", "cell-spawned"]) expect(yield* fs.exists(workspace + "/" + made)).toBe(false)
      expect(yield* fs.readFileString(workspace + "/a.txt")).toBe("home side\n")
      // Only the home-server tool reached home; the routed read never ran its home execute.
      expect(reachedHome).toEqual(orders().map(() => "subagent"))
      // The worker was carried in once, at its version; its bindings live in the box.
      expect(yield* fs.exists(box + "/.box/kernel/VERSION")).toBe(true)
      expect(yield* fs.exists(box + "/.box/kernel/kept")).toBe(true)
      expect(fake.calls.filter((each) => each.op === "exec" && (each.argv ?? []).includes("install")).length).toBe(1)
      // What the cell commits in its box and writes to its unit (by the box's own path) comes home at hand-back.
      yield* workers.start(session, workspace)
      const work = yield* workers.evaluate(session, {
        source: [
          'import { writeFileSync, mkdirSync } from "node:fs"',
          'writeFileSync("from-cell.txt", "made by the cell\\n")',
          'Bun.spawnSync(["/bin/sh", "-c", "git add from-cell.txt && git -c user.name=cell -c user.email=cell@example.invalid commit -q -m from-the-cell"]).exitCode',
          'mkdirSync(process.env.HOME + "/.box/unit", { recursive: true })',
          'writeFileSync(process.env.HOME + "/.box/unit/round-1-request.md", "ready from the box\\n")',
          '"done"',
        ].join("\n"),
        tools,
        call,
      })
      expect([work.ok, work.display]).toEqual([true, expect.stringContaining("done")])
      yield* workers.stop(session)
      yield* wired.event("session.step.ended", CHILD)
      yield* wired.idle(CHILD, 0)
      expect(fake.boxes.size).toBe(0)
      expect(yield* ok(run, workspace, "git", "log", "--format=%s", "-1")).toBe("from-the-cell")
      expect(yield* fs.readFileString(unit + "/round-1-request.md")).toBe("ready from the box\n")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  120_000)

  it.live("a box without bun fails the first cell by name; a session without box runs its worker here", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, boxes, boxRoot, bundle } = yield* world
      const memory = memorySessions()
      const wired = yield* wire(memory.sessions, externalsOf(boxes, run, bundle))
      expect(yield* wired.place(PARENT, "program")).toEqual({})
      expect(yield* wired.workspace(PARENT)).toEqual({})
      yield* wired.start(subagentTool)({ agent: "worker", prompt: "go", box: { workspace, unit } }, contextOf(PARENT))
      expect(yield* wired.workspace(CHILD)).toEqual({ workspace: boxRoot + "/" + boxNameOf(CHILD) + "/workspace" })
      expect((yield* wired.place(CHILD, "../../etc/passwd")).refused).toContain("no kernel worker program")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  60_000)

  it.live("a box without bun: the first cell fails by name and no worker starts", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, boxes, bundle, fake } = yield* worldWith((argv) => Option.liftPredicate({ exitCode: 0, stdout: "/box-home\n\n\n", stderr: "" }, () => argv.includes(PROBE)))
      const wired = yield* wire(memorySessions().sessions, externalsOf(boxes, run, bundle))
      yield* wired.start(subagentTool)({ agent: "worker", prompt: "go", box: { workspace, unit } }, contextOf(PARENT))
      expect(yield* wired.place(CHILD, "program")).toEqual({ refused: NO_BUN })
      const workers = Context.get(yield* Layer.build(ProcessWorkers.layer({ timeoutMs: 5_000, place: placeOver({ ask: (session, program) => wired.place(session, program), marked: () => Effect.succeed(false) }) })), Workers)
      expect((yield* Effect.flip(workers.start(KernelSessionId.make(CHILD), workspace))).message).toBe(NO_BUN)
      expect(fake.calls.some((each) => each.op === "exec" && (each.argv ?? []).includes("install"))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  60_000)

  it.live("the worker goes in after the carry and the setup (a setup may install bun); a failed setup reaches the first cell as the box's reason", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, boxes, bundle, fake } = yield* world
      const wired = yield* wire(memorySessions().sessions, externalsOf(boxes, run, bundle))
      yield* wired.start(subagentTool)({ agent: "worker", prompt: "go", box: { workspace, unit, setup: "echo set-up > setup-ran" } }, contextOf(PARENT))
      expect(Option.isSome(Option.fromUndefinedOr((yield* wired.place(CHILD, "program")).argv))).toBe(true)
      const execs = fake.calls.filter((each) => each.op === "exec").map((each) => (each.argv ?? []).join(" "))
      const setupAt = execs.findIndex((argv) => argv.includes("echo set-up > setup-ran"))
      const probeAt = execs.findIndex((argv) => argv.includes(PROBE))
      expect(setupAt).toBeGreaterThanOrEqual(0)
      expect(probeAt).toBeGreaterThan(setupAt)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  60_000)

  it.live("a failed setup: the first cell fails with the box's named reason, and no worker goes in", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, boxes, bundle, fake } = yield* world
      const wired = yield* wire(memorySessions().sessions, externalsOf(boxes, run, bundle))
      yield* wired.start(subagentTool)({ agent: "worker", prompt: "go", box: { workspace, unit, setup: "echo no-bun-here; exit 3" } }, contextOf(PARENT))
      const refused = (yield* wired.place(CHILD, "program")).refused ?? ""
      expect(refused).toContain("setup failed")
      expect(refused).toContain("no-bun-here")
      const workers = Context.get(yield* Layer.build(ProcessWorkers.layer({ timeoutMs: 5_000, place: placeOver({ ask: (session, program) => wired.place(session, program), marked: () => Effect.succeed(false) }) })), Workers)
      expect((yield* Effect.flip(workers.start(KernelSessionId.make(CHILD), workspace))).message).toContain("setup failed")
      expect(fake.calls.some((each) => each.op === "exec" && (each.argv ?? []).includes(PROBE))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  60_000)
})
