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
import { DateTime, Effect, Match, Option } from "effect"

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

/** A window's meters, or what they say at the time of each read. */
export type FakeGoWindow = FakeGoAccount | ((now: number) => FakeGoAccount)

/** How far ahead of a read `limitedUntilSet` says its window ends. */
export const LIMITED_STEP_MS = 10_000

/**
 * A rolling window rate-limited until the endpoint is set to another: each read is told an end LIMITED_STEP_MS after
 * itself, so the pool holds to that end, reads again and holds on. A limit of a fixed length would have to outlast
 * whatever a scenario does while it stands, which the host's load decides; this one ends at the scenario's own event.
 */
export const limitedUntilSet = (later: Pick<FakeGoAccount, "weekly" | "monthly">) => (now: number): FakeGoAccount =>
  ({ rolling: { status: "rate-limited", percent: 100, resetsAt: now + LIMITED_STEP_MS }, ...later })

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

/** How long a hanging read goes unanswered: past the pool's read timeout (10 s) and a scenario's checks of it. */
export const HANG_MS = 30_000

/** How the usage endpoint answers a known key: as the docs show, a 500, a body that is no JSON, or never. */
export type FakeGoMode = "ok" | "500" | "junk" | "hang"
const modeOf = (mode: FakeGoMode): FakeGoMode => mode

/**
 * One fake backend: its accounts by key, how it answers (`meter.mode`), every usage read it was sent with a known key
 * (when, never the key) and every answer it read out.
 */
export const make = () => {
  const accounts = new Map<string, FakeGoWindow>()
  const reads: Array<number> = []
  const served: Array<ReturnType<typeof answer>> = []
  /** When it refused a read whose key it does not know. */
  const unknown: Array<number> = []
  const meter = { mode: modeOf("ok") }
  /** The answer to one call (its path, its method and its `authorization` header); none when it hangs. */
  const respond = (call: { readonly path: string; readonly method: string; readonly authorization: string }, now: number): Option.Option<Response> => {
    if (call.path !== USAGE_PATH || call.method !== "GET") return Option.some(new Response("not found", { status: 404 }))
    return Option.match(Option.fromUndefinedOr(accounts.get(call.authorization.replace(/^Bearer /u, ""))), {
      onNone: () => {
        unknown.push(now)
        return Option.some(Response.json({ error: { type: "AuthError", message: "invalid key" } }, { status: 401 }))
      },
      onSome: (window) => {
        const account = Match.value(window).pipe(Match.when(Match.instanceOf(Function), (at) => at(now)), Match.orElse((fixed) => fixed))
        reads.push(now)
        return Match.value(meter.mode).pipe(
          Match.when("500", () => Option.some(new Response("internal error", { status: 500 }))),
          Match.when("junk", () => Option.some(new Response("{\"usage\": [not json", { status: 200, headers: { "content-type": "application/json" } }))),
          Match.when("hang", () => Option.none<Response>()),
          Match.orElse(() => {
            served.push(answer(account))
            return Option.some(Response.json(answer(account)))
          }),
        )
      },
    })
  }
  /**
   * One call's answer; one that hangs answers no sooner than HANG_MS, long past any reader's timeout, so a server that
   * serves it can still close.
   */
  const serve = (call: { readonly path: string; readonly method: string; readonly authorization: string }, now: number): Effect.Effect<Response> =>
    Option.match(respond(call, now), {
      onNone: () => Effect.never.pipe(Effect.timeoutOrElse({ duration: HANG_MS, orElse: () => Effect.succeed(new Response("late", { status: 504 })) })),
      onSome: Effect.succeed,
    })
  const callOf = (request: Request) => ({ path: new URL(request.url).pathname, method: request.method, authorization: request.headers.get("authorization") ?? "" })
  /** A request's answer; one that hangs never answers. */
  const handle = (request: Request, now: number): Effect.Effect<Response> => serve(callOf(request), now)
  return { accounts, reads, served, unknown, meter, respond, serve, handle }
}
export type FakeGo = ReturnType<typeof make>

