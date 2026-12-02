// The review lifecycle across restarts and a store rebuilt empty (the model: lifecycle.ts): random histories over
// every event, restarts and rebuilds among requests, retries, revisions, windows, expiry, prune and archive, keep a
// verdict bound to what was reviewed and never let two things share an identity. One server life over one store is
// lifecycle.sim.test.ts.
import { expect as bunExpect } from "bun:test"
import { Effect } from "effect"
import { generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import { encodeJson, EVENTS, history } from "./lifecycle.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/lifecycle-restarts.sim.test.ts")
/** Histories per seed: two, so the file's 20 seeds stay well within its CPU budget (lifecycle.ts `STEPS`). */
const HISTORIES = 2
/** What the file's histories delivered, over all its seeds. */
const tally = { approvals: 0, strays: 0 }

// The lifecycle model across restarts: random histories over every event, checked after every step.
seeded("any history with restarts and a store rebuilt empty among the rest keeps a verdict bound to what was reviewed", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(`leaf-lifecycle-restarts-${seed}`)
    for (let each = 0; each < HISTORIES; each += 1) yield* history(seed * 100 + each, random, expect, tally, EVENTS)
    yield* Effect.logDebug("lifecycle-restarts", encodeJson(tally))
  }),
)

// The checks ran: over the file's seeds, approvals were delivered and checked (one seed's few histories may have none).
Seed.simulationTest(
  "the model's histories delivered approvals, each checked",
  Effect.sync(() => bunExpect(tally.approvals).toBeGreaterThan(0)),
)
