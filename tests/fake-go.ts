/**
 * A fake OpenCode Go usage endpoint: `GET /inference/go/v1/usage` as
 * https://opencode.ai/docs/go/ documents it, one meter per limit (`rolling`,
 * `weekly`, `monthly`), each `{ status, percent, resetsAt }`, for the key the
 * request's bearer names. Every key is the test's fake; nothing here reaches
 * opencode.ai. `handle` answers one request (the simulated world routes to it);
 * `startFakeGo` serves it on a loopback port (a scratch server's scenario).
 *
 * @module
 */

export interface FakeGoMeter {
  status: "ok" | "rate-limited"
  /** Whole percent used, 0 to 100. */
  percent: number
  /** Epoch ms. */
  resetsAt: number
}

export interface FakeGoAccount {
  rolling: FakeGoMeter
  weekly: FakeGoMeter
  monthly: FakeGoMeter
}

/** A key the scratch scenarios sign in with: the test's own, naming nothing real. */
export const SYNTHETIC_KEY = "synthetic-go-key-7f3a"

/** The path the pool's Go source reads. */
export const USAGE_PATH = "/inference/go/v1/usage"

/** A meter `percent` used, rate-limited at 100, resetting at `resetsAt`. */
export const meter = (percent: number, resetsAt: number): FakeGoMeter => ({ status: percent >= 100 ? "rate-limited" : "ok", percent, resetsAt })

/** The usage endpoint's answer for `account`, as the docs show it. */
export const answer = (account: FakeGoAccount) => {
  const one = (m: FakeGoMeter) => ({ status: m.status, percent: Math.round(m.percent), resetsAt: new Date(m.resetsAt).toISOString() })
  return { usage: { rolling: one(account.rolling), weekly: one(account.weekly), monthly: one(account.monthly) } }
}

/** One fake backend: its accounts by key, every usage read it answered (when, never the key) and what each answered. */
export const make = () => {
  const accounts = new Map<string, FakeGoAccount>()
  const reads: Array<number> = []
  const served: Array<ReturnType<typeof answer>> = []
  const handle = (request: Request, now: number): Response => {
    const path = new URL(request.url).pathname
    if (path !== USAGE_PATH || request.method !== "GET") return new Response("not found", { status: 404 })
    const key = (request.headers.get("authorization") ?? "").replace(/^Bearer /u, "")
    const account = accounts.get(key)
    if (account === undefined) return Response.json({ error: { type: "AuthError", message: "invalid key" } }, { status: 401 })
    reads.push(now)
    served.push(answer(account))
    return Response.json(answer(account))
  }
  return { accounts, reads, served, handle }
}
export type FakeGo = ReturnType<typeof make>

/** The fake on a loopback port: its usage URL, as the pool's `usageURLs` option takes it. */
export const startFakeGo = (fake: FakeGo = make()) => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => fake.handle(request, Date.now()) })
  return { ...fake, usageURL: `http://127.0.0.1:${server.port}${USAGE_PATH}`, stop: () => server.stop(true) }
}
