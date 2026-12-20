/**
 * The real proof of a boxed agy worker (bun cmd/box/prove-agy.ts [--template T]): ONE real box, made by the box plugin's
 * own start (held, admitted, recorded before create), with the FAKE agy (scenarios/fake-agy.ts: no Antigravity request,
 * no sign-in) as the worker, whose loop runs here. Its conversation is opened on the box workspace; its client file
 * system and terminal requests are refused by name; its cell is the kernel, whose worker runs IN the box over the box's
 * channel (the bundle carried in first): the cell prints the box's hostname, writes a file, runs a 20 s background job
 * through tools.job and reads its end, commits, and calls one home-server-only tool (todowrite, recorded here). At
 * hand-back the commit comes home and the box is removed; whatever box of this run is still listed at the end is removed.
 * Size: 2 vCPUs, 4 GiB.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { argv } from "bun"
import { Tool } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Clock, Console, Context, Data, Effect, Exit, FileSystem, Layer, Match, Option, Path, Ref, Schema } from "effect"
import { carry } from "@dotfiles/opencode-box/carry"
import { cliInstabox } from "@dotfiles/opencode-box/cli/instabox"
import { lineageOf } from "@dotfiles/opencode-box/instabox"
import type { Place } from "@dotfiles/opencode-box/place"
import { runner, type Run } from "@dotfiles/opencode-box/process/run"
import { isRouted } from "@dotfiles/opencode-box/route"
import { Boxes } from "@dotfiles/opencode-box/service"
import { layer as supervisor } from "@dotfiles/opencode-box/supervisor"
import { buildBundle } from "@dotfiles/opencode-box/worker"
import { place as placeOver } from "../../mods/kernel/opencode/place.ts"
import { type Cell, Workers } from "../../mods/kernel/service.ts"
import { KernelSessionId } from "../../mods/kernel/session.ts"
import { CallFailed } from "../../mods/kernel/tools.ts"
import * as ProcessWorkers from "../../mods/kernel/worker/workers.ts"
import { writeHome } from "../../mods/acp-agent/filesystem/home.ts"
import * as FilesystemLogins from "../../mods/acp-agent/filesystem/logins.ts"
import { around, makeSeen } from "../../mods/acp-agent/memory/doubles.ts"
import * as Model from "../../mods/acp-agent/model.ts"
import { textOf } from "../../mods/acp-agent/opencode/cells.ts"
import { Cells, SessionFailed, Sessions, Spool } from "../../mods/acp-agent/service.ts"
import * as ProcessAgents from "../../mods/acp-agent/process/agents.ts"
import * as ProcessSpool from "../../mods/acp-agent/process/spool.ts"
import { type Sessions as BoxSessions, wire } from "./server.ts"

class ProofFailed extends Data.TaggedError("ProofFailed")<{ readonly message: string }> {}

const SIZE = { vcpus: 2, memMib: 4096 }
const SESSION = "ses_proveagy" 

const contextOf = (session: string): Tool.Context => ({
  sessionID: Schema.decodeUnknownSync(Session.ID)(session),
  agent: Schema.decodeUnknownSync(Agent.ID)("worker"),
  messageID: Schema.decodeUnknownSync(SessionMessage.ID)("msg_prove"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_prove"),
  progress: () => Effect.void,
  tool: { call: (name) => Effect.fail(new Tool.Error({ message: "no nested call: " + name })) },
})

const ok = (run: Run, cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* run(cwd, args)
    if (ran.exitCode !== 0) return yield* new ProofFailed({ message: args.join(" ") + ": " + ran.stderr })
    return new TextDecoder().decode(ran.stdout).trim()
  })

const check = (what: string, holds: boolean) =>
  Match.value(holds).pipe(
    Match.when(true, () => Console.log("PASS " + what)),
    Match.orElse(() => Effect.andThen(Console.log("FAIL " + what), Effect.fail(new ProofFailed({ message: what })))),
  )

/** The cell the fake agy runs (its prompt is its code). */
const CELL = [
  'import { readFileSync, writeFileSync } from "node:fs"',
  'const host = Bun.spawnSync(["hostname"]).stdout.toString().trim()',
  'writeFileSync("proof-from-cell.txt", "written by the boxed cell on " + host + "\\n")',
  'const started = String(await tools.job({ command: "sleep 20; echo job-done-on-$(hostname)", note: "proof job" }))',
  'const id = /job (job_\\S+) runs/.exec(started)?.[1] ?? "none"',
  'const ended = String(await tools.job({ action: "wait", id, ms: 60000 }))',
  'const todo = String(await tools.todowrite({ todos: [] }))',
  'const committed = Bun.spawnSync(["/bin/sh", "-c", "git add proof-from-cell.txt && git -c user.name=cell -c user.email=cell@example.invalid commit -q -m proof-from-the-cell"]).exitCode',
  '["host=" + host, "cwd=" + process.cwd(), "file=" + readFileSync("proof-from-cell.txt", "utf8").trim(), "job-started=" + started.split("\\n")[0], "job-ended=" + ended.split("\\n").join(" | "), "home-tool=" + todo, "committed=" + committed].join("\\n")',
].join(";\n")

const prove = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* runner
  const instabox = yield* cliInstabox
  const template = Option.flatMap(Option.liftPredicate(argv.indexOf("--template"), (at) => at >= 0), (at) => Option.fromUndefinedOr(argv[at + 1]))
  const root = "proveagy" + String(yield* Clock.currentTimeMillis)
  const mine = Effect.map(instabox.list(), (boxes) => boxes.filter((box) => Option.exists(lineageOf(box), (lineage) => lineage.root === root)))
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const left = yield* mine
      for (const box of left) yield* Effect.ignore(instabox.remove(box.name))
      yield* Console.log("left of this run at the end: " + String(left.length) + ", removed")
    }).pipe(Effect.ignore),
  )
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-prove-agy-" }))
  const workspace = dir + "/workspace"
  const unit = dir + "/unit"
  yield* fs.makeDirectory(workspace)
  yield* fs.makeDirectory(unit)
  yield* ok(home, workspace, "git", "init", "-q", "-b", "proof")
  yield* fs.writeFileString(workspace + "/README.txt", "scratch workspace\n")
  yield* ok(home, workspace, "git", "add", "-A")
  yield* ok(home, workspace, "git", "-c", "user.name=proof", "-c", "user.email=proof@example.invalid", "commit", "-q", "-m", "base")
  const homeHost = yield* ok(home, workspace, "hostname")

  // The box plugin's wire over sessions in memory and the real supervisor (cap 1, this run's root).
  const boxes = Context.get(yield* Layer.build(supervisor(instabox, { cap: 1, root, carry: carry(instabox, home) })), Boxes)
  const places = new Map<string, Place>()
  const notices: Array<string> = []
  const boxSessions: BoxSessions = {
    placeOf: (session) => Effect.succeed(Option.fromUndefinedOr(places.get(session))),
    box: (session, place) => Effect.sync(() => void places.set(session, place)),
    notify: (_session, text) => Effect.sync(() => void notices.push(text)),
  }
  const scratch = dir + "/scratch"
  yield* fs.makeDirectory(scratch)
  const bundle = yield* Effect.cached(buildBundle(home, scratch).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)))
  const wired = yield* wire(boxSessions, {
    boxes,
    home,
    busy: Effect.succeed(true),
    patience: (supervised) => ({ tries: 200, pause: Effect.andThen(Effect.ignore(supervised.reconcile()), Effect.sleep("3 seconds")) }),
    bundle,
  })
  const t0 = yield* Clock.currentTimeMillis
  // The start as the host's subagent tool runs it, agent agy with box: the child is named, then answered running.
  const subagent: Tool.Info["execute"] = (_input, context) =>
    Effect.andThen(context.progress({ sessionID: SESSION }), Effect.succeed({ output: { sessionID: SESSION, status: "running" }, content: "running" }))
  const box = { workspace, unit, ...SIZE, ...Option.match(template, { onNone: () => ({}), onSome: (named) => ({ template: named }) }) }
  yield* wired.start(subagent)({ agent: "agy", prompt: "prove", box }, contextOf("ses_proveparent"))
  const state = yield* boxes.state(SESSION)
  yield* Console.log("box " + Option.getOrElse(state.box, () => "<none>") + ": " + state.status + " after " + String(((yield* Clock.currentTimeMillis) - t0) / 1000) + " s (recorded before create: " + String(state.recorded) + ")")
  yield* check("the agy start made one box for the child", state.status === "running" && (yield* mine).length === 1)

  // The kernel's workers, placed by the plugin; the agy worker's cell is that kernel, its tools the routed ones.
  const workers = Context.get(yield* Layer.build(ProcessWorkers.layer({ timeoutMs: 60_000, waitMs: 180_000, place: placeOver({ ask: (session, program) => wired.place(session, program), marked: () => Effect.succeed(false) }) })), Workers)
  const homeTools: Array<string> = []
  const call =
    (session: string): Cell["call"] =>
    (name, input) =>
    Effect.gen(function* () {
      if (isRouted(name)) {
        const answered = yield* wired.routed(name, () => Effect.sync(() => (homeTools.push(name + " AT HOME"), { output: "home", content: "home" })))(input, contextOf(session))
        return textOf(answered)
      }
      if (name === "todowrite") return yield* Effect.sync(() => (homeTools.push("todowrite"), "todo list kept by the home server on " + homeHost))
      return yield* Effect.fail(new Tool.Error({ message: "no tool " + name }))
    }).pipe(Effect.mapError((error) => new CallFailed({ message: error.message })))
  const LISTING = ["job", "read", "write", "shell", "todowrite"].map((id) => ({ id, description: id }))
  const cells = Cells.of({
    run: (sessionID, code) =>
      Effect.gen(function* () {
        const session = KernelSessionId.make(sessionID)
        if (!(yield* workers.alive(session))) yield* workers.start(session, workspace)
        const ran = yield* workers.evaluate(session, { source: code, tools: LISTING, call: call(sessionID) })
        return { ok: ran.ok, text: ran.display }
      }).pipe(Effect.catch((lost) => Effect.succeed({ ok: false, text: lost.message }))),
  })

  // The acp-agent workers over the FAKE agy; its sessions' placer is the box plugin's workspace answer.
  const fake = yield* path.fromFileUrl(new URL("../../scenarios/fake-agy.ts", import.meta.url))
  const bridge = yield* path.fromFileUrl(new URL("../acp-agent/bridge.ts", import.meta.url))
  const paths = { spool: dir + "/spool", bridge, logins: dir + "/logins", usage: dir + "/usage" }
  yield* fs.makeDirectory(paths.logins + "/main/.gemini/antigravity-cli", { recursive: true })
  yield* fs.writeFileString(paths.logins + "/main/.gemini/antigravity-cli/fake-agy-signed-in", "")
  const seen = yield* makeSeen
  yield* Ref.set(seen.lane, workspace)
  const doubles = around(seen)
  const base = Context.get(yield* Layer.build(doubles), Sessions)
  const placed = (sessionID: string) =>
    wired.workspace(sessionID).pipe(
      Effect.flatMap((answer) => {
        return Option.match(Option.fromUndefinedOr(answer.refused), {
          onSome: (refused) => Effect.fail(new SessionFailed({ message: refused })),
          onNone: () => Effect.succeed(Option.fromUndefinedOr(answer.workspace)),
        })
      }),
    )
  const agents = ProcessAgents.layer({ argv: ["bun", fake], prepare: (geminiDir) => Effect.orDie(writeHome(paths, geminiDir, "bun", "You are a proof worker.")), env: {} })
  const around2 = Layer.mergeAll(doubles, Layer.succeed(Sessions, Sessions.of({ ...base, placed })), Layer.succeed(Cells, cells))
  const services = yield* Layer.build(Layer.provideMerge(Model.layer(), Layer.merge(Layer.mergeAll(agents, ProcessSpool.layer(paths.spool)).pipe(Layer.provideMerge(around2)), FilesystemLogins.layer(paths.logins))))
  const agy = Context.get(services, Model.Workers)
  yield* Context.get(services, Spool).serve(agy.owns, agy.answer)
  const turn = (prompt: string) =>
    Effect.gen(function* () {
      const written = yield* Ref.make("")
      const exit = yield* Effect.exit(agy.turn({ model: Option.none(), sessionID: SESSION, prompt, text: (delta) => Ref.update(written, (all) => all + delta), hold: () => Effect.void }))
      return { exit, text: yield* Ref.get(written) }
    })

  const first = yield* turn("SAY-CWD ASK-CLIENT-HANDS")
  yield* Console.log("agy turn 1 (its folder and its client asks):\n" + first.text)
  const boxWorkspace = Option.getOrElse(Option.fromUndefinedOr((yield* wired.workspace(SESSION)).workspace), () => "")
  yield* check("agy's conversation is on the box workspace (" + boxWorkspace + "), not a home folder", Exit.isSuccess(first.exit) && first.text.includes("cwd=" + boxWorkspace) && !first.text.includes("cwd=" + workspace))
  yield* check("agy's fs and terminal requests are refused by name", ["fs/read_text_file", "fs/write_text_file", "terminal/create"].every((method) => first.text.includes(method + "=" + ProcessAgents.boxedHandsRefusal(method))))

  const t1 = yield* Clock.currentTimeMillis
  const second = yield* turn(CELL)
  yield* Console.log("agy turn 2 (its cell, in " + String(((yield* Clock.currentTimeMillis) - t1) / 1000) + " s):\n" + second.text)
  const said = new Map(second.text.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")).replace(/^cell said: /, ""), line.slice(line.indexOf("=") + 1)] as const))
  yield* check("the cell ran in the box: its hostname is not this host's", Exit.isSuccess(second.exit) && (said.get("host") ?? homeHost) !== homeHost)
  yield* check("the cell's cwd is the box workspace", said.get("cwd") === boxWorkspace)
  yield* check("the 20 s job ran in the box through tools.job and its end was read", (said.get("job-ended") ?? "").includes("job-done-on-" + said.get("host")) && (said.get("job-ended") ?? "").includes("exited 0"))
  yield* check("the home-server-only tool reached home, and no routed tool ran at home", (said.get("home-tool") ?? "").includes(homeHost) && homeTools.join(",") === "todowrite")
  yield* check("nothing of the cell's work is home before hand-back", !(yield* fs.exists(workspace + "/proof-from-cell.txt")))
  yield* workers.stop(KernelSessionId.make(SESSION))
  yield* agy.release(SESSION)
  yield* wired.event("session.step.ended", SESSION)
  yield* wired.idle(SESSION, 0)
  yield* check("the cell's commit came home at hand-back", (yield* ok(home, workspace, "git", "log", "--format=%s", "-1", "proof")) === "proof-from-the-cell")
  yield* check("the box is removed after its work came home", (yield* mine).length === 0)
})

BunRuntime.runMain(prove.pipe(Effect.scoped, Effect.provide(BunServices.layer)))