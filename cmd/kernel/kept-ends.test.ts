// A call a cut cell kept running, as the kernel call's journal keeps it (mods/kernel/operations.ts): its end is its
// handle's, which the handle's letter carries (mods/wake/handle.ts `letterOf`), and the transcript reads it as that
// call's completion (mods/subagents/opencode/view.ts; the dock's law in mods/prime/units.test.ts).
import { describe, expect } from "bun:test"
import { Data, Deferred, Effect, Fiber, Option } from "effect"
import { journal, OPERATIONS_KEY } from "@dotfiles/opencode-kernel/operations"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"

/** A kept call's failure. */
class Failed extends Data.TaggedError("Failed")<{ readonly message: string }> {}

describe("a call a cut kept running", () => {
  effectTest("as a handle ends in its handle's record: completed with its metadata, or failed; the cut call's record stays as cut", Effect.gen(function* () {
    const record = journal(() => Effect.void)
    const land = yield* Deferred.make<{ content: string; metadata: { action: string; pushed: string; landed: ReadonlyArray<{ path: string; head: string }> } }, Failed>()
    const check = yield* Deferred.make<{ content: string }, Failed>()
    const landing = yield* Effect.forkChild(record.around("orchestrate", { action: "land", units: ["u"] }, Deferred.await(land)))
    const checking = yield* Effect.forkChild(record.around("shell", { command: "bun test" }, Deferred.await(check)))
    yield* Effect.yieldNow
    yield* record.cut([{ output: "→ h_land", handle: Option.some("h_land") }, { output: "→ h_check", handle: Option.some("h_check") }])
    const cut = record.metadata()
    expect(cut[OPERATIONS_KEY]).toEqual([
      { tool: "orchestrate", status: "running", input: { action: "land" }, output: "→ h_land", handle: "h_land" },
      { tool: "shell", status: "running", input: { command: "bun test" }, output: "→ h_check", handle: "h_check" },
    ])
    expect(record.settled("h_land")).toEqual(Option.none())
    yield* Deferred.succeed(land, { content: "Landed 1 workspace(s)", metadata: { action: "land", pushed: "abc", landed: [{ path: "/w/.work/mods/u", head: "abc" }] } })
    yield* Fiber.join(landing)
    yield* Deferred.fail(check, new Failed({ message: "tests failed" }))
    yield* Effect.exit(Fiber.join(checking))
    // The kernel call's own record is as the cut left it; each kept call's end is its handle's.
    expect(record.metadata()).toEqual(cut)
    expect(record.settled("h_land")).toEqual(
      Option.some({ tool: "orchestrate", status: "completed", input: { action: "land" }, output: "Landed 1 workspace(s)", metadata: { action: "land", landed: [{ path: "/w/.work/mods/u" }] }, handle: "h_land" }),
    )
    expect(record.settled("h_check")).toEqual(Option.some({ tool: "shell", status: "error", input: { command: "bun test" }, error: "tests failed", handle: "h_check" }))
  }), hangGuard("local-fixture"))
})
