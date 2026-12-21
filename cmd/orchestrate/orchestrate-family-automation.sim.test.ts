// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// An automation's start on an agent configured by family runs on the family's newest model, as a subagent's start does
// (orchestrate-family.sim.test.ts), on the simulated host, each test at 20 seeds. The fork's automation creates its child
// with no subagent call, so the family reaches the child's first request and is resolved there.
import { Array as Arr, Effect, Option } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { A, B, B_FAST, C, CATALOG, FAMILY, ROLES, ROOT, SONNET, at, boot, everyRole, unreleased } from "./orchestrate-family.fixture.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orchestrate-family-automation.sim.test.ts")

seeded("an automation's start on an agent configured by family runs on its newest, and its session stays on that model", ({ seed, expect }) =>
  Effect.gen(function* () {
    // One role a seed: the 20 seeds run each role.
    const role = Arr.getUnsafe(ROLES, seed % ROLES.length)
    const next = unreleased()
    const { automate, start } = yield* boot(seed, [...CATALOG, next.model], everyRole({ providerID: "anthropic", id: FAMILY, variant: "high" }))
    const first = yield* automate(role)
    expect([role, first.ran]).toEqual([role, at(B, "high")])
    next.release()
    expect([role, (yield* automate(role)).ran]).toEqual([role, at(next.model, "high")])
    expect([role, (yield* automate(role, Option.some(first.child))).ran]).toEqual([role, at(B, "high")])
    expect([role, (yield* start(role)).ran]).toEqual([role, at(next.model, "high")])
  }),
)

seeded("an automation's start runs on the model a subagent's start does: a family at the role's effort, a full id as it is", ({ seed, expect }) =>
  Effect.gen(function* () {
    const family = yield* boot(seed, CATALOG, everyRole({ providerID: "anthropic", id: FAMILY }))
    const full = yield* boot(seed, CATALOG, everyRole({ providerID: "anthropic", id: A.id, variant: "high" }))
    const role = Arr.getUnsafe(ROLES, seed % ROLES.length)
    const { ran } = yield* family.automate(role)
    expect([role, ran]).toMatchObject([role, Option.some({ providerID: "anthropic", id: B.id })])
    expect([role, ran]).toEqual([role, (yield* family.start(role)).ran])
    expect([role, (yield* full.automate(role)).ran]).toEqual([role, at(A, "high")])
  }),
)

seeded("an automation's start on a family with nothing offered is refused as a subagent's is: no request, the family and the provider named", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { automate } = yield* boot(seed, [ROOT, SONNET, C, B_FAST], everyRole({ providerID: "anthropic", id: FAMILY }))
    for (const role of ROLES) {
      const { ran, errors } = yield* automate(role)
      expect([role, ran]).toEqual([role, Option.none()])
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain(`the ${role} is configured to run on the newest claude-opus model of provider anthropic`)
    }
  }),
)
