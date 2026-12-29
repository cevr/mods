// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The `orchestrate` tool on the simulated host (orch-tools-world.ts): the real orchestrate, rift and status plugins
// on their memory layers, at 20 seeds. The plugin keeps no state of a run: every answer is read from the units on the
// ledger (the status script's tables) and the Rift list at the call.
//
// - A1, model-based, is in orch-tools-model.sim.test.ts, and the verify-before-land law in
//   verify-before-land.sim.test.ts: files of their own for their own CPU budgets.
// - B3's changes-verdict half, and A2 to A6: a restart and a new root lose nothing, a land of a unit without an
//   accepted verdict refuses, the harm rules still refuse, no ledger is kept and old options load, and the fleet
//   target is published at land, never at a verdict.
// - The rift tool's description, and the tool's name against the registry's.
// Split with orch-tools-surface.sim.test.ts so each file keeps its CPU budget.
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, handBack, implement, landed, ORCHESTRATE, redLines, suffixOf, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orch-tools.sim.test.ts")

// ── B3: a unit a run sent back is refused until its next hand-back ──

seeded("B3: a land of a unit a red line sent back is refused; once round 2 is handed back, it lands", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    yield* handBack(run, root, "a")
    const green = redLines(run, "red gate: src/x.ts\n")
    yield* landed(run, root, ["a"])
    green()
    const refused = yield* landed(run, root, ["a"])
    expect([refused.error, refused.text, refused.merged]).toEqual([true, expect.stringContaining("a is implement, not handed back"), []])
    yield* handBack(run, root, "a", 2)
    const done = yield* landed(run, root, ["a"])
    expect([done.error, done.text, done.merged]).toEqual([false, expect.not.stringContaining("orchestrate: warning:"), ["feat/a"]])
    expect(run.logs.get("a")).toEqual({ state: "merged", round: 2 })
  }),
)

// ── A2 to A6 ──

seeded("A2: a restart and a new root lose nothing: the new root lands the unit the old one laned", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    yield* handBack(run, root, "a", 1, laneNote(suffixOf(laned.text)))
    yield* run.world.restart
    const next = yield* run.world.session(WORK)
    const done = yield* landed(run, next, ["a"])
    expect([done.error, done.text, done.merged]).toEqual([false, expect.not.stringContaining("orchestrate: warning"), ["feat/a"]])
  }),
)

seeded("A3: a land of units nobody handed back refuses and merges nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    for (const unit of ["a", "b", "c"]) yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
    yield* implement(run, root, "a", 1, "a", "blocked")
    yield* implement(run, root, "b", 2, "b", "none")
    yield* handBack(run, root, "c")
    // One unit handed back beside them is not queued by the refused call either.
    for (const units of [["a"], ["b"], ["c", "a"]]) {
      const refused = yield* landed(run, root, units)
      expect([refused.error, refused.text, refused.merged]).toEqual([true, expect.stringContaining("not handed back"), []])
    }
    const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(status.text).not.toContain("batch-")
  }),
)
