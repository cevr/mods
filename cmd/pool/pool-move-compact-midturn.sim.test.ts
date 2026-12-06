// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A session the pool moves to another login inside a turn compacts first when
// that is worth it, on the simulated host with the fork's runner Steps
// (`sendRefusal`): idle compaction's `experimental.model.resolve` hook sets
// `compact` on the Step, and the host compacts before the Step's request and
// routes it again (the fork's runner/llm.ts, b40b19ce). Two made-up Anthropic
// logins, the Anthropic auth plugin, the pool and idle compaction, against a
// scripted Anthropic that bills the conversation's size (211k or 20k tokens)
// unless the request carries the summary, and reads the prefix from cache only
// on the login that last served it. A turn is two steps: a shell call, then the
// answer. Between them the first login's five-hour window reaches the pace's
// hold line (a subagent's work moves while the login still serves one
// request), or the second step's request is refused with a plan-limit 429 (the
// login is held: the summary is read uncached on the new one, which pays at
// 211k only on the catalog's tier above 200k).
// Split with pool-move-compact-midturn-edges.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-move-compact-midturn.fixture.ts).
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { OPUS, FLAT, run, sequence, completed } from "./pool-move-compact-midturn.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact-midturn.sim.test.ts")

const TIERED: World.CatalogModel["cost"] = [OPUS, { tier: { size: 200_000 }, input: 8, output: 30, cache: { read: 0.4, write: 10 } }]

seeded("inside a turn, a 211k-token session the pace moves compacts first on the warm login, and the next step goes small to the new one", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "pace", prices: FLAT })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["compaction", "first", false],
      ["turn", "second", true],
    ])
    // The summary read the conversation from the first login's cache; the moved step is small.
    expect(billed[1]?.read).toBe(210_000)
    expect(billed[2]?.prompt).toBeLessThan(50_000)
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
    expect(transcript.filter((message) => message.type === "compaction")).toMatchObject([{ status: "completed", reason: "auto" }])
  }),
)

seeded("inside a turn, a 429 holds the login: a 211k-token session compacts first on the new login where that pays (tiered)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "429", prices: TIERED })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["refused", "first", false],
      ["compaction", "second", false],
      ["turn", "second", true],
    ])
    expect(billed[2]?.read).toBe(0)
    expect(billed[3]?.prompt).toBeLessThan(50_000)
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)

seeded("inside a turn, a 20k-token session just moves", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 20_000, between: "pace", prices: FLAT })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["turn", "second", false],
    ])
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)
