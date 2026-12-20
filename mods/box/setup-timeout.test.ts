// The setup time limit is the caller's: an optional setupTimeoutSeconds (default 300, 1..3600) is refused out of range
// before any box is made, a setup longer than the default passes under a larger limit, and the timeout reason names
// the limit that applied.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { gitInit } from "../../tests/git-repo.ts"
import { carry } from "./carry.ts"
import { dirRunner } from "./dir.fixture.ts"
import { fakeInstabox } from "./fake.ts"
import { boxNameOf, type Instabox } from "./instabox.ts"
import { runner, type Run } from "./process/run.ts"
import { Boxes } from "./service.ts"
import { layer } from "./supervisor.ts"

const ok = (run: Run, cwd: string, ...argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* run(cwd, argv)
    if (ran.exitCode !== 0) return yield* Effect.die(argv.join(" ") + ": " + ran.stderr)
    return new TextDecoder().decode(ran.stdout).trim()
  })

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const run = yield* runner
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-timeout-" }))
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
  const head = yield* ok(run, workspace, "git", "rev-parse", "HEAD")
  return { run, workspace, unit, head, boxes: path.join(dir, "boxes") }
})

describe("the setup time limit", () => {
  it.live("refuses a setupTimeoutSeconds outside 1..3600 with a named reason before any box is made", () =>
    Effect.gen(function* () {
      const { run, workspace, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      for (const bad of [0, -1, 3601, 1.5]) {
        const answer = yield* Effect.result(
          boxes.request("ses_bad", { secrets: [], setup: "true", setupTimeoutSeconds: bad, workspace: { directory: workspace, branch: "unit", head } }),
        )
        expect(answer._tag).toBe("Failure")
        if (answer._tag === "Failure") {
          expect(answer.failure._tag).toBe("BoxFailed")
          if (answer.failure._tag === "BoxFailed") expect(answer.failure.reason).toContain("1 to 3600")
        }
        expect((yield* boxes.state("ses_bad")).recorded).toBe(false)
      }
      yield* boxes.reconcile()
      expect(fake.created).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("the caller's limit applies: sleep 3 fails under 1 s and names 1 s; sleep 2 passes under 10 s", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2, carry: carry(fake, run) })), Boxes)
      yield* boxes.request("ses_short", { secrets: [], setup: "sleep 3; echo done", setupTimeoutSeconds: 1, workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state("ses_short")).status).toBe("creating")
      const answer = yield* boxes.tool("ses_short", { tool: "shell", argv: ["true"] })
      expect(answer.kind).toBe("failed")
      if (answer.kind === "failed") expect(answer.detail ?? "").toContain("timed out after 1s")
      yield* boxes.request("ses_long", { secrets: [], setup: "sleep 2; echo done", setupTimeoutSeconds: 10, workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state("ses_long")).status).toBe("running")
      expect(yield* fs.readFileString(root + "/" + boxNameOf("ses_long") + "/.box/setup.log")).toContain("done")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a setup longer than the default passes under a larger limit; the timeout reason names the limit that applied", () =>
    Effect.gen(function* () {
      const { run, workspace, unit, head, boxes: root } = yield* scratch
      const fake = fakeInstabox({ run: yield* dirRunner(root) })
      // A box seam whose setup takes 301 s: it times out when the limit it is given is 300 or less, and passes above.
      const slow: Instabox = {
        ...fake,
        exec: (box, argv, stdin) => {
          if (argv[0] === "sh" && argv[1] === "-c" && (argv[2] ?? "").includes(".box/setup.log") && argv[3] === "sh") {
            if (Number(argv[5]) > 300) return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
            return Effect.succeed({ exitCode: 124, stdout: "", stderr: "" })
          }
          return fake.exec(box, argv, stdin)
        },
      }
      const boxes = Context.get(yield* Layer.build(layer(slow, { cap: 2, carry: carry(slow, run) })), Boxes)
      yield* boxes.request("ses_default", { secrets: [], setup: "build", workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state("ses_default")).status).toBe("creating")
      const failed = yield* boxes.tool("ses_default", { tool: "shell", argv: ["true"] })
      expect(failed.kind).toBe("failed")
      if (failed.kind === "failed") expect(failed.detail ?? "").toContain("timed out after 300s")
      yield* boxes.request("ses_larger", { secrets: [], setup: "build", setupTimeoutSeconds: 301, workspace: { directory: workspace, branch: "unit", head, unit } })
      yield* boxes.reconcile()
      expect((yield* boxes.state("ses_larger")).status).toBe("running")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
