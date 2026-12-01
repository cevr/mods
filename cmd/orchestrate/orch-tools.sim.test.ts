// @reads all
// @reads-reason computed read at mods/guard/filesystem/repo-roots.ts: return yield* Effect.tryPromise({ try: () => stat(join(path, ".git")), catch: (cause) => cause
// The `orchestrate` tool on the simulated host (orch-tools-world.ts): the real orchestrate, rift and status plugins
// on their memory layers, at 20 seeds. The plugin keeps no state of a run: every answer is read from the units' logs
// (the status script's tables) and the Rift list at the call.
//
// - A1, model-based, is in orch-tools-model.sim.test.ts, a file of its own for its own CPU budget.
// - B3's changes-verdict half, and A2 to A6: a restart and a new root lose nothing, a land of a unit that is not ready
//   warns and lands, the harm rules still refuse, no ledger is kept and old options load, and a verdict publishes the
//   fleet target once.
// - The rift tool's description, and the tool's name against the registry's.
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import * as MemoryRifts from "@dotfiles/opencode-work/memory/rifts"
import { RIFT_DESCRIPTION } from "@dotfiles/opencode-work/rift"
import { Array as Arr, Effect, Match, Option } from "effect"
import { nearest } from "../../mods/tool-names/near-miss.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import {
  boot,
  FINDINGS,
  HAND_BACK,
  implement,
  mergedSince,
  ORCHESTRATE,
  PLAIN,
  requestHeadFor,
  RUN_DIR,
  shaFor,
  stampOf,
  startsOf,
  suffixOf,
  verifyAndAccept,
  WORK,
} from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orch-tools.sim.test.ts")

/** What a subagent's land is answered (tools.ts `parentRefusal`): merge and push are the root's. */
const PARENT_LAND = "orchestrate: land is the root's: a subagent never lanes, lands or verifies."


// ── Acceptance law: verify before land (implement → verify → land) ──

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
  }),
)

// ── B3: changes verdict refuses land until a newer verified round is accepted ──

seeded("B3: a land of a unit with an open changes verdict is refused; once round 2 is verified and accepted, it lands", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    yield* implement(run, root, "a", 1, "implementor a r1", "ready")
    yield* verifyAndAccept(run, root, ["a"])
    const findings = `${RUN_DIR}/a/round-1-findings.md`
    run.files.set(findings, { text: `verifier batch-1 r1: changes ${findings}\n`, at: stampOf(run) })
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
    expect(startsOf(run)).toBe(0)

    const codex = yield* boot(seed, true, { models: [SOL] })
    const onSol = yield* codex.world.session(WORK, { model: { providerID: SOL.providerID, id: SOL.id } })
    const implementor = yield* codex.probe(onSol, "subagent", { agent: "implementor", description: "implementor a r1", prompt: "Build it.", background: true })
    expect([implementor.error, implementor.text]).toEqual([true, expect.stringContaining("an implementor that names no model never runs on Codex")])

    const sabbath = yield* boot(seed, true, { now: FRIDAY_EVENING })
    const resting = yield* sabbath.world.session(WORK)
    const held = yield* sabbath.probe(resting, "subagent", { agent: "implementor", description: "implementor a r1", prompt: "Build it.", background: true })
    expect([held.error, held.text]).toEqual([true, expect.stringMatching(/It is the Sabbath; agent work resumes at Oct 31, 2026, 6:\d{2}:\d{2} PM EDT/)])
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
    const start = (agent: string, description: string, line: string) =>
      run.probe(root, "subagent", { agent, description, prompt: `${HAND_BACK} ${line}`, background: true }).pipe(Effect.andThen(run.world.until(run.settled, 60_000)))
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "a" })
    yield* implement(run, root, "a", 1, "implementor a r1", "ready")
    yield* verifyAndAccept(run, root, ["a"])
    yield* start("verifier", "verifier batch-1 r1", `verifier batch-1 r1: accepted ${FINDINGS}`)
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
    yield* start("verifier", "verifier batch-2 r1", `verifier batch-2 r1: changes ${FINDINGS}`)
    yield* start("implementor", "implementor b r1", `verifier batch-3 r1: accepted ${FINDINGS}`)
    expect(run.fleet.length).toBe(1)
  }),
)

// ── The rift tool's description, and the tool's name ──

seeded("the rift tool points a run's root at orchestrate and still tells a plain session create, list, remove and land", ({ expect }) =>
  Effect.sync(() => {
    expect(RIFT_DESCRIPTION).toContain("A root session that runs orchestrate units makes and lands its units' Rifts with the orchestrate tool's lane and land")
    for (const action of ["create", "list", "remove", "land"]) expect(RIFT_DESCRIPTION).toContain(`${action} ({ action: "${action}"`)
  }),
)

seeded("no registered tool is one edit from orchestrate", ({ expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(1, true)
    const root = yield* run.world.session(WORK)
    yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(run.offered).toContain(ORCHESTRATE)
    const names = run.offered.filter((name) => name !== ORCHESTRATE)
    expect(names).toContain("rift")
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
