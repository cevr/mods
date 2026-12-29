// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A host that has a box for every run (`queue: false`), on the simulated host (orch-tools-world.ts): each land is a batch at once,
// whose run waits for no window and no other run, in an integration workspace of its own. The other half of
// merge-queue.sim.test.ts, whose laws are the constrained host's.
import { Deferred, Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { batchIn, boot, handBack, ORCHESTRATE, recorded, recordOf, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/queue-false.sim.test.ts")

seeded("without a queue a land runs at once, beside the run before it, each in a workspace of its own", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { queue: false })
    const root = yield* run.world.session(WORK)
    for (const unit of ["u1", "u2"]) {
      yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
      yield* handBack(run, root, unit)
    }
    const gate = yield* Deferred.make<void>()
    run.memory.landing.checkHold.gate = Deferred.await(gate)
    // The world's landing has one integration workspace's head; here each has its own.
    for (const n of [1, 2]) run.memory.landing.heads.set(`/scratch/.work/work/integrate-batch-${n}`, String(n).repeat(40))
    const land = (unit: string) => run.probe(root, ORCHESTRATE, { action: "land", units: [unit] })
    const kinds = (kind: string) => run.memory.landing.steps.filter((step) => step.startsWith(`${kind} `))
    const [first, second] = [batchIn((yield* land("u1")).text), batchIn((yield* land("u2")).text)]
    // Far less than the queue's window: both runs are in their checks, neither waiting for the other.
    yield* run.world.until(() => kinds("gate").length === 2, 10_000, 1_000)
    expect(first.id).not.toBe(second.id)
    expect(kinds("start").map((step) => step.split(" ")[1]?.split("/").at(-1))).toEqual([`integrate-${first.id}`, `integrate-${second.id}`])
    expect(kinds("push")).toEqual([])
    yield* Deferred.succeed(gate, void 0)
    for (const batch of [first, second]) yield* recorded(run, batch)
    expect([first, second].map((batch) => recordOf(run, batch).split("\n")[0])).toEqual(["Verdict: accepted", "Verdict: accepted"])
    expect([kinds("push").length, run.logs.get("u1")?.state, run.logs.get("u2")?.state]).toEqual([2, "merged", "merged"])
  }),
)
