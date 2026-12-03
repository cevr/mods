// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The acceptance law of verify-before-land on the simulated host (orch-tools-world.ts): a unit moves
// lane → implement → verify → land, and land is merged. A file of its own for its own CPU budget.
//
// 1. An implementor's hand-back moves its unit to verify (an old run folder's "ready" reads as verify).
// 2. land before any verify refuses, naming verify, and merges nothing.
// 3. verify builds a candidate of main and the unit's lane head; its batch file records that head.
// 4. A verifier's changes moves the unit back to implement at the next round; land still refuses.
// 5. An accepted verdict at H2 lands only while the lane head is H2: moved to H3 it refuses; at H2 it merges,
//    pushes, logs merged and publishes the fleet target then, never at the verdict.
// 6. A planner gets no lane, no log, no verify and no land gate.
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import * as MemoryRifts from "@dotfiles/opencode-work/memory/rifts"
import { Effect, Match, Option } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, HAND_BACK, mergedSince, ORCHESTRATE, requestHeadFor, RUN_DIR, shaFor, stampOf, suffixOf, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/verify-before-land.sim.test.ts")

seeded("acceptance law: implement → verify → land (candidate verify, changes returns to implement, head mismatch refuses, planner outside machine)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)

    // 1. Lane unit u, run implementor u r1 to hand-back; state is verify (never ready), status names verify.
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "u" })
    expect(laned.error).toBe(false)
    const lanePath = suffixOf(laned.text)
    const h1 = requestHeadFor("u", 1)
    run.files.set(`${RUN_DIR}/u/round-1-request.md`, { text: `Head: ${h1}\n`, at: stampOf(run) })
    yield* run.probe(root, "subagent", {
      agent: "implementor",
      description: `implementor u r1 ${laneNote(lanePath)}`,
      prompt: `${HAND_BACK} implementor u r1: ready ${RUN_DIR}/u/round-1-request.md`,
      background: true,
    })
    yield* run.world.until(run.settled, 60_000)
    expect(run.logs.get("u")).toEqual({ state: "verify", round: 1 })
    const st1 = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(st1.error).toBe(false)
    expect(st1.text).toContain('orchestrate({ action: "verify", units: ["u"] })')

    // 1b. An old run folder whose log still says "ready" reads as verify: status names verify, land refuses (step 2),
    // verify takes it (step 3) and a changes verdict moves it on (step 4); the log is never rewritten to verify.
    run.logs.set("u", { state: "ready", round: 1 })
    const legacy = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(legacy.error).toBe(false)
    expect(legacy.text).toContain('orchestrate({ action: "verify", units: ["u"] })')
    expect(legacy.text).not.toContain('action: "land"')
    expect(run.logs.get("u")).toEqual({ state: "ready", round: 1 })

    // 2. Call land before any verify; refusal names verify and nothing merges.
    const beforeLand = run.memory.landing.steps.length
    const refused1 = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["u"] })
    expect(refused1.error).toBe(true)
    expect(refused1.text).toContain("verify")
    expect(mergedSince(run, beforeLand)).toEqual([])

    // 3. Call verify for u; verify-* checkout merges main + u's lane head H1 and batch file records u at H1.
    const v1 = yield* run.probe(root, ORCHESTRATE, { action: "verify", units: ["u"] })
    expect(v1.error).toBe(false)
    const batch1Path = Option.getOrElse(Option.fromNullishOr(/Batch file written: (\S+\.md)\./.exec(v1.text)?.[1]), () => "")
    expect(batch1Path).not.toBe("")
    const batch1Text = run.files.get(batch1Path)?.text ?? ""
    expect(batch1Text).toContain(`u r1: head ${h1}`)
    const verify1Checkout = [...run.memory.rifts.rifts.entries()].find(([path]) => path.includes("/verify-"))
    expect(verify1Checkout).toBeDefined()
    expect(run.candidateMerges.length).toBe(1)
    expect(run.candidateMerges[0]?.units).toEqual([{ unit: "u", head: h1 }])
    expect(verify1Checkout?.[1].head).toBe(run.candidateMerges[0]?.head)

    // 4. Deliver verifier changes for u; log moves to implement r2 and land still refuses.
    const findings1Path = batch1Path.replace(/\.md$/, "-findings.md")
    run.files.set(findings1Path, {
      text: `verifier batch-u r1: changes ${findings1Path}\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n| u | r1 | changes |\n`,
      at: stampOf(run),
    })
    yield* run.probe(root, "subagent", {
      agent: "verifier",
      description: "verifier batch-u r1",
      prompt: `${HAND_BACK} verifier batch-u r1: changes ${findings1Path}`,
      background: true,
    })
    yield* run.world.until(run.settled, 60_000)
    expect(run.logs.get("u")).toEqual({ state: "implement", round: 2 })
    const beforeLand2 = run.memory.landing.steps.length
    const refused2 = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["u"] })
    expect(refused2.error).toBe(true)
    expect(refused2.text).toContain("verify")
    expect(mergedSince(run, beforeLand2)).toEqual([])

    // 5. Implementor u r2 -> H2, verify at H2, deliver accepted; advance lane to H3 -> land refuses; reset to H2 -> land succeeds, pushes, logs merged.
    const h2 = requestHeadFor("u", 2)
    run.files.set(`${RUN_DIR}/u/round-2-request.md`, { text: `Head: ${h2}\n`, at: stampOf(run) })
    yield* run.probe(root, "subagent", {
      agent: "implementor",
      description: `implementor u r2 ${laneNote(lanePath)}`,
      prompt: `${HAND_BACK} implementor u r2: ready ${RUN_DIR}/u/round-2-request.md`,
      background: true,
    })
    yield* run.world.until(run.settled, 60_000)
    expect(run.logs.get("u")).toEqual({ state: "verify", round: 2 })

    const v2 = yield* run.probe(root, ORCHESTRATE, { action: "verify", units: ["u"] })
    expect(v2.error).toBe(false)
    const batch2Path = Option.getOrElse(Option.fromNullishOr(/Batch file written: (\S+\.md)\./.exec(v2.text)?.[1]), () => "")
    expect(batch2Path).not.toBe("")
    expect(batch2Path).not.toBe(batch1Path)
    expect(run.files.get(batch2Path)?.text ?? "").toContain(`u r2: head ${h2}`)

    const findings2Path = batch2Path.replace(/\.md$/, "-findings.md")
    run.files.set(findings2Path, {
      text: `verifier batch-u-2 r1: accepted ${findings2Path}\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n| u | r2 | accepted |\n`,
      at: stampOf(run),
    })
    yield* run.probe(root, "subagent", {
      agent: "verifier",
      description: "verifier batch-u-2 r1",
      prompt: `${HAND_BACK} verifier batch-u-2 r1: accepted ${findings2Path}`,
      background: true,
    })
    yield* run.world.until(run.settled, 60_000)
    // Verdict alone does not publish fleet target; publishing happens at land.
    expect(run.fleet).toEqual([])
    expect(run.logs.get("u")).toEqual({ state: "verify", round: 2 })

    // Advance u's lane to H3: head mismatch -> land refuses.
    const h3 = shaFor("u-head-h3")
    MemoryRifts.change(run.memory.rifts, lanePath, (w) => ({ ...w, head: h3 }))
    const beforeMismatch = run.memory.landing.steps.length
    const mismatch = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["u"] })
    expect(mismatch.error).toBe(true)
    expect(mismatch.text).toContain("verify")
    expect(mergedSince(run, beforeMismatch)).toEqual([])

    // Reset u's lane back to H2: land succeeds, pushes, logs merged, and publishes fleet target.
    MemoryRifts.change(run.memory.rifts, lanePath, (w) => ({ ...w, head: h2 }))
    const beforeOk = run.memory.landing.steps.length
    const landed = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["u"] })
    expect(landed.error).toBe(false)
    expect(mergedSince(run, beforeOk)).toEqual(["feat/u"])
    expect(run.logs.get("u")).toEqual({ state: "merged", round: 2 })
    // The land pushed exactly what was verified: main fast-forwarded to the batch's candidate, its Head: line.
    const candidate2 = run.candidateMerges[1]?.head ?? ""
    expect(run.files.get(batch2Path)?.text ?? "").toContain(`Head: ${candidate2}`)
    expect(run.memory.main.line().at(-1)?.sha).toBe(candidate2)
    expect(run.fleet.length).toBe(1)

    // 6. Start planner p r1 (on worker or agy): no lane, log transition, verify, or land gate is created for p.
    const riftsBefore = run.memory.rifts.rifts.size
    const plannerAgent = Match.value(seed % 2).pipe(Match.when(0, () => "worker"), Match.orElse(() => "agy"))
    yield* run.probe(root, "subagent", {
      agent: plannerAgent,
      description: "planner p r1",
      prompt: `${HAND_BACK} planner p r1: ready /nonexistent/loop-probe-x/plan.md`,
      background: true,
    })
    yield* run.world.until(run.settled, 60_000)
    expect(run.logs.has("p")).toBe(false)
    expect(run.memory.rifts.rifts.size).toBe(riftsBefore)
    // Status holds no unit (u merged, p never entered), and land or verify of p meets no gate: p has no workspace.
    const afterPlanner = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(afterPlanner.text).toContain("no run of this repository holds a unit")
    const beforePlanner = run.memory.landing.steps.length
    for (const action of ["land", "verify"] as const) {
      const answer = yield* run.probe(root, ORCHESTRATE, { action, units: ["p"] })
      expect([answer.error, answer.text]).toEqual([true, expect.stringContaining("no workspace of the base reads as p")])
    }
    expect(mergedSince(run, beforePlanner)).toEqual([])
    expect(run.candidateMerges.length).toBe(2)
  }),
)
