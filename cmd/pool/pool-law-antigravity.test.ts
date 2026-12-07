// The one pool law (pool-law.fixture.ts, mods/pool/SPEC.md) on Antigravity's two agy logins: the first run of agy with two accounts.
import { expect } from "bun:test"
import { Effect, Option } from "effect"
import { simulationTest } from "../../sim/seed.ts"
import { adapter, unread } from "./pool-law-antigravity.fixture.ts"
import { LAWS, open, poolLaw } from "./pool-law.fixture.ts"

poolLaw("cmd/pool/pool-law-antigravity.test.ts", adapter, LAWS)

simulationTest(
  "antigravity: after a server restart, before any usage read, pool_available says so plainly, not held for a reason of its own",
  Effect.gen(function* () {
    const lines: Array<string> = []
    yield* unread({ a: open(adapter.epoch), b: Option.some(open(adapter.epoch)), refusal: Option.none() }, (line) => void lines.push(line))
    expect(lines).toHaveLength(1)
    expect(lines.join("\n")).toContain("usage not read yet")
    expect(lines.join("\n")).not.toContain(": held until ")
  }),
)
