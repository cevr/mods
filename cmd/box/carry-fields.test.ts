// The box option's new fields and a carry failure at the plugin: repo, setup and diskGb are named in the subagent
// tool's box schema (its docs) and reach the config; a carry that fails makes the child's routed call fail with the
// box's named reason, never a bare "Unknown".
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Tool } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { dirRunner } from "@dotfiles/opencode-box/dir.fixture"
import { fakeInstabox } from "@dotfiles/opencode-box/fake"
import { boxNameOf } from "@dotfiles/opencode-box/instabox"
import type { Place } from "@dotfiles/opencode-box/place"
import { runner, type Run } from "@dotfiles/opencode-box/process/run"
import { Boxes, BoxFailed } from "@dotfiles/opencode-box/service"
import { layer } from "@dotfiles/opencode-box/supervisor"
import { gitInit } from "../../tests/git-repo.ts"
import { BoxAsk, BoxField, configOf, type Sessions, wire } from "./server.ts"

const PARENT = "ses_parent"
const CHILD = "ses_child"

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

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-fields-" }))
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
  return { run, workspace, unit, boxes: path.join(dir, "boxes") }
})

describe("the box option's new fields", () => {
  it.live("F: the subagent tool's box schema names repo, setup and diskGb in its docs and decodes them", () =>
    Effect.gen(function* () {
      const document = Schema.toJsonSchemaDocument(Schema.Struct({ box: BoxField }))
      const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(document.schema)
      for (const name of ["repo", "setup", "diskGb"]) expect(json).toContain(name)
      expect(json).toContain("snapshot clone")
      expect(json).toContain("setup.log")
      expect(json).toContain("GiB")
      const asked = Schema.decodeUnknownSync(BoxAsk)({ workspace: "/tmp/x", repo: "repo", setup: "bun install", diskGb: 64 })
      expect(asked.repo).toBe("repo")
      expect(asked.setup).toBe("bun install")
      expect(asked.diskGb).toBe(64)
      // The config the supervisor records keeps them.
      const { run, workspace, unit } = yield* scratch
      const config = yield* configOf(run, { workspace, unit, repo: "repo", setup: "true", diskGb: 32 })
      expect([config.repo, config.setup, config.diskGb]).toEqual(["repo", "true", 32])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("C: a carry that fails makes the child's routed tool call fail with the box's named reason", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const refusing = {
        into: () => Effect.fail(new BoxFailed({ reason: "the carry said no: name a snapshot clone" })),
        out: () => Effect.void,
      }
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: refusing })), Boxes)
      const wired = yield* wire(memorySessions().sessions, { boxes, home: run, busy: Effect.succeed(false), patience: () => ({ tries: 2, pause: Effect.ignore(boxes.reconcile()) }) })
      const starting: Tool.Info["execute"] = (_input, context) =>
        Effect.as(context.progress({ sessionID: CHILD }), { output: { sessionID: CHILD, status: "running" }, content: "running" })
      yield* wired.start(starting)({ prompt: "go", box: { workspace, unit } }, contextOf(PARENT))
      // The start's box is made in the background: the loop's pass.
      yield* Effect.ignore(boxes.reconcile())
      expect(fake.boxes.has(boxNameOf(CHILD))).toBe(true)
      const refused = yield* Effect.flip(wired.routed("shell", () => Effect.succeed({ output: "home", content: "home" }))({ command: "true" }, contextOf(CHILD)))
      expect(refused.message).toContain("the carry said no: name a snapshot clone")
      expect(refused.message).not.toContain("Unknown")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
