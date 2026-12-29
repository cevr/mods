// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The order of a unit on the simulated host (orch-tools-world.ts): lane → implement → land, where a land is one run that
// verifies before it pushes. A file of its own for its own CPU budget.
//
// 1. An implementor's hand-back moves its unit to verify, where status names the land.
// 2. A land of a unit nobody handed back is refused, naming the state it is in, and merges nothing.
// 3. A land's batch records each unit's lane head on the ledger; its run checks main merged with it before any push.
// 4. A red line pushes nothing: the unit goes back to implement at the next round, and a land refuses it until its next hand-back.
// 5. A green run pushes the very commit its lines ran on, logs merged and publishes the fleet target once.
// 6. A planner gets no lane, no log and no land.
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { Effect, Match } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { batchIn, boot, briefOf, handBack, HAND_BACK, implement, landed, ORCHESTRATE, redLines, requestHeadFor, suffixOf, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/verify-before-land.sim.test.ts")

seeded("acceptance law: lane → implement → land (its run verifies before it pushes, a red line returns to implement, planner outside)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    const steps = () => run.memory.landing.steps

    // 1. The hand-back moves u to verify, and status names the one call.
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "u" })
    expect(laned.error).toBe(false)
    yield* implement(run, root, "u", 1, laneNote(suffixOf(laned.text)), "none")

    // 2. Not handed back yet: refused by its state, and nothing starts.
    const early = yield* landed(run, root, ["u"])
    expect([early.error, early.text]).toEqual([true, expect.stringContaining("u is implement, not handed back")])
    expect(steps()).toEqual([])

    yield* handBack(run, root, "u")
    expect(run.logs.get("u")).toEqual({ state: "verify", round: 1 })
    const st1 = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(st1.text).toContain('next: orchestrate({ action: "land" }) (handed back: u).')

    // 3 and 4. A red line: the batch's brief holds u at its head, nothing is pushed, and u is implement r2.
    const green = redLines(run, "red gate: src/x.ts\n")
    const first = yield* landed(run, root)
    expect(first.error).toBe(false)
    const batch1 = batchIn(first.text)
    expect(briefOf(run, batch1)).toContain(`u r1: head ${requestHeadFor("u", 1)}`)
    expect(first.merged).toEqual(["feat/u"])
    expect(steps().filter((step) => step.startsWith("push "))).toEqual([])
    expect(run.logs.get("u")).toEqual({ state: "implement", round: 2 })
    expect(run.fleet).toEqual([])
    const held = yield* landed(run, root, ["u"])
    expect([held.error, held.merged]).toEqual([true, []])
    green()

    // 5. Round 2 is green: checked, then pushed, the pushed commit the one the brief names, published once.
    yield* handBack(run, root, "u", 2)
    const from = steps().length
    const second = yield* landed(run, root, ["u"])
    expect([second.error, second.merged]).toEqual([false, ["feat/u"]])
    const kinds = steps().slice(from).map((step) => step.split(" ")[0])
    expect(kinds.indexOf("gate")).toBeGreaterThan(-1)
    expect(kinds.lastIndexOf("gate")).toBeLessThan(kinds.indexOf("push"))
    expect(kinds.filter((kind) => kind === "push")).toHaveLength(1)
    expect(run.logs.get("u")).toEqual({ state: "merged", round: 2 })
    const batch2 = batchIn(second.text)
    expect(batch2.id).not.toBe(batch1.id)
    const brief = briefOf(run, batch2)
    expect(brief).toContain(`u r2: head ${requestHeadFor("u", 2)}`)
    expect(brief).toContain(`Head: ${run.memory.main.line().at(-1)?.sha}`)
    expect(run.fleet.length).toBe(1)

    // 6. A planner (on worker or agy) makes no lane, no log entry and nothing to land.
    const riftsBefore = run.memory.rifts.rifts.size
    const plannerAgent = Match.value(seed % 2).pipe(Match.when(0, () => "worker"), Match.orElse(() => "agy"))
    yield* run.probe(root, "subagent", { agent: plannerAgent, description: "planner p r1", prompt: `${HAND_BACK} planner p r1: ready /nonexistent/loop-probe-x/plan.md`, background: true })
    yield* run.world.until(run.settled, 60_000)
    expect(run.logs.has("p")).toBe(false)
    expect(run.memory.rifts.rifts.size).toBe(riftsBefore)
    const afterPlanner = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(afterPlanner.text).toContain("no run of this repository holds a unit")
    const beforePlanner = steps().length
    const planned = yield* landed(run, root, ["p"])
    expect([planned.error, planned.text]).toEqual([true, expect.stringContaining("no workspace of the base reads as p")])
    expect(steps().length).toBe(beforePlanner)
  }),
)
