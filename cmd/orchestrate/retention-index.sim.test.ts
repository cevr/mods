// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The retention index on the simulated host (orch-tools-world.ts: the real orchestrate plugin on its memory layers),
// model-based: after any sequence of record changes, from any of the location's roots, the location's entry in the
// host's plugin storage names exactly the sessions whose `lost` answer (what the queue check and retention read
// before the index) holds a key, and those whose answer did not read whole. The model is `lost` itself, asked of
// every root over the RPC: the index cannot say other than it.
import { LOST } from "@dotfiles/opencode-orchestrate/lost-now"
import * as RetentionIndex from "@dotfiles/opencode-orchestrate/retention-index"
import { Boolean as Bool, Effect, Fiber, Option, Schema } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, HAND_BACK, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/retention-index.sim.test.ts")

const PLUGIN = "dotfiles-opencode.orchestrate"
const LANE = "/scratch/.work/work/billing"
const READY = "/nonexistent/loop-probe-x/request.md"

seeded("INDEX1: after any sequence of record changes, the location's index entry is what lost work answers each of its sessions", ({ expect, seed }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { unitsAnswer: true })
    const roots = [yield* run.world.session(WORK), yield* run.world.session(WORK), yield* run.world.session(WORK)]
    let state = (seed + 1) >>> 0
    const random = (below: number) => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0
      return state % below
    }
    const entry = () =>
      Option.flatMap(Option.fromNullishOr(run.world.storage.get(PLUGIN)?.get(RetentionIndex.keyOf(WORK))), Schema.decodeUnknownOption(RetentionIndex.Entry))
    const lost = (sessionID: string) =>
      Effect.gen(function* () {
        const fiber = run.world.runtime.fork(run.world.clientRpc(LOST.id, "lost", { sessionID, hashes: [] }))
        yield* run.world.until(() => Option.isSome(Option.fromNullishOr(fiber.pollUnsafe())), 60_000)
        return Schema.decodeUnknownSync(Schema.Struct({ keys: Schema.Array(Schema.String), complete: Schema.optional(Schema.Boolean) }))(yield* Fiber.join(fiber))
      })
    /**
     * The entry once a change's rewrite had time to run (a refused command changes nothing and rewrites nothing), and
     * the model: `indexOf` over every root's `lost` answer now.
     */
    const agreed = (since: number) =>
      Effect.gen(function* () {
        yield* run.world.until(() => Option.isSome(entry()) && run.world.now() - since >= 5_000, 60_000)
        const answers = new Map<string, { readonly keys: ReadonlyArray<string>; readonly complete: boolean }>()
        for (const root of roots) {
          const answer = yield* lost(root)
          answers.set(root, { keys: answer.keys, complete: answer.complete === true })
        }
        const model = RetentionIndex.indexOf(roots, (sessionID) => answers.get(sessionID) ?? { keys: [], complete: false })
        const written = Option.getOrThrow(entry())
        return { written: { sessions: [...written.sessions].sort(), unread: [...written.unread].sort() }, model: { sessions: [...model.sessions].sort(), unread: [...model.unread].sort() } }
      })
    // At start: written before any change.
    const first = yield* agreed(0)
    expect(first.written).toEqual(first.model)
    const IDS = ["c1", "c2", "c3"]
    const commands = (step: number, id: string): ReadonlyArray<Record<string, Schema.Json>> => [
      { action: "add", source_kind: "plan-part", source_ref: `plan-${step}`, parts: [{ id, title: `part ${id}` }] },
      { action: "assign", id, owner_lane: "a" },
      { action: "defer", id, reason_class: "dependency", referent: { kind: "commitment", id: IDS[(IDS.indexOf(id) + 1) % IDS.length] } },
      { action: "decide", id, why: "held elsewhere", reason_class: "guarantee", referent: { kind: "spec-item", id: "s1" } },
      { action: "reopen", id },
    ]
    let protectedSeen = false
    for (let step = 0; step < 8; step += 1) {
      const root = roots[random(roots.length)] ?? WORK
      const pool = commands(step, IDS[random(IDS.length)] ?? "c1")
      const since = run.world.now()
      // The first change adds a commitment, so the sequence starts from a protected root; the rest are drawn.
      yield* run.probe(root, "commitments", pool[Bool.match(step === 0, { onTrue: () => 0, onFalse: () => random(pool.length) })] ?? {})
      // A unit's step from one root, once: lost work names its lane to that root.
      if (step === 3) {
        yield* run.probe(root, "orchestrate", { action: "lane", unit: "billing", purpose: "Bill each seat once" })
        yield* run.probe(root, "subagent", { agent: "implementor", step: { run: "repository", unit: "billing", round: 1 }, description: `(lane: ${LANE})`, prompt: `${HAND_BACK} implementor billing r1: ready ${READY}`, background: true })
        yield* run.world.until(run.settled, 60_000)
      }
      const seen = yield* agreed(since)
      expect({ step, ...seen.written }).toEqual({ step, ...seen.model })
      protectedSeen = protectedSeen || seen.written.sessions.length > 0
    }
    // The sequence reached a protected root at least once, so the law was not met by an empty index alone.
    expect(protectedSeen).toBe(true)
  }),
)
