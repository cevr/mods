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
// Split with pool-move-compact-midturn.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-move-compact-midturn.fixture.ts).
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { FLAT, run, sequence, completed } from "./pool-move-compact-midturn.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact-midturn-edges.sim.test.ts")

seeded("a compaction asked for inside a turn that fails leaves the step to go uncompacted, once", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "pace", prices: FLAT, failCompaction: true })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["compaction", "first", false],
      ["turn", "second", false],
    ])
    expect(billed[2]?.prompt).toBe(211_000)
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)

seeded("no move inside a turn: no compaction, both steps on the first login", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "none", prices: FLAT })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["turn", "first", false],
    ])
    expect(completed(transcript, "first")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on first" } })
  }),
)

seeded("a move the wake compacted for at the turn's start compacts nothing again inside the turn", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "none", prices: FLAT, beforeTurn: true })
    expect(sequence(billed)).toEqual([
      ["compaction", "first", false],
      ["turn", "second", true],
      ["turn", "second", true],
    ])
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)
