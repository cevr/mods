// The carry's bounds and additions, as laws: a named snapshot clone carries only the commits the box lacks (A); a
// carry over the cap fails with a named reason before the box is used and never holds the bytes whole (B); a carry
// failure is said in the child's tool result (C); setup runs once in the box workspace with its output kept, and a
// non-zero exit fails the start with its last lines (D); the asked root disk size reaches instabox resize before the
// carry (E); without the new fields a start behaves as before (F).
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Effect, FileSystem, Layer, Path, Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { gitInit } from "../../tests/git-repo.ts"
import { carry } from "./carry.ts"
import { dirRunner } from "./dir.fixture.ts"
import { fakeInstabox } from "./fake.ts"
import { boxNameOf, InstaboxFailure } from "./instabox.ts"
import { runner, type Run } from "./process/run.ts"
import { inBox } from "./route.ts"
import { Boxes } from "./service.ts"
import { layer } from "./supervisor.ts"

const SESSION = "ses_bounded"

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
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-bounded-" }))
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

const gc = (force: boolean) => Bun.gc(force)

describe("the carry's bounds", () => {
  it.live("A: a named snapshot clone carries only the commits the box lacks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, boxes: root } = yield* scratch
      // A large, incompressible blob in history: a full bundle of the branch carries it, a change-bounded one does not.
      const blob = new Uint8Array(2 * 1024 * 1024)
      let seed = 123456789
      for (let index = 0; index < blob.length; index++) {
        seed = (seed * 1103515245 + 12345) >>> 0
        blob[index] = seed >>> 24
      }
      yield* fs.writeFile(workspace + "/big.bin", blob)
      yield* ok(run, workspace, "git", "add", "big.bin")
      yield* ok(run, workspace, "git", "commit", "-q", "-m", "big history")
      const older = yield* ok(run, workspace, "git", "rev-parse", "HEAD")
      // The box's snapshot already holds a clone of the same repository at the older commit, at "repo".
      const box = boxNameOf(SESSION)
      const boxDir = root + "/" + box
      yield* fs.makeDirectory(root, { recursive: true })
      yield* ok(run, root, "git", "clone", "-q", "-b", "unit", workspace, boxDir + "/repo")
      yield* ok(run, boxDir + "/repo", "git", "reset", "-q", "--hard", older)
      // Home moves on with one small commit.
      yield* fs.writeFileString(workspace + "/next.txt", "next\n")
      yield* ok(run, workspace, "git", "add", "next.txt")
      yield* ok(run, workspace, "git", "commit", "-q", "-m", "next")
      const head = yield* ok(run, workspace, "git", "rev-parse", "HEAD")
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      yield* boxes.request(SESSION, { secrets: [], repo: "repo", workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      // The box workspace is checked out at the home branch head, and the existing clone received the missing commit.
      expect(yield* ok(run, boxDir + "/workspace", "git", "rev-parse", "HEAD")).toBe(head)
      expect(yield* fs.readFileString(boxDir + "/workspace/next.txt")).toBe("next\n")
      expect((yield* run(boxDir + "/repo", ["git", "cat-file", "-e", head + "^{commit}"])).exitCode).toBe(0)
      // Only the missing commit crossed: the bundle is far under the 2 MiB history blob.
      const sent = yield* fs.stat(boxDir + "/.box/carry.bundle")
      expect(sent.size).toBeLessThan(64 * 1024)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("B: a carry over the cap fails with a named reason before the box is used, memory bounded", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, head } = yield* scratch
      // A synthetic 300 MiB bundle at home: the home spawn answers the bundle command with a large stream.
      const chunk = new Uint8Array(1024 * 1024)
      const huge: Run = Object.assign(
        (cwd: string, argv: ReadonlyArray<string>, stdin?: Uint8Array) => run(cwd, argv, stdin),
        {
          spawn: (cwd: string, argv: ReadonlyArray<string>, stdin?: Stream.Stream<Uint8Array, PlatformError>) => {
            if (argv.includes("bundle") && argv.includes("create"))
              return Effect.succeed({ stdout: Stream.range(0, 300).pipe(Stream.map(() => chunk)), stderr: Stream.empty, exitCode: Effect.succeed(0) })
            return run.spawn(cwd, argv, stdin)
          },
        },
      )
      let drained = 0
      const fake = fakeInstabox({
        stream: (_box, _argv, io) =>
          Effect.gen(function* () {
            const input = io.stdin?.pipe(Stream.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message })))
            if (input) yield* Stream.runForEach(input, (bytes) => Effect.sync(() => void (drained += bytes.byteLength)))
            const value = yield* io.stdout(Stream.empty)
            return { exitCode: 0, stderr: "", value }
          }),
      })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, huge) })), Boxes)
      gc(true)
      const before = process.memoryUsage().heapUsed
      yield* boxes.request(SESSION, { secrets: [], workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      gc(true)
      const grew = process.memoryUsage().heapUsed - before
      const answer = yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })
      expect(answer.kind).toBe("failed")
      if (answer.kind === "failed") {
        expect(answer.detail ?? "").toContain("256 MiB")
        expect(answer.detail ?? "").toMatch(/snapshot clone/i)
      }
      // It stopped around the cap, before the box's clone ran, and memory stayed far below the 300 MiB a held copy would take.
      expect(drained).toBeGreaterThanOrEqual(256 * 1024 * 1024)
      expect(drained).toBeLessThanOrEqual(258 * 1024 * 1024)
      expect(fake.calls.some((call) => call.op === "exec" && (call.argv ?? []).some((arg) => arg.includes("clone")))).toBe(false)
      expect(grew).toBeLessThan(128 * 1024 * 1024)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("C: a failing carry is said: the child's tool result carries the box's named reason", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      // The branch the start names does not exist at home: the carry in fails with a named reason.
      yield* boxes.request(SESSION, { secrets: [], workspace: { directory: workspace, branch: "missing", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("creating")
      const answer = yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })
      expect(answer.kind).toBe("failed")
      if (answer.kind === "failed") {
        // The box exists: its reason is the failed carry, never "it has no box yet".
        expect(answer.reason).toBe("carry-failed")
        expect(answer.detail ?? "").toMatch(/branch head|bundle/)
        expect(answer.detail ?? "").toContain("exit")
      }
      const refused = yield* Effect.flip(inBox(boxes, SESSION, { tries: 1, pause: Effect.void })({ tool: "shell", argv: ["true"] }))
      expect(refused.message).toMatch(/^box: carry failed: /)
      expect(refused.message).toMatch(/branch head|bundle/)
      expect(refused.message).not.toContain("no box yet")
      expect(refused.message).not.toContain("Unknown")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("D: setup runs once in the box workspace after the carry in, its output kept in .box/setup.log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      const boxDir = root + "/" + boxNameOf(SESSION)
      yield* boxes.request(SESSION, {
        secrets: [],
        setup: "test -f a.txt && echo built > made.txt && echo setup-said",
        workspace: { directory: workspace, branch: "unit", head, unit },
      })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      expect(yield* fs.readFileString(boxDir + "/workspace/made.txt")).toBe("built\n")
      expect(yield* fs.readFileString(boxDir + "/.box/setup.log")).toContain("setup-said")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("D: a setup that exits non-zero fails the start with its last lines as the reason", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      const boxDir = root + "/" + boxNameOf(SESSION)
      yield* boxes.request(SESSION, {
        secrets: [],
        setup: "echo first-line; echo the-last-words >&2; exit 7",
        workspace: { directory: workspace, branch: "unit", head, unit },
      })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("creating")
      expect(yield* fs.readFileString(boxDir + "/.box/setup.log")).toContain("the-last-words")
      const answer = yield* boxes.tool(SESSION, { tool: "shell", argv: ["true"] })
      expect(answer.kind).toBe("failed")
      if (answer.kind === "failed") {
        expect(answer.detail ?? "").toContain("setup failed")
        expect(answer.detail ?? "").toContain("the-last-words")
        expect(answer.detail ?? "").toContain("7")
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("E: the asked root disk size reaches instabox resize before the carry; without it none is made", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      yield* boxes.request(SESSION, { secrets: [], diskGb: 64, workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      const resized = fake.calls.filter((call) => call.op === "resize")
      expect(resized.length).toBe(1)
      expect(resized[0]?.diskGb).toBe(64)
      const resizeAt = fake.calls.findIndex((call) => call.op === "resize")
      const firstExec = fake.calls.findIndex((call) => call.op === "exec")
      expect(resizeAt).toBeGreaterThanOrEqual(0)
      expect(firstExec).toBeGreaterThan(resizeAt)
      // Without diskGb no resize call is made.
      const plain = fakeInstabox({ run: yield* dirRunner(root) })
      const other = Context.get(yield* Layer.build(layer(plain, { cap: 2, carry: carry(plain, run) })), Boxes)
      yield* other.request("ses_plain_disk", { secrets: [], workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* other.reconcile()
      expect(plain.calls.filter((call) => call.op === "resize")).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("G: a box clone AHEAD of home on other refs: the bundle holds only the one commit home is ahead by on the branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, head: older, boxes: root } = yield* scratch
      const box = boxNameOf(SESSION)
      const boxDir = root + "/" + box
      yield* fs.makeDirectory(root, { recursive: true })
      // The snapshot's clone has the branch at home's head, and refs home lacks: a newer main, a tag and a remote branch.
      yield* ok(run, root, "git", "clone", "-q", "-b", "unit", workspace, boxDir + "/repo")
      const clone = boxDir + "/repo"
      yield* ok(run, clone, "git", "checkout", "-q", "-b", "main")
      yield* fs.writeFileString(clone + "/snapshot.txt", "made after home's copy\n")
      yield* ok(run, clone, "git", "add", "snapshot.txt")
      yield* ok(run, clone, "git", "-c", "user.name=Snap", "-c", "user.email=snap@example.invalid", "commit", "-q", "-m", "newer main")
      yield* ok(run, clone, "git", "update-ref", "refs/tags/snap-tag", "HEAD")
      yield* ok(run, clone, "git", "update-ref", "refs/remotes/origin/elsewhere", "HEAD")
      const boxOnly = yield* ok(run, clone, "git", "rev-parse", "HEAD")
      expect((yield* run(workspace, ["git", "cat-file", "-e", boxOnly + "^{commit}"])).exitCode).not.toBe(0)
      // Home is ahead on the carried branch by one commit.
      yield* fs.writeFileString(workspace + "/next.txt", "next\n")
      yield* ok(run, workspace, "git", "add", "next.txt")
      yield* ok(run, workspace, "git", "commit", "-q", "-m", "next")
      const head = yield* ok(run, workspace, "git", "rev-parse", "HEAD")
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      yield* boxes.request(SESSION, { secrets: [], repo: "repo", workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      const state = yield* boxes.state(SESSION)
      expect({ status: state.status, reason: state.reason }).toEqual({ status: "running", reason: undefined })
      expect(yield* ok(run, boxDir + "/workspace", "git", "rev-parse", "HEAD")).toBe(head)
      // The bundle needs exactly home's previous head and carries the one commit past it.
      const verified = yield* run(clone, ["git", "bundle", "verify", boxDir + "/.box/carry.bundle"])
      const said = new TextDecoder().decode(verified.stdout) + verified.stderr
      expect(said).toContain(older)
      expect(yield* ok(run, clone, "git", "rev-list", "--count", older + ".." + head)).toBe("1")
      expect(yield* ok(run, clone, "git", "bundle", "list-heads", boxDir + "/.box/carry.bundle")).toContain(head)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("H: a box clone with no common history: the full branch is carried, under the cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const box = boxNameOf(SESSION)
      const boxDir = root + "/" + box
      const clone = boxDir + "/repo"
      yield* fs.makeDirectory(clone, { recursive: true })
      yield* Effect.sync(() => gitInit(clone, ["-q", "-b", "other"]))
      yield* fs.writeFileString(clone + "/unrelated.txt", "unrelated\n")
      yield* ok(run, clone, "git", "add", "unrelated.txt")
      yield* ok(run, clone, "git", "-c", "user.name=Snap", "-c", "user.email=snap@example.invalid", "commit", "-q", "-m", "unrelated")
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      yield* boxes.request(SESSION, { secrets: [], repo: "repo", workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state(SESSION)).status).toBe("running")
      expect(yield* ok(run, boxDir + "/workspace", "git", "rev-parse", "HEAD")).toBe(head)
      // A full bundle needs no commit the box has.
      const verified = yield* run(clone, ["git", "bundle", "verify", boxDir + "/.box/carry.bundle"])
      expect(verified.exitCode).toBe(0)
      expect(new TextDecoder().decode(verified.stdout) + verified.stderr).not.toMatch(/requires/)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
