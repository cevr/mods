// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Candidate verify batch files on the simulated host (orch-tools-world.ts): verify builds a candidate checkout from
// main + awaiting-verify units' lane heads, opens the batch on the ledger with its brief recording Base, Head, Heads and
// each unit's lane head, survives restarts, and land leaves no post-land verify prompt or cadence warning.
// Split with batch-files.sim.test.ts so each file keeps its CPU budget.
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, implement, ORCHESTRATE, verifyAndAccept, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/batch-files-lands.sim.test.ts")

seeded("six consecutive verified lands produce no post-land verify-due line or prompt", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    for (let n = 1; n <= 6; n += 1) {
      const unit = `u${n}`
      yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
      yield* implement(run, root, unit, 1, `implementor ${unit} r1`, "ready")
      yield* verifyAndAccept(run, root, [unit])
      const landed = yield* run.probe(root, ORCHESTRATE, { action: "land", units: [unit] })
      expect(landed.error).toBe(false)
      expect(landed.text).not.toContain("since the last verify")
      expect(landed.text).not.toContain("orchestrate: next:")
    }
    const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(status.text).not.toContain("since the last verify")
  }),
)
