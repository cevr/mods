// The review lifecycle within one server life over one store (the model: lifecycle.ts): random histories of
// requests, retries, revisions, windows, expiry, prune, forgetting and archive keep a verdict bound to what was
// reviewed. Restarts and a store rebuilt empty are lifecycle-restarts.sim.test.ts; the named cases (a late reviewer,
// a stale verdict) stale-verdict.sim.test.ts; the retry contract's every cell in every retry order
// retry-orders.sim.test.ts.
import { expect as bunExpect } from "bun:test"
import { Effect } from "effect"
import { generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import { encodeJson, history, ONE_LIFE } from "./lifecycle.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/lifecycle.sim.test.ts")
/** Histories per seed: one, so the file's 20 seeds stay well within its CPU budget (lifecycle.ts `STEPS`). */
const HISTORIES = 1
/** What the file's histories delivered, over all its seeds. */
const tally = { approvals: 0, strays: 0 }

// The lifecycle model in one server life: random histories, several windows open at once, checked after every step.
seeded("any history of requests, retries, revisions, windows, expiry, prune and archive in one server life keeps a verdict bound to what was reviewed", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(`leaf-lifecycle-${seed}`)
    for (let each = 0; each < HISTORIES; each += 1) yield* history(seed * 100 + each, random, expect, tally, ONE_LIFE)
    yield* Effect.logDebug("lifecycle", encodeJson(tally))
  }),
)

// The checks ran: over the file's seeds, approvals were delivered and checked (one seed's few histories may have none).
Seed.simulationTest(
  "the model's histories delivered approvals, each checked",
  Effect.sync(() => bunExpect(tally.approvals).toBeGreaterThan(0)),
)
