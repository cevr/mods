/**
 * The real proof (bun cmd/box/prove.ts [main|cancel|fail]): the supervisor, the carry and the routed tools over the real
 * instabox CLI, with the plugin's own create arguments (createArgs: the box name, the lineage metadata, the size).
 *
 * - main: a box is CREATED for a session with a scratch home workspace (a git repository on a branch) and unit; a
 *   shell, a write, a read, an edit, a glob, a grep and a background shell run in it; it commits, writes the request
 *   file, and hands back: the commit and the file are home before the box is removed.
 * - cancel: a box is created and cancelled: it is removed.
 * - fail: a create instabox refuses (a snapshot that does not exist) fails the session's call with instabox's words.
 *
 * Each run's root is fresh, so its boxes are only its own; whatever box of that root is still listed at the end is
 * removed. It makes no model request. Use the smallest size: 2 vCPUs, 4 GiB.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { argv } from "bun"
import { Clock, Console, Context, Data, Effect, FileSystem, Layer, Option, Queue, Schema } from "effect"
import { carry } from "@dotfiles/opencode-box/carry"
import { cliInstabox, createArgs } from "@dotfiles/opencode-box/cli/instabox"
import * as Files from "@dotfiles/opencode-box/files"
import { lineageOf, ROOT_HOST } from "@dotfiles/opencode-box/instabox"
import type { Place } from "@dotfiles/opencode-box/place"
import { runner, type Run } from "@dotfiles/opencode-box/process/run"
import { inBox } from "@dotfiles/opencode-box/route"
import { makeRuns } from "@dotfiles/opencode-box/runs"
import { type BoxConfig, Boxes } from "@dotfiles/opencode-box/service"
import { layer } from "@dotfiles/opencode-box/supervisor"

class ProofFailed extends Data.TaggedError("ProofFailed")<{ readonly message: string }> {}
const shown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const Handle = Schema.Struct({ id: Schema.String, state: Schema.String, exitCode: Schema.optionalKey(Schema.Number), output: Schema.String })
const SIZE = { vcpus: 2, memMib: 4096 }

const ok = (run: Run, cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* run(cwd, args)
    if (ran.exitCode !== 0) return yield* new ProofFailed({ message: args.join(" ") + ": " + ran.stderr })
    return new TextDecoder().decode(ran.stdout).trim()
  })

const check = (what: string, holds: boolean) =>
  Option.match(Option.liftPredicate(holds, Boolean), {
    onNone: () => Effect.andThen(Console.log("FAIL " + what), Effect.fail(new ProofFailed({ message: what }))),
    onSome: () => Console.log("PASS " + what),
  })

const prove = Effect.gen(function* () {
  const mode = Option.getOrElse(Option.fromUndefinedOr(argv[2]), () => "main")
  const fs = yield* FileSystem.FileSystem
  const home = yield* runner
  const instabox = yield* cliInstabox
  const root = "prove" + String(yield* Clock.currentTimeMillis)
  const session = "ses_prove" + mode
  const mine = Effect.map(instabox.list(), (boxes) => boxes.filter((box) => Option.exists(lineageOf(box), (lineage) => lineage.root === root)))
  // Whatever box of this run is still listed when it ends is removed, whatever happened.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const left = yield* mine
      for (const box of left) yield* Effect.ignore(instabox.remove(box.name))
      yield* Console.log("left of this run at the end: " + String(left.length) + ", removed")
    }).pipe(Effect.ignore),
  )
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-prove-" }))
  const workspace = dir + "/workspace"
  const unit = dir + "/unit"
  yield* fs.makeDirectory(workspace)
  yield* fs.makeDirectory(unit)
  yield* ok(home, workspace, "git", "init", "-q", "-b", "proof")
  yield* fs.writeFileString(workspace + "/README.txt", "scratch workspace\nneedle-home-line\n")
  yield* ok(home, workspace, "git", "add", "-A")
  yield* ok(home, workspace, "git", "-c", "user.name=proof", "-c", "user.email=proof@example.invalid", "commit", "-q", "-m", "base")
  yield* fs.writeFileString(unit + "/round-1-brief.md", "brief\n")
  const head = yield* ok(home, workspace, "git", "rev-parse", "HEAD")
  const asked: BoxConfig = { secrets: [], ...SIZE, workspace: { directory: workspace, branch: "proof", head, unit } }
  const config: BoxConfig = Option.match(Option.liftPredicate(mode, (given) => given === "fail"), { onNone: () => asked, onSome: () => ({ ...asked, snapshot: "box-prove-no-such-snapshot" }) })
  const boxes = Context.get(yield* Layer.build(layer(instabox, { cap: 1, root, carry: carry(instabox, home) })), Boxes)
  yield* boxes.request(session, config)
  const t0 = yield* Clock.currentTimeMillis
  yield* boxes.reconcile()
  const name = Option.getOrElse((yield* boxes.state(session)).box, () => "")
  yield* Console.log("create args: " + shown(createArgs({ name: name || "<none>", role: "worker", secrets: [], ...SIZE, lineage: { root: "<root>", parent: ROOT_HOST, session } })))
  yield* Console.log("box name length " + String(name.length) + ", created and ready in " + String(((yield* Clock.currentTimeMillis) - t0) / 1000) + " s; status " + (yield* boxes.state(session)).status)
  const place: Place = { directory: workspace, unit }
  const run = inBox(boxes, session, { tries: 1, pause: Effect.void })

  if (mode === "fail") {
    const refused = yield* Effect.flip(Files.read(run, place, { path: "README.txt" }))
    yield* Console.log("call: " + refused.message)
    yield* check("a refused create fails the call with instabox's named reason", refused.message.startsWith("box: create-failed:"))
    return
  }
  yield* check("the box is running", (yield* boxes.state(session)).status === "running")
  yield* check("the box is listed with its lineage in its metadata", (yield* mine).some((box) => box.name === name))
  if (mode === "cancel") {
    yield* boxes.cancel(session)
    yield* check("a cancelled session's box is removed", (yield* mine).length === 0)
    return
  }
  const told = yield* Queue.unbounded<string>()
  const scope = yield* Effect.scope
  const runs = yield* makeRuns({ notify: (_session, text) => Effect.asVoid(Queue.offer(told, text)), fork: (work) => Effect.asVoid(Effect.forkIn(work, scope)) })
  const homeHost = yield* ok(home, workspace, "hostname")
  const where = Schema.decodeUnknownSync(Handle)((yield* runs.shell(session, run, place, { command: "hostname; pwd; git log --oneline -1; command -v rg || echo no-ripgrep" })).output)
  yield* Console.log("box shell:\n" + where.output)
  yield* check("the shell ran in the box, not at home", where.exitCode === 0 && !where.output.startsWith(homeHost))
  const body = "Bytes: tab\there, unicode é✓, trailing space \nline2\n"
  yield* Files.write(run, place, { path: workspace + "/c2.txt", content: body })
  const read = yield* Files.read(run, place, { path: "c2.txt" })
  yield* Console.log("read: " + shown(read.content))
  yield* Files.edit(run, place, { path: "c2.txt", oldString: "line2", newString: "line2-edited" })
  const bytes = Schema.decodeUnknownSync(Handle)((yield* runs.shell(session, run, place, { command: "cat c2.txt" })).output)
  yield* check("write, read and edit keep the bytes exact", bytes.output === body.replace("line2", "line2-edited"))
  const globbed = yield* Files.glob(run, place, { pattern: "*.txt" })
  const grepped = yield* Files.grep(run, place, { pattern: "needle-home-line|line2-edited" })
  yield* Console.log("glob: " + shown(globbed.content) + "\ngrep: " + shown(grepped.content))
  yield* check("glob and grep search the box", shown(globbed.content).includes("c2.txt") && shown(grepped.content).includes("line2-edited"))
  const started = Schema.decodeUnknownSync(Handle)((yield* runs.shell(session, run, place, { command: "sleep 3; echo bg-in-box-$(hostname)", background: true, description: "background" })).output)
  const ended = yield* Queue.take(told)
  yield* Console.log("background end notice: " + ended.split("\n").slice(0, 3).join(" | "))
  yield* check("a background shell runs in the box and its end is reported", ended.includes(started.id) && ended.includes("bg-in-box-") && !ended.includes("bg-in-box-" + homeHost))
  const commit = Schema.decodeUnknownSync(Handle)(
    (yield* runs.shell(session, run, place, { command: "git add c2.txt && git -c user.name=boxed -c user.email=boxed@example.invalid commit -q -m 'box commit' && git rev-parse HEAD" })).output,
  ).output.trim()
  yield* Files.write(run, place, { path: unit + "/round-1-request.md", content: "request from the box\n" })
  yield* check("nothing of the box's work is home before hand-back", !(yield* fs.exists(workspace + "/c2.txt")) && !(yield* fs.exists(unit + "/round-1-request.md")))
  yield* boxes.handBack(session)
  yield* check("the box's commit is on the home branch", (yield* ok(home, workspace, "git", "rev-parse", "refs/heads/proof")) === commit)
  yield* check("the request file is home", (yield* fs.readFileString(unit + "/round-1-request.md")) === "request from the box\n")
  yield* check("the box is removed after its work came home", (yield* mine).length === 0)
})

BunRuntime.runMain(prove.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
