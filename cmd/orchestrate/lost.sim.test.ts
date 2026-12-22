// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// Finished work that never reached main, as `orchestrate status` says it on the simulated host (orch-tools-world.ts:
// the real orchestrate, rift and status plugins on their memory layers; git's answers in memory/work-git.ts). A unit
// handed back ready whose head is not on main is named first once it is past the threshold, never before, and no longer
// once its log ends it (`dropped`); a lane holding commits not on main that nobody is on is named in the lane-first list
// with its age, commits, subject and session, and leaves it while a process works in it.
import { OnMain } from "@dotfiles/opencode-orchestrate/lost"
import { LOST } from "@dotfiles/opencode-orchestrate/lost-now"
import * as MemoryRifts from "@dotfiles/opencode-work/memory/rifts"
import { Effect, Fiber, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, HAND_BACK, putDoc, requestHeadFor, WORK } from "./orch-tools-world.ts"
import { requestName } from "@dotfiles/opencode-orchestrate/run-docs"

const { seeded } = simulationRunner("cmd/orchestrate/lost.sim.test.ts")

const ORCHESTRATE = "orchestrate"
const READY = requestName(1)
const HOUR = 3_600_000
const LANE = "/scratch/.work/work/billing"
const ORPHAN = "/scratch/.work/work/orphan"

seeded("LOST1: a ready hand-back not on main is named first past the threshold and not after its log drops it; an orphan lane is named until a process works in it", ({ expect, seed }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const root = yield* run.world.session(WORK)
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "billing", purpose: "Bill each seat once" })
    expect(laned.error).toBe(false)
    const head = requestHeadFor("billing", 1)
    putDoc(run, "billing", requestName(1), `Head: ${head}\n`)
    run.workGit.heads.set(head, { onMain: OnMain.cases.Absent.make({ missing: [head], own: [head], subject: "bill each seat once" }), at: Option.some(run.world.now()) })
    yield* run.probe(root, "subagent", { agent: "implementor", step: { run: "repository", unit: "billing", round: 1 }, description: `(lane: ${LANE})`, prompt: `${HAND_BACK} implementor billing r1: ready ${READY}`, background: true })
    yield* run.world.until(run.settled, 60_000)
    yield* run.world.until(() => Option.exists(Option.fromUndefinedOr(run.logs.get("billing")), (log) => log.state === "verify"), 30_000)
    // Fresh: within the threshold, nothing is said.
    const fresh = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(fresh.text).not.toContain("not landed")
    // Its request seven hours old: named first as awaiting verify, with its lane and what to do.
    putDoc(run, "billing", requestName(1), `Head: ${head}\n`, run.world.now() - 7 * HOUR)
    const late = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(late.text.split("\n").slice(0, 2)).toEqual(["orchestrate: not landed (1, oldest first):", `- awaiting verify 7 h: billing ${head.slice(0, 9)} ${LANE}`])
    expect(late.text).toContain("orchestrate unit-close -run <run> -id <unit> -reason 'superseded by <hash>'")
    // A lane with commits not on main, still two days, no session in it: the lane-first list names it.
    const orphan = { ...MemoryRifts.clean(ORPHAN, "feat/orphan"), head: "0fa0fa0fa" }
    run.memory.rifts.rifts.set(ORPHAN, orphan)
    run.workGit.heads.set("0fa0fa0fa", { onMain: OnMain.cases.Absent.make({ missing: ["0fa0fa0fa", "0fb"], own: ["0fa0fa0fa", "0fb"], subject: "orphan work" }), at: Option.some(run.world.now() - 48 * HOUR) })
    const lanes = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(lanes.text).toContain(`orchestrate: committed work not on main, nobody on it (1, oldest first):\n- ${ORPHAN} · 2 d · 2 commits · orphan work · no session known`)
    // The unit's log ends it, and a process works in the orphan lane: neither is named.
    run.closed.add("billing")
    run.workGit.held.add(ORPHAN)
    const after = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    expect(after.text).not.toContain("not landed")
    expect(after.text).not.toContain("nobody on it")
  }),
)

seeded("LOST2: the queue check's RPC answers an orchestrator status's own lost lines, keyed by lane, and any root the commits its queue names that are due", ({ expect, seed }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { unitsAnswer: true })
    const root = yield* run.world.session(WORK)
    const other = yield* run.world.session(WORK)
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "billing", purpose: "Bill each seat once" })
    expect(laned.error).toBe(false)
    yield* run.probe(root, "subagent", { agent: "implementor", step: { run: "repository", unit: "billing", round: 1 }, description: `(lane: ${LANE})`, prompt: `${HAND_BACK} implementor billing r1: ready ${READY}`, background: true })
    yield* run.world.until(run.settled, 60_000)
    run.memory.rifts.rifts.set(ORPHAN, { ...MemoryRifts.clean(ORPHAN, "feat/orphan"), head: "0fa0fa0fa" })
    run.workGit.heads.set("0fa0fa0fa", { onMain: OnMain.cases.Absent.make({ missing: ["0fa0fa0fa", "0fb"], own: ["0fa0fa0fa", "0fb"], subject: "orphan work" }), at: Option.some(run.world.now() - 48 * HOUR) })
    const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    // The call as the queue plugin makes it, on a fiber of the world, run until it answers (the rift plugin answers it over its own RPC).
    const lost = (sessionID: string) =>
      Effect.gen(function* () {
        const fiber = run.world.runtime.fork(run.world.clientRpc(LOST.id, "lost", { sessionID, hashes: ["0fa0fa0fa", "c0ffee1"] }))
        yield* run.world.until(() => Option.isSome(Option.fromNullishOr(fiber.pollUnsafe())), 60_000)
        return yield* Fiber.join(fiber)
      })
    const told = yield* lost(root)
    const why = "not on main: 2 commits not there, committed 2 d ago; land it, or mark it superseded or dropped"
    expect(told).toEqual({ lines: status.text.split("\n").slice(0, 3), keys: [ORPHAN], hashes: [{ hash: "0fa0fa0fa", why }], complete: true, covers: { location: "/scratch/work" } })
    // A root that started no unit's step hears of no lane: only of the commits its own queue names.
    expect(yield* lost(other)).toEqual({ lines: [], keys: [], hashes: [{ hash: "0fa0fa0fa", why }], complete: true, covers: { location: "/scratch/work" } })
  }),
)

seeded("LOST3: the queue plugin's staleness check tells the orchestrator of the orphan lane and the item naming its commit, through orchestrate's RPC", ({ expect, seed }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { unitsAnswer: true })
    yield* run.world.load(Plugins.queue(), { directory: WORK })
    const root = yield* run.world.session(WORK)
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "billing", purpose: "Bill each seat once" })
    yield* run.probe(root, "subagent", { agent: "implementor", step: { run: "repository", unit: "billing", round: 1 }, description: `(lane: ${LANE})`, prompt: `${HAND_BACK} implementor billing r1: ready ${READY}`, background: true })
    yield* run.world.until(run.settled, 60_000)
    run.memory.rifts.rifts.set(ORPHAN, { ...MemoryRifts.clean(ORPHAN, "feat/orphan"), head: "0fa0fa0fa" })
    run.workGit.heads.set("0fa0fa0fa", { onMain: OnMain.cases.Absent.make({ missing: ["0fa0fa0fa", "0fb"], own: ["0fa0fa0fa", "0fb"], subject: "orphan work" }), at: Option.some(run.world.now() - 48 * HOUR) })
    yield* run.probe(root, "queue", { set: [{ id: "orphan", text: "land the orphan work", state: "next", commits: ["0fa0fa0fa"] }] })
    const noted = () =>
      run.world
        .messages(root)
        .filter((message): message is Extract<typeof message, { readonly type: "synthetic" }> => message.type === "synthetic")
        .map((message) => message.text)
        .filter((text) => text.startsWith("Queue check"))
    yield* run.world.until(() => noted().length > 0, HOUR)
    const note = noted().join("\n")
    expect(note).toContain("- orphan [next]: land the orphan work (it names commit 0fa0fa0fa, not on main: 2 commits not there, committed 2 d ago")
    expect(note).toContain(`orchestrate: committed work not on main, nobody on it (1, oldest first):\n- ${ORPHAN} · 2 d · 2 commits · orphan work · no session known`)
  }),
)
