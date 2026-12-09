// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A session the pool is about to move to another login compacts first when
// that is worth it, on the simulated host: two made-up Anthropic logins
// OpenCode holds, the Anthropic auth plugin, the pool and idle compaction as
// the real run configures them, against a scripted Anthropic. The script is
// the provider: it bills a request the conversation's size (211k tokens, or
// 20k) unless the request carries the compaction's summary, and reads the
// prefix from cache only on the login that last served it.
//
// After a first turn on the first login, a second turn's answer reports that
// login's five-hour window: at 95% the pace leaves it out of a subagent's new
// work (a move for the pace: the login still serves one request), spent (100%)
// it holds it for every session (a move for a limit). The third turn is the
// one the pool moves to the second login.
// Split with pool-move-compact-edges.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-move-compact.fixture.ts).
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { OPUS, FLAT, run, sequence } from "./pool-move-compact.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact.sim.test.ts")

const TIERED: World.CatalogModel["cost"] = [OPUS, { tier: { size: 200_000 }, input: 8, output: 30, cache: { read: 0.4, write: 10 } }]

seeded("a 211k-token subagent the pace moves compacts first on the warm old login, and the moved turn carries the summary", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, transcript } = yield* run(seed, { size: 211_000, window: 0.95, subagent: true, prices: FLAT })
    // The compaction request went out first, on the first login, and read the conversation from its cache.
    expect(sequence(third)).toEqual([
      ["compaction", "first", false],
      ["turn", "second", true],
    ])
    expect(third[0]?.read).toBe(210_000)
    // The moved request carries the compacted context: far below 211k.
    expect(third[1]?.prompt).toBeLessThan(50_000)
    // The turn completed on the second login.
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
    expect(transcript.filter((message) => message.type === "compaction")).toMatchObject([{ status: "completed", reason: "auto" }])
  }),
)

seeded("a 211k-token root whose login is spent compacts first on the new login when that pays (the catalog's tier above 200k)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, transcript } = yield* run(seed, { size: 211_000, window: 1, subagent: false, prices: TIERED })
    // The first login is held: the summary request reads the conversation uncached on the second.
    expect(sequence(third)).toEqual([
      ["compaction", "second", false],
      ["turn", "second", true],
    ])
    expect(third[0]?.read).toBe(0)
    expect(third[1]?.prompt).toBeLessThan(50_000)
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
  }),
)

seeded("a 211k-token root whose login is spent just moves where compacting uncached costs more (untiered Opus)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third } = yield* run(seed, { size: 211_000, window: 1, subagent: false, prices: FLAT })
    expect(sequence(third)).toEqual([["turn", "second", false]])
  }),
)

seeded("a 211k-token root whose login is spent, its checkpoint the view of its log: no request for the compaction on either login, and the moved turn goes small", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, transcript } = yield* run(seed, { size: 211_000, window: 1, subagent: false, prices: FLAT, checkpoint: "derived" })
    // No compaction request reached the provider: the checkpoint was written with no model call.
    expect(third.filter((request) => request.kind === "compaction")).toEqual([])
    expect(sequence(third)).toEqual([["turn", "second", true]])
    // The moved turn's first request carries the checkpoint, not the 211k conversation.
    expect(third[0]?.prompt).toBeLessThan(50_000)
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
    expect(transcript.filter((message) => message.type === "compaction")).toMatchObject([{ status: "completed", reason: "auto" }])
  }),
)

seeded("a 211k-token subagent the pace moves, its checkpoint the view of its log: compacted with no request on the old login, the moved turn small", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third } = yield* run(seed, { size: 211_000, window: 0.95, subagent: true, prices: FLAT, checkpoint: "derived" })
    expect(sequence(third)).toEqual([["turn", "second", true]])
    expect(third[0]?.prompt).toBeLessThan(50_000)
  }),
)
