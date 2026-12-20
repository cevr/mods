// The pool records an orchestrator's force on an agy start (owner, Dec 20, q486: "Force those"): orchestrate tells the
// pool the forced child's run on the provider it runs on (model.ts `forceRun`); Antigravity is paced by no pool of the
// configuration, and its start is gated by its own provider's gate (its data's `admission.gated`), so the run is
// recorded on the provider's own id, where the agy gate reads it (cmd/pool/server.ts fleet view, antigravity/gate.ts
// `forcedSession`). A provider neither paced nor gated still forces nothing, and says so.
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { goWorld } from "./pool-law-forced.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-antigravity-forced.sim.test.ts")

seeded("an agy child's forced run is recorded on Antigravity; an unpaced, ungated provider's is recorded nowhere", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    const child = yield* go.child()
    expect(yield* go.forceRun(child, "antigravity")).toEqual({ pool: "antigravity" })
    expect(yield* go.forceRun(yield* go.child(), "unpaced-provider")).toEqual({})
  }))
