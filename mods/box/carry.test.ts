// The work gets in and out (carry.ts): a box gets the home branch at its head and the unit's files; at hand-back the
// box's commits are on the home branch and the unit's request file is at home BEFORE the box is removed; a hand-back
// whose work cannot come home keeps the box (visible, failed) and the next pass retries it. The boxes are scratch
// directories running real git; the home checkout is a real repository in scratch, the box's only remote.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { gitInit } from "../../tests/git-repo.ts"
import { carry } from "./carry.ts"
import { dirRunner } from "./dir.fixture.ts"
import { fakeInstabox } from "./fake.ts"
import { boxNameOf, type Instabox } from "./instabox.ts"
import { runner, type Run } from "./process/run.ts"
import { Boxes } from "./service.ts"
import { layer } from "./supervisor.ts"

const SESSION = "ses_carried"

const ok = (run: Run, cwd: string, ...argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* run(cwd, argv)
    if (ran.exitCode !== 0) return yield* Effect.die(argv.join(" ") + ": " + ran.stderr)
    return new TextDecoder().decode(ran.stdout).trim()
  })

/** A home repository on branch "unit" with one commit, a unit directory with its brief, and a box root. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-carry-" }))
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
  yield* fs.writeFileString(path.join(unit, "round-1-brief.md"), "the brief\n")
  const head = yield* ok(run, workspace, "git", "rev-parse", "HEAD")
  return { run, workspace, unit, head, boxes: path.join(dir, "boxes") }
})

describe("the work in and out of a box", () => {
  it.live("the box gets the branch head and the unit; its commits and request file are home before it is removed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const box = boxNameOf(SESSION)
      const boxDir = root + "/" + box
      // What the home had when remove was called.
      const atRemove: Array<{ readonly branch: string; readonly request: boolean }> = []
      const watched: Instabox = {
        ...fake,
        remove: (name) =>
          Effect.gen(function* () {
            const branch = yield* Effect.orDie(ok(run, workspace, "git", "rev-parse", "refs/heads/unit"))
            atRemove.push({ branch, request: yield* Effect.orDie(fs.exists(unit + "/round-1-request.md")) })
            return yield* fake.remove(name)
          }),
      }
      const boxes = Context.get(yield* Layer.build(layer(watched, { cap: 2, carry: carry(watched, run) })), Boxes)
      yield* boxes.request(SESSION, { secrets: [], workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      // In: the branch at its head, the home's git name, the unit's files.
      expect(yield* ok(run, boxDir + "/workspace", "git", "rev-parse", "HEAD")).toBe(head)
      expect(yield* ok(run, boxDir + "/workspace", "git", "config", "user.name")).toBe("Home")
      expect(yield* fs.readFileString(boxDir + "/.box/unit/round-1-brief.md")).toBe("the brief\n")
      // The subagent works in the box: a commit, and its request file.
      yield* fs.writeFileString(boxDir + "/workspace/b.txt", "two\n")
      yield* ok(run, boxDir + "/workspace", "git", "add", "b.txt")
      yield* ok(run, boxDir + "/workspace", "git", "commit", "-q", "-m", "second")
      const boxHead = yield* ok(run, boxDir + "/workspace", "git", "rev-parse", "HEAD")
      yield* fs.writeFileString(boxDir + "/.box/unit/round-1-request.md", "implementor r1: ready\n")
      expect(boxHead).not.toBe(head)
      yield* boxes.handBack(SESSION)
      expect(atRemove).toEqual([{ branch: boxHead, request: true }])
      expect(fake.boxes.has(box)).toBe(false)
      expect((yield* boxes.state(SESSION)).recorded).toBe(false)
      expect(yield* ok(run, workspace, "git", "log", "--format=%s", "-2")).toBe("second\nfirst")
      expect(yield* fs.readFileString(workspace + "/b.txt")).toBe("two\n")
      expect(yield* fs.readFileString(unit + "/round-1-request.md")).toBe("implementor r1: ready\n")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("work that cannot come home keeps the box, marked failed, and the next pass retries it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const box = boxNameOf(SESSION)
      const boxDir = root + "/" + box
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      yield* boxes.request(SESSION, { secrets: [], workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      yield* fs.writeFileString(boxDir + "/workspace/b.txt", "box\n")
      yield* ok(run, boxDir + "/workspace", "git", "add", "b.txt")
      yield* ok(run, boxDir + "/workspace", "git", "commit", "-q", "-m", "box work")
      // The home branch moved on meanwhile: the box's commits cannot fast-forward onto it.
      yield* fs.writeFileString(workspace + "/c.txt", "home\n")
      yield* ok(run, workspace, "git", "add", "c.txt")
      yield* ok(run, workspace, "git", "commit", "-q", "-m", "home work")
      yield* boxes.handBack(SESSION)
      expect(fake.boxes.has(box)).toBe(true)
      expect(fake.calls.filter((call) => call.op === "remove")).toEqual([])
      expect((yield* boxes.state(SESSION)).recorded).toBe(true)
      // The home resolves it (here: drops its own commit); the next pass carries the work home and removes the box.
      yield* ok(run, workspace, "git", "reset", "-q", "--hard", head)
      yield* boxes.reconcile()
      expect(fake.boxes.has(box)).toBe(false)
      expect(yield* ok(run, workspace, "git", "log", "--format=%s", "-1")).toBe("box work")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a box with no workspace carries nothing and is removed as before", () =>
    Effect.gen(function* () {
      const { run, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      yield* boxes.request(SESSION, { secrets: [] })
      yield* boxes.reconcile()
      yield* boxes.cancel(SESSION)
      expect(fake.boxes.size).toBe(0)
      expect(Option.isNone((yield* boxes.state(SESSION)).box)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
