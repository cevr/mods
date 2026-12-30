// The plugin's handlers (wire) over sessions kept in memory, the supervisor over scratch boxes that run every exec for
// real (mods/box/dir.fixture.ts), the carry, and git at home in a scratch repository. Without "box" nothing changes; a
// boxed child's tools run in its box and nowhere else; a held start gets no box; a home fallback turns a test red.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Tool } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Schema } from "effect"
import { carry } from "@dotfiles/opencode-box/carry"
import { dirRunner } from "@dotfiles/opencode-box/dir.fixture"
import { fakeInstabox } from "@dotfiles/opencode-box/fake"
import { boxNameOf } from "@dotfiles/opencode-box/instabox"
import type { Place } from "@dotfiles/opencode-box/place"
import { runner, type Run } from "@dotfiles/opencode-box/process/run"
import { ROUTED, type RoutedTool } from "@dotfiles/opencode-box/route"
import { Boxes, type BoxesService } from "@dotfiles/opencode-box/service"
import { layer } from "@dotfiles/opencode-box/supervisor"
import { PERMISSIONS } from "../../scripts/agents.ts"
import { gitInit } from "../../tests/git-repo.ts"
import { BOX_RULES, onePerRecord, type Sessions, wire, routeIn, type ToolEditor } from "./server.ts"

const PARENT = "ses_parent"
const CHILD = "ses_child"

const contextOf = (session: string, progress: Tool.Context["progress"] = () => Effect.void): Tool.Context => ({
  sessionID: Schema.decodeUnknownSync(Session.ID)(session),
  agent: Schema.decodeUnknownSync(Agent.ID)("worker"),
  messageID: Schema.decodeUnknownSync(SessionMessage.ID)("msg_1"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_1"),
  progress,
  tool: { call: (name) => Effect.fail(new Tool.Error({ message: "no nested call: " + name })) },
})

const ok = (run: Run, cwd: string, ...argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* run(cwd, argv)
    if (ran.exitCode !== 0) return yield* Effect.die(argv.join(" ") + ": " + ran.stderr)
    return new TextDecoder().decode(ran.stdout).trim()
  })

/** Sessions in memory: each boxed child's place, its added permission rules, and what it was told. */
const memorySessions = () => {
  const places = new Map<string, Place>()
  const rules = new Map<string, ReadonlyArray<{ readonly action: string }>>()
  const told: Array<string> = []
  /** The host's registry: each tool's execute as the host runs it, read by name (not from the call's optional info). */
  const registry = new Map<string, Tool.Info["execute"]>()
  const sessions: Sessions = {
    registered: (tool) => Effect.succeed(Option.map(Option.fromUndefinedOr(registry.get(tool)), (execute) => ({ execute }))),
    placeOf: (session) => Effect.succeed(Option.fromUndefinedOr(places.get(session))),
    box: (session, place) =>
      Effect.sync(() => {
        places.set(session, place)
        rules.set(session, BOX_RULES)
      }),
    notify: (_session, text) => Effect.sync(() => void told.push(text)),
    gone: () => Effect.succeed(false),
  }
  return { sessions, places, rules, told, registry }
}

/** A scratch home repository on branch "unit", a unit directory, a scratch box root, and the supervisor over them. */
const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-plugin-" }))
  const workspace = path.join(dir, "home", "workspace")
  const unit = path.join(dir, "home", "unit")
  yield* fs.makeDirectory(workspace, { recursive: true })
  yield* fs.makeDirectory(unit, { recursive: true })
  yield* Effect.sync(() => gitInit(workspace, ["-q", "-b", "unit"]))
  yield* ok(run, workspace, "git", "config", "user.name", "Home")
  yield* ok(run, workspace, "git", "config", "user.email", "home@example.invalid")
  yield* fs.writeFileString(path.join(workspace, "a.txt"), "one\n")
  yield* ok(run, workspace, "git", "add", "a.txt")
  yield* ok(run, workspace, "git", "commit", "-q", "-m", "first")
  const fake = fakeInstabox({ run: yield* dirRunner(path.join(dir, "boxes")) })
  const services = yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) }))
  const boxes = Context.get(services, Boxes)
  return { run, workspace, unit, fake, boxes, boxRoot: path.join(dir, "boxes") }
})

const externalsOf = (boxes: BoxesService, home: Run) => ({ boxes, home, busy: Effect.succeed(false), patience: () => ({ tries: 2, pause: Effect.ignore(boxes.reconcile()) }) })

/** A home tool that records every call it gets: none may come from a boxed session. */
const homeTool = (calls: Array<string>, tool: string): Tool.Info["execute"] => (_input, context) =>
  Effect.sync(() => {
    calls.push(tool + " " + context.sessionID)
    return { output: "ran at home", content: "ran at home" }
  })

/** The host's registry while it is edited: it keeps its own wrapper of each execute, as the host's commit does. */
const wrappingEditor = (registry: Map<string, Tool.Info["execute"]>): ToolEditor => ({
  get: (tool) => Option.map(Option.fromUndefinedOr(registry.get(tool)), (execute) => ({ execute })),
  update: (tool, change) =>
    void Option.map(Option.fromUndefinedOr(registry.get(tool)), (execute) => {
      const info = { execute }
      change(info)
      registry.set(tool, (input, context) => info.execute(input, context))
    }),
})

/** The subagent tool as the host runs it: names the child in its progress, then answers with its status. */
const subagentTool = (status: "running" | "held", seen: Array<unknown>): Tool.Info["execute"] => (input, context) =>
  Effect.gen(function* () {
    seen.push(input)
    yield* context.progress({ sessionID: CHILD })
    return { output: { sessionID: CHILD, status }, content: status }
  })

const INPUTS: Readonly<Record<RoutedTool, Readonly<Record<string, string | boolean | number>>>> = {
  shell: { command: "touch made-here" },
  read: { path: "a.txt" },
  write: { path: "made-here", content: "x" },
  edit: { path: "a.txt", oldString: "one", newString: "uno" },
  glob: { pattern: "*" },
  grep: { pattern: "one" },
  job: { command: "touch made-here" },
}

/** The host's permission rule match (packages/core permission/policy.ts): the LAST rule matching the action wins. */
const allowed = (rules: ReadonlyArray<{ readonly action: string; readonly effect: string }>, action: string) =>
  Option.exists(Option.fromUndefinedOr(rules.findLast((rule) => rule.action === "*" || rule.action === action || (rule.action.endsWith("*") && action.startsWith(rule.action.slice(0, -1))))), (rule) => rule.effect === "allow")

describe("the box plugin", () => {
  // The owner's ruling (Dec 20): a boxed child keeps the kernel, its worker in its box (kernel.test.ts holds that law),
  // so the law that denied it is replaced, not weakened; Code Mode's execute, which runs at home, stays denied.
  it.live("a boxed role is offered its routed tools, glob and grep with them, and the kernel, and never Code Mode", () =>
    Effect.sync(() => {
      const rules = [...PERMISSIONS, ...BOX_RULES]
      for (const tool of ["shell", "read", "edit", "glob", "grep", "skill", "kernel"]) expect([tool, allowed(rules, tool)]).toEqual([tool, true])
      for (const tool of ["execute", "webfetch", "patch", "machine_list", "work"]) expect([tool, allowed(rules, tool)]).toEqual([tool, false])
      // Without a box the role's own rules stand: no glob or grep (search goes through its shell there).
      expect([allowed(PERMISSIONS, "glob"), allowed(PERMISSIONS, "grep"), allowed(PERMISSIONS, "kernel")]).toEqual([false, false, true])
    }),
  )

  it.live("without box nothing changes: the subagent, every routed tool and the guard act as the host's own", () =>
    Effect.gen(function* () {
      const { run, boxes, fake } = yield* world
      const wired = yield* wire(memorySessions().sessions, externalsOf(boxes, run))
      const seen: Array<unknown> = []
      const input = { agent: "worker", prompt: "go" }
      const context = contextOf(PARENT)
      const plain = (yield* wired.start(subagentTool("running", seen))(input, context))
      expect(seen).toEqual([input])
      expect(plain.output).toEqual({ sessionID: CHILD, status: "running" })
      const calls: Array<string> = []
      for (const tool of ROUTED) {
        const result = yield* wired.routed(tool, homeTool(calls, tool))(INPUTS[tool], contextOf(PARENT))
        expect(result.content).toBe("ran at home")
      }
      expect(calls.length).toBe(ROUTED.length)
      for (const tool of ["kernel", "webfetch", "shell"]) yield* wired.guard({ tool, sessionID: PARENT })
      expect(fake.calls).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a boxed child: kernel kept, its box admitted once it runs, its tools in the box, its work home at hand-back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, boxes, fake, boxRoot } = yield* world
      const memory = memorySessions()
      const wired = yield* wire(memory.sessions, externalsOf(boxes, run))
      const seen: Array<unknown> = []
      yield* wired.start(subagentTool("running", seen))({ agent: "worker", prompt: "go", box: { workspace, unit } }, contextOf(PARENT))
      expect(memory.places.get(CHILD)).toEqual({ directory: workspace, unit })
      expect(Option.getOrElse(Option.fromUndefinedOr(memory.rules.get(CHILD)), () => []).map((rule) => rule.action)).not.toContain("kernel")
      // The start answered before its box was made (in the background, by the pass the loop runs).
      expect(["queued", "creating", "running"]).toContain((yield* boxes.state(CHILD)).status)
      yield* boxes.reconcile()
      expect((yield* boxes.state(CHILD)).status).toBe("running")
      const calls: Array<string> = []
      const routed = (tool: RoutedTool, input: Readonly<Record<string, string | boolean | number>>) => wired.routed(tool, homeTool(calls, tool))(input, contextOf(CHILD))
      yield* routed("write", { path: workspace + "/b.txt", content: "two\n" })
      const shell = yield* routed("shell", { command: "git add b.txt && git commit -q -m second && hostname >/dev/null && pwd" })
      expect(Schema.decodeUnknownSync(Schema.Struct({ output: Schema.String }))(shell.output).output).toBe(boxRoot + "/" + boxNameOf(CHILD) + "/workspace\n")
      yield* routed("write", { path: unit + "/r1-ready.md", content: "ready\n" })
      expect(calls).toEqual([])
      expect(yield* fs.exists(workspace + "/b.txt")).toBe(false)
      for (const tool of ["execute", "webfetch", "patch", "some_mcp_tool"]) expect((yield* Effect.flip(wired.guard({ tool, sessionID: CHILD }))).message).toContain("runs on the home host")
      yield* wired.guard({ tool: "subagent", sessionID: CHILD })
      yield* wired.guard({ tool: "kernel", sessionID: CHILD })
      // The host gives execute.before a tool's info only for a tool the request offers directly; a call it reaches
      // otherwise (a kernel-runtime agent's direct call, a renamed one) comes with none. The guard reads the registry.
      for (const tool of ROUTED) memory.registry.set(tool, homeTool(calls, tool))
      expect((yield* Effect.flip(wired.guard({ tool: "shell", sessionID: CHILD }))).message).toContain("not routed into the box")
      routeIn(wrappingEditor(memory.registry), wired.routed)
      for (const tool of ROUTED) yield* wired.guard({ tool, sessionID: CHILD })
      // Its turn ends before it worked: no hand-back. After a step, an idle turn hands back.
      yield* wired.idle(CHILD, 0)
      expect(fake.boxes.size).toBe(1)
      yield* wired.event("session.step.ended", CHILD)
      yield* wired.idle(CHILD, 1)
      expect(fake.boxes.size).toBe(1)
      yield* wired.idle(CHILD, 0)
      expect(fake.boxes.size).toBe(0)
      expect(yield* ok(run, workspace, "git", "log", "--format=%s", "-1")).toBe("second")
      expect(yield* fs.readFileString(unit + "/r1-ready.md")).toBe("ready\n")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a child that calls before its start is admitted waits, gets its box and runs in it", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, boxes, fake, boxRoot } = yield* world
      const memory = memorySessions()
      // The call's first answer is "wait": the start answers only once the call has waited for its box.
      const waited = yield* Deferred.make<void>()
      const wired = yield* wire(memory.sessions, { ...externalsOf(boxes, run), patience: () => ({ tries: 50, pause: Effect.andThen(Deferred.done(waited, Exit.void), Effect.ignore(boxes.reconcile())) }) })
      const calls: Array<string> = []
      // The host runs the child as soon as it starts it: its first call comes before the subagent tool answers.
      const early: Array<Fiber.Fiber<Tool.Result, Tool.Error>> = []
      const starting: Tool.Info["execute"] = (_input, context) =>
        Effect.gen(function* () {
          yield* context.progress({ sessionID: CHILD })
          early.push(yield* Effect.forkDetach(wired.routed("shell", homeTool(calls, "shell"))({ command: "pwd" }, contextOf(CHILD))))
          yield* Deferred.await(waited)
          return { output: { sessionID: CHILD, status: "running" }, content: "running" }
        })
      yield* wired.start(starting)({ prompt: "go", box: { workspace, unit } }, contextOf(PARENT))
      const first = yield* Effect.forEach(early, Fiber.join)
      expect(Schema.decodeUnknownSync(Schema.Struct({ output: Schema.String }))(first[0]?.output).output).toBe(boxRoot + "/" + boxNameOf(CHILD) + "/workspace\n")
      expect([calls, fake.boxes.size]).toEqual([[], 1])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a child's session deleted after a home restart removes its box: the event reaches the supervisor though no memory places it", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, boxes, fake } = yield* world
      const before = yield* wire(memorySessions().sessions, externalsOf(boxes, run))
      const starting: Tool.Info["execute"] = (_input, context) =>
        Effect.as(context.progress({ sessionID: CHILD }), { output: { sessionID: CHILD, status: "running" }, content: "running" })
      yield* before.start(starting)({ prompt: "go", box: { workspace, unit } }, contextOf(PARENT))
      yield* boxes.reconcile()
      expect(fake.boxes.size).toBe(1)
      // The home restarts: a new plugin, a session store that no longer has the deleted child.
      const after = yield* wire(memorySessions().sessions, externalsOf(boxes, run))
      yield* after.event("session.deleted", CHILD)
      yield* boxes.reconcile()
      expect(fake.boxes.size).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("every location's plugin in one process shares one supervisor per record file", () =>
    Effect.gen(function* () {
      const { boxes } = yield* world
      let made = 0
      const make = Effect.sync(() => { made += 1; return boxes })
      const file = "/nonexistent/loop-probe-x/record-shared.json"
      const first = yield* onePerRecord(file, make)
      const second = yield* onePerRecord(file, make)
      expect([first === second, made]).toEqual([true, 1])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a start the host holds gets no box; a Secret value is refused", () =>
    Effect.gen(function* () {
      const { run, workspace, boxes, fake } = yield* world
      const wired = yield* wire(memorySessions().sessions, externalsOf(boxes, run))
      yield* wired.start(subagentTool("held", []))({ agent: "worker", prompt: "go", box: { workspace } }, contextOf(PARENT))
      yield* boxes.reconcile()
      expect((yield* boxes.state(CHILD)).status).toBe("held")
      expect(fake.created).toEqual([])
      const refused = yield* Effect.flip(wired.start(subagentTool("running", []))({ prompt: "go", box: { workspace, secrets: ["ghp_value"] } }, contextOf(PARENT)))
      expect(refused.message).toContain("NAMES")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a start the host held gets its box once its child runs: its first call admits it, and the call runs in the box", () =>
    Effect.gen(function* () {
      const { run, workspace, boxes, fake } = yield* world
      const memory = memorySessions()
      const wired = yield* wire(memory.sessions, externalsOf(boxes, run))
      // The pool held the start (an agy start waits for its quota); the child runs later, once the pool admits it.
      yield* wired.start(subagentTool("held", []))({ agent: "worker", prompt: "go", box: { workspace } }, contextOf(PARENT))
      yield* boxes.reconcile()
      expect(fake.created).toEqual([])
      // The child's first call is the proof it runs: its box is admitted, the loop's pass makes it, the call runs there.
      const calls: Array<string> = []
      const said = yield* wired.routed("shell", homeTool(calls, "shell"))(INPUTS.shell, contextOf(CHILD))
      expect({ created: fake.created.length, home: calls, refused: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(said.content).includes("box:") }).toEqual({ created: 1, home: [], refused: false })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("NoBoxlessRun mutant: a home fallback anywhere is caught", () =>
    Effect.gen(function* () {
      const { run, workspace, boxes } = yield* world
      const memory = memorySessions()
      const wired = yield* wire(memory.sessions, externalsOf(boxes, run))
      // A boxed child whose box was never asked for (its place kept, no start recorded): every routed call fails with a
      // named reason, and nothing makes it a box.
      memory.places.set(CHILD, { directory: workspace })
      /** The home calls a boxed child's routed tools make, under the routing given. */
      const homeCalls = (route: (tool: RoutedTool, home: Tool.Info["execute"]) => Tool.Info["execute"]) =>
        Effect.gen(function* () {
          const calls: Array<string> = []
          for (const tool of ROUTED) yield* Effect.ignore(route(tool, homeTool(calls, tool))(INPUTS[tool], contextOf(CHILD)))
          return calls
        })
      expect(yield* homeCalls(wired.routed)).toEqual([])
      // The mutant: the same routing, falling back home when the box cannot run the call. Its home calls turn the law red.
      const fallback = (tool: RoutedTool, home: Tool.Info["execute"]): Tool.Info["execute"] => (input, context) =>
        wired.routed(tool, home)(input, context).pipe(Effect.catch(() => home(input, context)))
      expect((yield* homeCalls(fallback)).length).toBe(ROUTED.length)
      // A routed tool whose execute is a home one (a plugin that replaced it after this one) is refused at the registry.
      for (const tool of ROUTED) memory.registry.set(tool, homeTool([], tool))
      for (const tool of ROUTED) expect((yield* Effect.flip(wired.guard({ tool, sessionID: CHILD }))).message).toContain("not routed")
      // A routed tool the registry does not hold at all is refused by name too: nothing of cmd/box's would run it.
      memory.registry.clear()
      for (const tool of ROUTED) expect((yield* Effect.flip(wired.guard({ tool, sessionID: CHILD }))).message).toContain("not routed")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})