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
// Split with pool-move-compact.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-move-compact.fixture.ts).
import { Effect, Schema } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { MODEL, FLAT, type Billed, run, sequence } from "./pool-move-compact.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact-edges.sim.test.ts")

const POOL = "dotfiles-opencode.pool"
const compactions = (billed: ReadonlyArray<Billed>) => billed.filter((request) => request.kind === "compaction")
const decodeMove = Schema.decodeUnknownSync(Schema.Struct({ moving: Schema.Boolean }))

seeded("a 20k-token session the pool moves just moves: no compaction", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third } = yield* run(seed, { size: 20_000, window: 0.95, subagent: true, prices: FLAT })
    expect(sequence(third)).toEqual([["turn", "second", false]])
  }),
)

seeded("a compaction that fails leaves the turn to go on the new login uncompacted, after one attempt", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, transcript } = yield* run(seed, { size: 211_000, window: 0.95, subagent: true, prices: FLAT, failCompaction: true })
    expect(sequence(third)).toEqual([
      ["compaction", "first", false],
      ["turn", "second", false],
    ])
    expect(third[1]?.prompt).toBe(211_000)
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
  }),
)

seeded("no move: the session stays on its login and nothing compacts", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, billed, third, session } = yield* run(seed, { size: 211_000, window: 0.1, subagent: true, prices: FLAT })
    expect(compactions(billed)).toEqual([])
    expect(sequence(third)).toEqual([["turn", "first", false]])
    expect(decodeMove(yield* world.rpc(POOL, "move", { sessionID: session, providerID: "anthropic", model: MODEL.id }))).toEqual({ moving: false })
  }),
)
