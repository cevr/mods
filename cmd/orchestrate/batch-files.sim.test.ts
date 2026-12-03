// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Candidate verify batch files on the simulated host (orch-tools-world.ts): verify builds a candidate checkout from
// main + awaiting-verify units' lane heads, writes the batch file recording Base, Head, Heads and each unit's lane
// head, survives restarts, and land leaves no post-land verify prompt or cadence warning.
import { headsOf } from "@dotfiles/opencode-orchestrate/fleet"
import { batchUnitsOf } from "@dotfiles/opencode-orchestrate/tools"
import { Effect, Option, Result } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, FORK_HEAD, implement, ORCHESTRATE, requestHeadFor, verifyAndAccept, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/batch-files.sim.test.ts")

seeded("candidate verify merges main + awaiting-verify units, writes batch file with Heads and per-unit heads, and survives restarts", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { merges: 6 })
    const root = yield* run.world.session(WORK)
    for (const unit of ["u1", "u2"]) {
      yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
      yield* implement(run, root, unit, 1, `implementor ${unit} r1`, "ready")
    }
    const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(status.text).toContain('next: orchestrate({ action: "verify", units: ["u1", "u2"] })')
    expect(status.text).not.toContain("since the last verify")

    // Default verify (no units named) picks all awaiting-verify units with a lane.
    const verified = yield* run.probe(root, ORCHESTRATE, { action: "verify" })
    expect(verified.error).toBe(false)
    const batchPath = Option.getOrElse(Option.fromNullishOr(/Batch file written: (\S+\.md)\./.exec(verified.text)?.[1]), () => "")
    expect(batchPath).not.toBe("")
    const text = run.files.get(batchPath)?.text ?? ""
    const h1 = requestHeadFor("u1", 1)
    const h2 = requestHeadFor("u2", 1)
    expect(batchUnitsOf(text)).toEqual([
      { unit: "u1", round: 1, head: h1 },
      { unit: "u2", round: 1, head: h2 },
    ])
    const candHead = run.candidateMerges[0]?.head ?? ""
    expect(headsOf(text)).toEqual(Result.succeed({ dotfiles: candHead, fork: FORK_HEAD }))

    // Deliver accepted verdict, restart, and land both units with no post-land verify prompt or cadence warning.
    const findingsPath = batchPath.replace(/\.md$/, "-findings.md")
    run.files.set(findingsPath, {
      text: `verifier cand r1: accepted ${findingsPath}\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n| u1 | r1 | accepted |\n| u2 | r1 | accepted |\n`,
      at: run.world.now() + 1000,
    })
    yield* run.world.restart
    const next = yield* run.world.session(WORK)
    const landed = yield* run.probe(next, ORCHESTRATE, { action: "land" })
    expect(landed.error).toBe(false)
    expect(landed.text).not.toContain("since the last verify")
    expect(landed.text).not.toContain("orchestrate: next:")
    expect(run.logs.get("u1")).toEqual({ state: "merged", round: 1 })
    expect(run.logs.get("u2")).toEqual({ state: "merged", round: 1 })
  }),
)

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
