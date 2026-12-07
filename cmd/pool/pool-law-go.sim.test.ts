// The one pool law (pool-law.fixture.ts, mods/pool/SPEC.md) on OpenCode Go's two keys.
import { adapter } from "./pool-law-go.fixture.ts"
import { LAWS, poolLaw } from "./pool-law.fixture.ts"

poolLaw("cmd/pool/pool-law-go.sim.test.ts", adapter, LAWS)
