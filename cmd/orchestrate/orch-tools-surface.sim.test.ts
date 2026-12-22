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
// Split with orch-tools.sim.test.ts so each file keeps its CPU budget.
import { WORK_DESCRIPTION } from "@dotfiles/opencode-work/tool"
import { Array as Arr, Effect, Option } from "effect"
import { nearest } from "../../mods/tool-names/near-miss.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { boot, FINDINGS, HAND_BACK, implement, ORCHESTRATE, PLAIN, startsOf, verifyAndAccept, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orch-tools-surface.sim.test.ts")

/** What a subagent's land is answered (tools.ts `parentRefusal`): merge and push are the root's. */
const PARENT_LAND = "orchestrate: land is the root's: a subagent never lanes, lands or verifies."

/** Friday 30 October 2026, 19:00 in Knowlton (EDT): after sunset, in the Sabbath. */
const FRIDAY_EVENING = "2026-10-30T23:00:00Z"
/** A Codex model, the only one the host offers. */
const SOL: World.CatalogModel = { providerID: "openai", id: "gpt-6.1-sol", modelID: "gpt-6.1-sol", limit: { context: 400_000 }, cost: [], family: "gpt-sol", variants: [{ id: "high" }] }

seeded("A4: the harm rules still refuse: a subagent's land, an implementor on Codex, a start over the Sabbath", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    const child = yield* run.world.session(WORK, { parentID: root })
    const childLand = yield* run.probe(child, ORCHESTRATE, { action: "land", units: ["a"] })
    expect([childLand.error, childLand.text]).toEqual([true, expect.stringContaining(PARENT_LAND)])
    // Lanes are the root's at any depth: a subagent's subagent, three below, is refused the same.
    const grandchild = yield* run.world.session(WORK, { parentID: yield* run.world.session(WORK, { parentID: child }) })
    const deepLand = yield* run.probe(grandchild, ORCHESTRATE, { action: "land", units: ["a"] })
    expect([deepLand.error, deepLand.text]).toEqual([true, expect.stringContaining(PARENT_LAND)])
    expect(startsOf(run)).toBe(0)

    const codex = yield* boot(seed, true, { models: [SOL] })
    const onSol = yield* codex.world.session(WORK, { model: { providerID: SOL.providerID, id: SOL.id } })
    const implementor = yield* codex.probe(onSol, "subagent", { agent: "implementor", step: { run: "repository", unit: "a", round: 1 }, description: "a", prompt: "Build it.", background: true })
    expect([implementor.error, implementor.text]).toEqual([true, expect.stringContaining("an implementor that names no model never runs on Codex")])

    const sabbath = yield* boot(seed, true, { now: FRIDAY_EVENING })
    const resting = yield* sabbath.world.session(WORK)
    const held = yield* sabbath.probe(resting, "subagent", { agent: "implementor", step: { run: "repository", unit: "a", round: 1 }, description: "a", prompt: "Build it.", background: true })
    expect([held.error, held.text]).toEqual([true, expect.stringMatching(/It is the Sabbath; agent work resumes at Oct 31, 2026, 5:\d{2}:\d{2} PM EDT/)])
  }),
)

seeded("A5: no ledger is kept and old options load: no shell hook writes a drops journal, and a config naming ledger, cadence, guard and drops starts", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    // The orchestrate plugin hooks no shell: no `ORCHESTRATE_DROPS` for log.ts, no journal it reads back.
    expect(run.world.hooked(World.SHELL_CREATE)).toBe(0)
    // A config an older install wrote still loads, and the tool answers.
    const old = yield* boot(seed, false)
    yield* old.world.load(Plugins.orchestrate(), {
      directory: WORK,
      options: {
        now: "2026-11-04T15:00:00Z",
        ledger: "/nonexistent/loop-probe-x/ledger.jsonl",
        drops: "/nonexistent/loop-probe-x/drops.jsonl",
        cadence: { ready: 3, waitMs: 1_800_000 },
        guard: "refuse",
      },
    })
    const root = yield* old.world.session(WORK)
    const status = yield* old.probe(root, ORCHESTRATE, { action: "status" })
    expect(status.error).toBe(false)
  }),
)

seeded("A6: publishing the fleet target happens at land, not at the verifier verdict; changes and non-verifiers publish nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    const start = (agent: string, unit: string, line: string) =>
      run.probe(root, "subagent", { agent, step: { run: "repository", unit, round: 1 }, description: unit, prompt: `${HAND_BACK} ${line}`, background: true }).pipe(Effect.andThen(run.world.until(run.settled, 60_000)))
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    yield* implement(run, root, "a", 1, "a", "ready")
    yield* verifyAndAccept(run, root, ["a"])
    yield* start("verifier", "batch-1", `verifier batch-1 r1: accepted ${FINDINGS}`)
    // Verdict alone never publishes the fleet target.
    expect(run.fleet).toEqual([])
    const verifier = Option.getOrElse(Option.map(Arr.last(run.children(root)), (session) => session.id), () => "")
    for (const _ of [1, 2]) {
      yield* run.world.prompt(verifier, "Anything else?")
      yield* run.world.until(run.settled, 60_000)
    }
    expect(run.fleet).toEqual([])
    // Landing publishes the fleet target once, at the pushed commit.
    const landed = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["a"] })
    expect(landed.error).toBe(false)
    expect(run.fleet.length).toBe(1)
    expect(run.fleet[0]?.dotfiles).toMatch(/^[0-9a-f]{40}$/)
    yield* start("verifier", "batch-2", `verifier batch-2 r1: changes ${FINDINGS}`)
    yield* start("implementor", "b", `verifier batch-3 r1: accepted ${FINDINGS}`)
    expect(run.fleet.length).toBe(1)
  }),
)

// ── The work tool's description, and the tool's name ──

seeded("the work tool points a run's root at orchestrate and still tells a plain session create, list, remove and land", ({ expect }) =>
  Effect.sync(() => {
    expect(WORK_DESCRIPTION).toContain("A root session that runs orchestrate units makes and lands its units' workspaces with the orchestrate tool's lane and land")
    for (const action of ["create", "list", "remove", "land"]) expect(WORK_DESCRIPTION).toContain(`${action} ({ action: "${action}"`)
  }),
)

seeded("no registered tool is one edit from orchestrate", ({ expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(1, true)
    const root = yield* run.world.session(WORK)
    yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(run.offered).toContain(ORCHESTRATE)
    const names = run.offered.filter((name) => name !== ORCHESTRATE)
    expect(names).toContain("work")
    expect(names).not.toContain("rift")
    expect(nearest(ORCHESTRATE, names)).toBeUndefined()
    for (const name of names) expect(nearest(name, [ORCHESTRATE])).toBeUndefined()
  }),
)

// The plain warm source runs no units: its root's status says so.
seeded("a root of another warm source runs no units", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const plain = yield* run.world.session(PLAIN)
    const status = yield* run.probe(plain, ORCHESTRATE, { action: "status" })
    expect(status.text).toBe(`orchestrate: no run of this repository holds a unit; orchestrate({ action: "lane", unit: "<unit>" }) starts one.`)
  }),
)
