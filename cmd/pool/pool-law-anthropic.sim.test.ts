// The one pool law (pool-law.fixture.ts, mods/pool/SPEC.md) on Anthropic's two logins.
import { test } from "bun:test"
import { adapter } from "./pool-law-anthropic.fixture.ts"
import { LAWS, poolLaw } from "./pool-law.fixture.ts"

poolLaw("cmd/pool/pool-law-anthropic.sim.test.ts", adapter, LAWS)

test.todo("how old may a usage reading be for a start to be placed on it, one bound for every provider? (today an anthropic start is served on a reading 2 or 6 minutes old while the account's own meter has passed its hold line; an opencode-go start on the same ages is held)")
