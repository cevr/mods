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
import { findingsName } from "@dotfiles/opencode-orchestrate/run-docs"
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, implement, mergedSince, ORCHESTRATE, putDoc, stampOf, suffixOf, verifyAndAccept, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orch-tools.sim.test.ts")

// ── B3: changes verdict refuses land until a newer verified round is accepted ──

seeded("B3: a land of a unit with an open changes verdict is refused; once round 2 is verified and accepted, it lands", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    yield* implement(run, root, "a", 1, "implementor a r1", "ready")
    yield* verifyAndAccept(run, root, ["a"])
    // The unit's own changes findings, newer than the batch's accepted verdict.
    putDoc(run, "a", findingsName(1), `verifier a r1: changes ${findingsName(1)}\n`, stampOf(run))
    const from = run.memory.landing.steps.length
    const refused = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["a"] })
    expect([refused.error, refused.text]).toEqual([true, expect.stringContaining("verify")])
    expect(mergedSince(run, from)).toEqual([])
    // Round 2 implements, verifies, and gets accepted: now land succeeds and logs merged.
    yield* implement(run, root, "a", 2, "implementor a r2", "ready")
    yield* verifyAndAccept(run, root, ["a"])
    const landed = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["a"] })
    expect([landed.error, landed.text]).toEqual([false, expect.not.stringContaining("orchestrate: warning:")])
    expect(mergedSince(run, from)).toEqual(["feat/a"])
    expect(run.logs.get("a")).toEqual({ state: "merged", round: 2 })
  }),
)

// ── A2 to A6 ──

seeded("A2: a restart and a new root lose nothing: the new root lands the unit the old one laned and verified", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    yield* implement(run, root, "a", 1, `implementor a r1 ${laneNote(suffixOf(laned.text))}`, "ready")
    yield* verifyAndAccept(run, root, ["a"])
    yield* run.world.restart
    const next = yield* run.world.session(WORK)
    const from = run.memory.landing.steps.length
    const landed = yield* run.probe(next, ORCHESTRATE, { action: "land", units: ["a"] })
    expect([landed.error, landed.text]).toEqual([false, expect.not.stringContaining("orchestrate: warning")])
    expect(mergedSince(run, from)).toEqual(["feat/a"])
  }),
)

seeded("A3: a land of a unit without an accepted verdict refuses and merges nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    for (const unit of ["a", "b"]) yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
    yield* implement(run, root, "a", 1, "implementor a r1", "blocked")
    yield* implement(run, root, "b", 2, "implementor b r2", "none")
    const from = run.memory.landing.steps.length
    const refused = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["a", "b"] })
    expect([refused.error, refused.text]).toEqual([true, expect.stringContaining("verify")])
    expect(mergedSince(run, from)).toEqual([])
  }),
)
