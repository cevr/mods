// The OpenCode Go usage endpoint as part of the world: tests/fake-go.ts's
// backend (the same answers, the same accounts by key) on the world's clock, at
// a loopback origin nothing outside the world listens on. The pool reaches it
// through its `usageURLs` option and the fetch its store host gives it
// (`sim/plugins.ts` `network`); the world's provider routes a request to
// `ORIGIN` here (`Provider.Options.backends`). Nothing reaches opencode.ai.
import { Clock, Effect } from "effect"
import { make as fake, USAGE_PATH } from "../tests/fake-go.ts"

export { meter, type FakeGoAccount as Account } from "../tests/fake-go.ts"

/** Where the world's OpenCode Go backend answers. */
export const ORIGIN = "http://127.0.0.1:12"

/** The usage endpoint, as the pool's `usageURLs` option takes it. */
export const USAGE_URL = `${ORIGIN}${USAGE_PATH}`

/** A world's OpenCode Go backend: its accounts by key, which the test scripts, and every read it answered (when). */
export const make = () => {
  const backend = fake()
  return {
    origin: ORIGIN,
    accounts: backend.accounts,
    reads: backend.reads,
    served: backend.served,
    meter: backend.meter,
    handle: (request: Request): Effect.Effect<Response> => Effect.flatMap(Clock.currentTimeMillis, (now) => backend.handle(request, now)),
  }
}
export type Backend = ReturnType<typeof make>
