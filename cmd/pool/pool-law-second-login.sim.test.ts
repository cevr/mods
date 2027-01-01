// The second-login laws (pool-law.fixture.ts (g) to (i)) on every provider whose requests the pool places, so none can
// differ silently. Antigravity has none of the three: agy keeps a running conversation on its login through a limit
// ("quota back; going on"), and the pool reads no usage of a login's that could be refused; its own fixture runs the rest.
import { adapter as anthropic } from "./pool-law-anthropic.fixture.ts"
import { poolLaw, SECOND_LOGIN_LAWS } from "./pool-law.fixture.ts"
import { adapter as go } from "./pool-law-go.fixture.ts"
import { adapter as openai } from "./pool-law-openai.fixture.ts"

for (const adapter of [anthropic, openai, go]) poolLaw("cmd/pool/pool-law-second-login.sim.test.ts", adapter, SECOND_LOGIN_LAWS)
