// @reads mods/leaf/LeafReview.tla mods/leaf/LeafReview.cfg mods/leaf/LeafReview.mutant.cfg
// The Leaf binary: only an absolute path that answers a supported version is
// used; anything else is unavailable, named. The argv and environment a review
// runs with are literal: `--result` and the staged file, never `--wait` or
// `--print`, and no pane variable left for Leaf to route `@` by.
import { expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option } from "effect"
import { hostServices } from "../../../sim/host-services.ts"
import * as Seed from "../../../sim/seed.ts"
import { conformTo } from "../../../tests/spec-trace.ts"
import { Leaf } from "../service.ts"
import { argvOf, envOf, layer, PANE_VARIABLES } from "./leaf.ts"

const FILES = { plan: "/s/series/lr_a/plan.md", patch: "/s/reviews/lr_b/changes.patch", outcome: "/s/reviews/lr_b/outcome.json", data: "/s/leaf-data/lr_a" }

const binaryOf = (path: string) => Effect.flatMap(Layer.build(layer(path)), (services) => Context.get(services, Leaf).binary)

/** A scratch executable that prints `version`'s answer. */
const answering = (dir: string, name: string, answer: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${dir}/${name}`
    yield* fs.writeFileString(file, `#!/bin/sh\necho '${answer}'\n`)
    yield* fs.chmod(file, 0o700)
    return file
  })

Seed.simulationTest(
  "a supported Leaf is used; another version, a missing binary or a relative path is unavailable",
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-bin-" })
      const good = yield* answering(dir, "leaf", "leaf 0.18.0")
      expect(yield* binaryOf(good)).toBe(good)
      expect(yield* binaryOf(yield* answering(dir, "leaf-next", "leaf 0.18.7"))).toBe(`${dir}/leaf-next`)
      for (const [name, answer] of [["leaf-new", "leaf 0.19.0"], ["leaf-old", "leaf 0.17.2"], ["leaf-other", "not leaf 0.18.0"]] as const) {
        const refused = yield* Effect.flip(binaryOf(yield* answering(dir, name, answer)))
        expect(refused.message).toContain("not a supported release")
      }
      expect((yield* Effect.flip(binaryOf(`${dir}/absent`))).message).toContain("did not run")
      expect((yield* Effect.flip(binaryOf("leaf"))).message).toContain("not an absolute path")
    }),
  ).pipe(Effect.provide(hostServices)),
)

Seed.simulationTest(
  "a review's argv and environment are literal",
  Effect.sync(() => {
    expect(argvOf("/opt/leaf", "plan", "notes.md", FILES)).toEqual(["/opt/leaf", "plan", "--result", FILES.outcome, "--title", "notes.md", FILES.plan])
    expect(argvOf("/opt/leaf", "changes", "changes", FILES)).toEqual(["/opt/leaf", "review", "--result", FILES.outcome, "--patch", FILES.patch])
    for (const kind of ["plan", "changes"] as const) for (const word of ["--wait", "--print", "--reply-to"]) expect(argvOf("/opt/leaf", kind, "t", FILES)).not.toContain(word)
    const parent = new Map<string, string>([["HOME", "/h"], ["PATH", "/bin"], ["XDG_DATA_HOME", "/owner/data"], ...[...PANE_VARIABLES, "OTHER_HOST", "OTHER_HOST_PANE_ID"].map((name) => [name, "pane"] as const)])
    expect(envOf((name) => Option.fromUndefinedOr(parent.get(name)), FILES)).toEqual({ HOME: "/h", PATH: "/bin", XDG_DATA_HOME: FILES.data })
  }),
)

const blankRow = {
  phase: "new",
  receipt: false,
  staged: false,
  result: "none",
  ended: false,
  expired: false,
  outcome: "none",
  checked: false,
  retired: "none",
  delivered: 0,
  windowed: false,
}

Seed.simulationTest(
  "the six LeafReview.tla witness histories conform to the guarded model and reject the unguarded mutant",
  Effect.gen(function* () {
    const endWithoutResult = [
      { state: { server: true, disk: true } },
      { action: "Record", params: [1] },
      { action: "Stage", params: [1] },
      { action: "Accept", params: [1] },
      { action: "LauncherEnds", params: [1] },
      { action: "Settle", params: [1], state: { reviews: { 1: { ...blankRow, phase: "settled", receipt: true, staged: true, ended: true, outcome: "unavailable" } } } },
    ]
    const closeIsClosed = [
      { state: { server: true, disk: true } },
      { action: "Record", params: [1] },
      { action: "Stage", params: [1] },
      { action: "Accept", params: [1] },
      { action: "LeafWrites", params: [1, "closed"] },
      { action: "LauncherEnds", params: [1] },
      { action: "Settle", params: [1], state: { reviews: { 1: { ...blankRow, phase: "settled", receipt: true, staged: true, result: "closed", ended: true, outcome: "closed" } } } },
    ]
    const fullDiskThenRetry = [
      { state: { server: true, disk: true } },
      { action: "DiskFlips" },
      { action: "Record", params: [1], state: { reviews: { 1: { ...blankRow, phase: "staging", receipt: false, staged: false } } } },
      { action: "DiskFlips" },
      { action: "Restart" },
      { action: "Restart" },
      { action: "Stage", params: [1] },
      { action: "Accept", params: [1], state: { reviews: { 1: { ...blankRow, phase: "pending", receipt: true, staged: true } } } },
    ]
    const archivedBeforeAdmit = [
      { state: { server: true, disk: true } },
      { action: "Record", params: [1] },
      { action: "Stage", params: [1] },
      { action: "Accept", params: [1] },
      { action: "LeafWrites", params: [1, "approve"] },
      { action: "Settle", params: [1] },
      { action: "OwnerActs", params: [10, "archived"] },
      { action: "Check", params: [1], state: { reviews: { 1: { ...blankRow, phase: "retired", receipt: true, staged: true, result: "approve", outcome: "approve", retired: "archived", delivered: 0 } } } },
    ]
    const archivedInWindow = [
      { state: { server: true, disk: true } },
      { action: "Record", params: [1] },
      { action: "Stage", params: [1] },
      { action: "Accept", params: [1] },
      { action: "LeafWrites", params: [1, "approve"] },
      { action: "Settle", params: [1] },
      { action: "Check", params: [1] },
      { action: "OwnerActs", params: [10, "archived"] },
      { action: "Admit", params: [1], state: { reviews: { 1: { ...blankRow, phase: "delivered", receipt: true, staged: true, result: "approve", outcome: "approve", checked: true, delivered: 10, windowed: true } } } },
    ]
    const deletedRetires = [
      { state: { server: true, disk: true } },
      { action: "Record", params: [1] },
      { action: "Stage", params: [1] },
      { action: "Accept", params: [1] },
      { action: "Expire", params: [1] },
      { action: "Settle", params: [1] },
      { action: "OwnerActs", params: [10, "deleted"] },
      { action: "Check", params: [1], state: { reviews: { 1: { ...blankRow, phase: "retired", receipt: true, staged: true, expired: true, outcome: "expired", retired: "deleted", delivered: 0 } } } },
    ]
    for (const trace of [endWithoutResult, closeIsClosed, fullDiskThenRetry, archivedBeforeAdmit, archivedInWindow, deletedRetires]) {
      const res = yield* conformTo("mods/leaf/LeafReview.tla", "mods/leaf/LeafReview.cfg", trace)
      expect({ status: res.status, message: res.message }).toEqual({ status: "conforms", message: "" })
    }
    const mutant = yield* conformTo("mods/leaf/LeafReview.tla", "mods/leaf/LeafReview.mutant.cfg", endWithoutResult)
    expect(mutant.status).toBe("mismatch")
  }).pipe(Effect.provide(hostServices)),
)
