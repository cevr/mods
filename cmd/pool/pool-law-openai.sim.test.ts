// The one pool law (pool-law.fixture.ts, mods/pool/SPEC.md) on OpenAI's two logins.
import { test } from "bun:test"
import { adapter } from "./pool-law-openai.fixture.ts"
import { LAWS, poolLaw } from "./pool-law.fixture.ts"

poolLaw("cmd/pool/pool-law-openai.sim.test.ts", adapter, LAWS)

test.todo("openai over a websocket: which seam places the login, when the socket's auth is bound at its handshake, before experimental.ws.send (the world's socket carries no login to assert on)?")
