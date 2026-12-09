// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// pool-move-compact-midturn.sim.test.ts's world with the old login held by a 429 between a turn's two steps, on
// untiered Opus (where a model summary read uncached on the new login costs more than the move): a session whose
// checkpoint is the view of its log (orchestrate's `checkpoint` option, answered over its rpc by the stand-in in
// pool-move-compact.fixture.ts) compacts with no model request, and one whose way no plugin answers moves as before.
// Its own file so each keeps its CPU budget (the shared setup: pool-move-compact-midturn.fixture.ts).
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { FLAT, run, sequence, completed } from "./pool-move-compact-midturn.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact-midturn-derived.sim.test.ts")

seeded("inside a turn, a 429 holds the login: a 211k-token session whose checkpoint is the view of its log compacts with no request on either login, and the next step goes small", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "429", prices: FLAT, checkpoint: "derived" })
    expect(billed.filter((request) => request.kind === "compaction")).toEqual([])
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["refused", "first", false],
      ["turn", "second", true],
    ])
    expect(billed[2]?.prompt).toBeLessThan(50_000)
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)

seeded("inside a turn, a 429 holds the login: with no way read (no orchestrate plugin) a 211k-token session prices a model summary, as before, and just moves (untiered)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed } = yield* run(seed, { size: 211_000, between: "429", prices: FLAT })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["refused", "first", false],
      ["turn", "second", false],
    ])
  }),
)
