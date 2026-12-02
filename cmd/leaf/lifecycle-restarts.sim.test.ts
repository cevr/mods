// The review lifecycle across restarts and a store rebuilt empty (the model: lifecycle.ts): random histories over
// every event, restarts and rebuilds among requests, retries, revisions, windows, expiry, prune and archive, keep a
// verdict bound to what was reviewed and never let two things share an identity. One server life over one store is
// lifecycle.sim.test.ts.
import { Effect } from "effect"
import { generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import { encodeJson, EVENTS, history, HISTORIES } from "./lifecycle.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/lifecycle-restarts.sim.test.ts")

// The lifecycle model across restarts: random histories over every event, checked after every step.
seeded("any history with restarts and a store rebuilt empty among the rest keeps a verdict bound to what was reviewed", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(`leaf-lifecycle-restarts-${seed}`)
    const tally = { approvals: 0, strays: 0 }
    for (let each = 0; each < HISTORIES; each += 1) yield* history(seed * 100 + each, random, expect, tally, EVENTS)
    yield* Effect.logDebug("lifecycle-restarts", encodeJson(tally))
    // The checks ran: approvals were delivered and checked.
    expect(tally.approvals).toBeGreaterThan(0)
  }),
)
