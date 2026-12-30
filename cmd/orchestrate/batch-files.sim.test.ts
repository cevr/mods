// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A batch's brief on the simulated host (orch-tools-world.ts): a land opens the batch on the ledger with each unit's lane
// head, a restart keeps it, and its run writes Base, Head and Heads once main holds it.
// Split with batch-files-lands.sim.test.ts so each file keeps its CPU budget.
import { headsOf } from "@dotfiles/opencode-orchestrate/fleet"
import { batchUnitsOf } from "@dotfiles/opencode-orchestrate/tools"
import { Effect, Option, Result } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { batchIn, boot, briefOf, FORK_HEAD, handBack, ORCHESTRATE, recorded, requestHeadFor, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/batch-files.sim.test.ts")

seeded("a land opens one batch of the handed-back units whose brief has their heads, survives a restart, and has Heads once it landed", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { merges: 6 })
    const root = yield* run.world.session(WORK)
    for (const unit of ["u1", "u2"]) {
      yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
      yield* handBack(run, root, unit)
    }
    const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(status.text).toContain('next: orchestrate({ action: "land" }) (handed back: u1, u2)')

    // No units named: every handed-back unit with a lane.
    const queued = yield* run.probe(root, ORCHESTRATE, { action: "land" })
    expect(queued.error).toBe(false)
    const batch = batchIn(queued.text)
    const units = [
      { unit: "u1", round: 1, head: requestHeadFor("u1", 1), run: Option.some("repository") },
      { unit: "u2", round: 1, head: requestHeadFor("u2", 1), run: Option.some("repository") },
    ]
    expect(batchUnitsOf(briefOf(run, batch))).toEqual(units)

    // The restarted plugin runs it, with no call of the new root.
    yield* run.world.restart
    const next = yield* run.world.session(WORK)
    yield* recorded(run, batch)
    expect([run.logs.get("u1"), run.logs.get("u2")]).toEqual([{ state: "merged", round: 1 }, { state: "merged", round: 1 }])
    expect(batchUnitsOf(briefOf(run, batch))).toEqual(units)
    expect(headsOf(briefOf(run, batch))).toEqual(Result.succeed({ dotfiles: run.memory.main.line().at(-1)?.sha ?? "", fork: FORK_HEAD }))
    const after = yield* run.probe(next, ORCHESTRATE, { action: "status" })
    expect(after.text).not.toContain("batch-")
  }),
)
