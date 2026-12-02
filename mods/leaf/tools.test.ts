// The tools' wire contract: each change source by its `kind`, mapped to the
// domain's case; anything else (the domain's own `_tag`, an unknown kind, a
// field the contract does not name, a missing one) is refused at the boundary.
import { expect } from "bun:test"
import { Effect, Exit, Schema } from "effect"
import * as Seed from "../../sim/seed.ts"
import { ChangeSource } from "./service.ts"
import { ChangesInput, PlanInput, sourceOf } from "./tools.ts"

const changes = Schema.decodeUnknownExit(ChangesInput)
const plan = Schema.decodeUnknownExit(PlanInput)

Seed.simulationTest(
  "each kind decodes and maps to its domain case",
  Effect.sync(() => {
    const cases = [
      [{ kind: "working" }, ChangeSource.cases.working.make({})],
      [{ kind: "staged" }, ChangeSource.cases.staged.make({})],
      [{ kind: "branch" }, ChangeSource.cases.branch.make({})],
      [{ kind: "branch", base: "main" }, ChangeSource.cases.branch.make({ base: "main" })],
      [{ kind: "range", from: "a", to: "b" }, ChangeSource.cases.range.make({ from: "a", to: "b" })],
      [{ kind: "range", from: "a", to: "b", mergeBase: true }, ChangeSource.cases.range.make({ from: "a", to: "b", mergeBase: true })],
      [{ kind: "patch", path: "fix.patch" }, ChangeSource.cases.patch.make({ path: "fix.patch" })],
    ] as const
    for (const [wire, domain] of cases) {
      const decoded = changes({ source: wire })
      expect(Exit.isSuccess(decoded)).toBe(true)
      if (Exit.isSuccess(decoded) && decoded.value.source !== void 0) expect(sourceOf(decoded.value.source)).toEqual(domain)
    }
    expect(Exit.isSuccess(changes({}))).toBe(true)
    const extra = changes({ source: { kind: "working", args: "--output=/tmp/x" } })
    expect(extra).toEqual(Exit.succeed({ source: { kind: "working" } }))
    expect(Exit.isSuccess(plan({ path: "notes.md", revises: "lr_0000000000000000000000000000000000000000" }))).toBe(true)
  }),
)

Seed.simulationTest(
  "the domain's tag, an unknown kind, or a missing field is refused; a field the contract does not name never reaches the domain",
  Effect.sync(() => {
    const refused = [
      { source: ChangeSource.cases.staged.make({}) },
      { source: { kind: "untracked" } },
      { source: { kind: "range", from: "a" } },
      { source: { kind: "patch" } },
      { source: "working" },
    ]
    expect(refused.map((input) => [input, Exit.isFailure(changes(input))])).toEqual(refused.map((input) => [input, true]))
    for (const input of [{}, { path: 7 }]) expect([input, Exit.isFailure(plan(input))]).toEqual([input, true])
  }),
)
