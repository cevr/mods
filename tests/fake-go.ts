/**
 * A fake OpenCode Go usage endpoint: `GET /inference/go/v1/usage` as
 * https://opencode.ai/docs/go/ documents it, one meter per limit (`rolling`,
 * `weekly`, `monthly`), each `{ status, percent, resetsAt }`, for the key the
 * request's bearer names. Every key is the test's fake; nothing here reaches
 * opencode.ai. `handle` answers one request: the simulated world routes to it,
 * and a scratch server's scenario serves it on a loopback port.
 *
 * @module
 */
import { DateTime, Match, Option } from "effect"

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
export const meter = (percent: number, resetsAt: number): FakeGoMeter => ({
  status: Match.value(percent >= 100).pipe(Match.when(true, () => "rate-limited" as const), Match.orElse(() => "ok" as const)),
  percent,
  resetsAt,
})

/** The usage endpoint's answer for `account`, as the docs show it. */
export const answer = (account: FakeGoAccount) => {
  const one = (m: FakeGoMeter) => ({ status: m.status, percent: Math.round(m.percent), resetsAt: DateTime.formatIso(DateTime.makeUnsafe(m.resetsAt)) })
  return { usage: { rolling: one(account.rolling), weekly: one(account.weekly), monthly: one(account.monthly) } }
}

/** One fake backend: its accounts by key, every usage read it answered (when, never the key) and what each answered. */
export const make = () => {
  const accounts = new Map<string, FakeGoAccount>()
  const reads: Array<number> = []
  const served: Array<ReturnType<typeof answer>> = []
  /** The answer to one call: its path, its method and its `authorization` header. */
  const respond = (call: { readonly path: string; readonly method: string; readonly authorization: string }, now: number): Response => {
    if (call.path !== USAGE_PATH || call.method !== "GET") return new Response("not found", { status: 404 })
    return Option.match(Option.fromUndefinedOr(accounts.get(call.authorization.replace(/^Bearer /u, ""))), {
      onNone: () => Response.json({ error: { type: "AuthError", message: "invalid key" } }, { status: 401 }),
      onSome: (account) => {
        reads.push(now)
        served.push(answer(account))
        return Response.json(answer(account))
      },
    })
  }
  const handle = (request: Request, now: number): Response =>
    respond({ path: new URL(request.url).pathname, method: request.method, authorization: request.headers.get("authorization") ?? "" }, now)
  return { accounts, reads, served, respond, handle }
}
export type FakeGo = ReturnType<typeof make>

