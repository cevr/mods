// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Six batches one after another on the simulated host (orch-tools-world.ts): a land that is green asks nothing more of its
// root, no agent and no second call. Split with batch-files.sim.test.ts so each file keeps its CPU budget.
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, handBack, landed, ORCHESTRATE, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/batch-files-lands.sim.test.ts")

seeded("six consecutive lands each end merged with no letter and no verify asked for", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    for (let n = 1; n <= 6; n += 1) {
      const unit = `u${n}`
      yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
      yield* handBack(run, root, unit)
      const done = yield* landed(run, root, [unit])
      expect([done.error, done.merged, run.logs.get(unit)]).toEqual([false, [`feat/${unit}`], { state: "merged", round: 1 }])
      expect(done.text).not.toContain("verifier")
    }
    expect(run.world.messages(root).filter((message) => message.type === "synthetic" && "text" in message && message.text.includes("sent back"))).toEqual([])
    const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(status.text).not.toContain("batch-")
  }),
)
