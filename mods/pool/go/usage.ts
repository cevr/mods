// The OpenCode Go key's limits, as the provider itself meters them for every
// host that uses the key (https://opencode.ai/docs/go/): GET
// `/inference/go/v1/usage` with `Authorization: Bearer <key>` answers
// `{ usage: { rolling, weekly, monthly } }` (go-meters.ts reads it as the pool's
// `5h`, `7d` and `1mo` windows). rolling is a 5-hour window that starts at first
// use, weekly resets Monday 00:00 UTC, monthly by the calendar month; past a limit
// the provider answers 429 (no extra usage). Nothing can reset a window early:
// the source claims nothing.
//
// It serves the pool what an auth plugin's quota RPC would (usage-source.ts).
// One key serves every host, so the meter is the fleet's: each host reads it,
// and while its agents run it reads it at most once per FRESH_MS (every
// dispatch asks; one read in flight answers all of them). The key is never
// kept, logged or put in a reading, an error or a log line: only a digest of a
// refused one, to see it change.
import { Clock, Deferred, Effect, Match, Option, PubSub, Result, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { QuotaRpc } from "../opencode/quota.ts"
import { decodeAnswer, fromUsage } from "../go-meters.ts"
import { renewLine, unreadAnswer, unreadOfStatus, USAGE_TIMEOUT_MS, type ClaimAnswer, type QuotaReading, type UnreadAnswer, type UnreadCause } from "../quota.ts"
import { digest, ownRefusedTokens, type RefusedTokens, type Source } from "../provider/source.ts"

export const USAGE_URL = "https://opencode.ai/inference/go/v1/usage"

/** A held reading younger than this answers `reading` without asking the endpoint again: the read interval while agents run. */
export const FRESH_MS = 60_000

/** A refused key's appointment: when the pool looks at the integration's key again. */
export const SIGNIN_HOLD_MS = 60_000

/** What a read needs of the integration's login: its API key. */
export interface Login {
  readonly key: string
}

export interface Options {
  /** Where refused keys are kept: shared by every copy of the plugin on the host; default this copy's own. */
  readonly refused?: RefusedTokens
  /** The key a credential id names; none when it is not an OpenCode Go key. */
  readonly login: (credentialID: string) => Effect.Effect<Option.Option<Login>, unknown>
  /** The usage endpoint; another one for tests. */
  readonly url?: string
  /** How a request reaches the endpoint: the platform's fetch, or a test's network (`clientOf`). */
  readonly client?: HttpClient.HttpClient
  /** This host's name, as the renew line says it. */
  readonly host?: string
}

/** A client over a fetch-shaped network (a simulated world's): every request a GET or the like, never a redirect followed. */
export const clientOf = (network: (url: string, init: RequestInit) => Promise<Response>): HttpClient.HttpClient =>
  HttpClient.make((request, url, signal) =>
    Effect.promise(() => network(url.href, { method: request.method, headers: request.headers, redirect: "manual", signal })).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
    ))

export const make = (options: Options) =>
  Effect.gen(function* () {
    /** The client a read goes out on: the test's network when it names one, else the platform's fetch. Never a redirect. */
    const client = yield* Option.match(Option.fromUndefinedOr(options.client), {
      onNone: () => HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer)),
      onSome: Effect.succeed,
    })
    const held = new Map<string, QuotaReading>()
    const inflight = new Map<string, Deferred.Deferred<Result.Result<QuotaReading, UnreadAnswer>>>()
    const published = yield* PubSub.unbounded<{ readonly credentialID: string; readonly reading: QuotaReading }>()
    const refused = options.refused ?? ownRefusedTokens()

    const keep = (credentialID: string, reading: QuotaReading) =>
      Effect.suspend(() => {
        if (Option.exists(Option.fromUndefinedOr(held.get(credentialID)), (before) => before.at > reading.at)) return Effect.void
        held.set(credentialID, reading)
        return PubSub.publish(published, { credentialID, reading }).pipe(Effect.asVoid)
      })

    /** The endpoint's answer: its body, or why there is none. Neither carries the key. */
    const get = (login: Login): Effect.Effect<Result.Result<string, UnreadAnswer>> =>
      Effect.gen(function* () {
        const request = HttpClientRequest.get(Option.getOrElse(Option.fromUndefinedOr(options.url), () => USAGE_URL)).pipe(HttpClientRequest.bearerToken(login.key))
        const response = yield* client.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", credentials: "omit" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.timeout(USAGE_TIMEOUT_MS),
        )
        const body = yield* response.text.pipe(Effect.timeout(USAGE_TIMEOUT_MS), Effect.option)
        if (response.status < 200 || response.status >= 300) {
          const cause = Match.value(response.status).pipe(Match.when((status) => status === 401 || status === 403, (): UnreadCause => "signed-out"), Match.orElse(unreadOfStatus))
          return Result.fail<UnreadAnswer>({ ...unreadAnswer(cause), httpStatus: response.status })
        }
        return Option.match(body, { onNone: () => Result.fail(unreadAnswer("decode")), onSome: (text) => Result.succeed(text) })
      }).pipe(Effect.catchCause(() => Effect.succeed(Result.fail(unreadAnswer("network")))))

    /** The key's sign-in hold until the next appointment, its windows kept. */
    const holdSignIn = (credentialID: string) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const before = Option.fromUndefinedOr(held.get(credentialID))
        yield* keep(credentialID, {
          at: now,
          windows: Option.match(before, { onNone: () => [], onSome: (reading) => reading.windows }),
          refusal: { kind: "signin", until: now + SIGNIN_HOLD_MS },
        })
      })

    /** One read of the endpoint; none on a failure, a refusal or an answer that does not read. */
    const fetchUsage = (credentialID: string): Effect.Effect<Result.Result<QuotaReading, UnreadAnswer>> =>
      Effect.gen(function* () {
        const found = yield* options.login(credentialID)
        if (Option.isNone(found)) return Result.fail(unreadAnswer("signed-out"))
        const login = found.value
        const dead = yield* refused.get(credentialID)
        // A key refused as it is now is not sent again: it would be refused the same.
        if (Option.contains(dead, digest(login.key))) {
          yield* holdSignIn(credentialID)
          return Result.fail(unreadAnswer("signed-out"))
        }
        const answer = yield* get(login)
        if (Result.isFailure(answer)) {
          if (answer.failure.cause === "signed-out") {
            if (yield* refused.refuse(credentialID, digest(login.key)))
              yield* Effect.logWarning(`dotfiles-opencode.pool: ${renewLine("OpenCode Go", Option.getOrElse(Option.fromUndefinedOr(options.host), () => "this host"))} opencode-go (the usage read of ${credentialID} came back ${Option.getOrElse(Option.fromUndefinedOr(answer.failure.httpStatus), () => "refused")})`)
            yield* holdSignIn(credentialID)
          }
          return Result.fail(answer.failure)
        }
        if (Option.isSome(dead)) yield* refused.clear(credentialID)
        const now = yield* Clock.currentTimeMillis
        const reading = Option.flatMap(decodeAnswer(answer.success), (decoded) => fromUsage(decoded, now))
        if (Option.isNone(reading)) {
          yield* Effect.logWarning("dotfiles-opencode.pool: the OpenCode Go usage answer did not read; the read counts as failed")
          return Result.fail(unreadAnswer("decode"))
        }
        yield* keep(credentialID, reading.value)
        return Result.succeed(reading.value)
      }).pipe(Effect.catchCause(() => Effect.succeed(Result.fail(unreadAnswer("unknown")))))

    /** The read in flight for the key, joined; else a new one, which every caller until it ends shares. */
    const shared = (credentialID: string): Effect.Effect<Result.Result<QuotaReading, UnreadAnswer>> =>
      Effect.suspend(() => {
        const running = Option.fromUndefinedOr(inflight.get(credentialID))
        if (Option.isSome(running)) return Deferred.await(running.value)
        return Effect.gen(function* () {
          const done = yield* Deferred.make<Result.Result<QuotaReading, UnreadAnswer>>()
          inflight.set(credentialID, done)
          // The read runs on its own: a caller that stops waiting leaves it to answer the others.
          // It leaves the in-flight map before it answers, so a caller after the answer reads afresh.
          const settle = (result: Result.Result<QuotaReading, UnreadAnswer>) =>
            Effect.sync(() => { if (inflight.get(credentialID) === done) inflight.delete(credentialID) }).pipe(Effect.andThen(Deferred.succeed(done, result)))
          yield* Effect.forkDetach(fetchUsage(credentialID).pipe(
            Effect.flatMap(settle),
            Effect.onInterrupt(() => settle(Result.fail(unreadAnswer("unknown")))),
          ))
          return yield* Deferred.await(done)
        })
      })

    const rpc: Source["rpc"] = {
      claim: () => Effect.succeed<ClaimAnswer>({ outcome: "failed", message: "OpenCode Go has no resets to claim: its windows end by themselves" }),
      reading: ({ credentialID }) =>
        Effect.gen(function* () {
          const before = Option.fromUndefinedOr(held.get(credentialID))
          const now = yield* Clock.currentTimeMillis
          const kept = Option.filter(before, (reading) => now - reading.at < FRESH_MS)
          if (Option.isSome(kept)) return { reading: kept.value }
          const reading = Option.orElse(Result.getSuccess(yield* shared(credentialID)), () => Option.fromUndefinedOr(held.get(credentialID)))
          return Option.match(reading, { onNone: () => ({}), onSome: (found) => ({ reading: found }) })
        }),
      usage: ({ credentialID }) =>
        shared(credentialID).pipe(Effect.map(Result.match({ onSuccess: (reading) => ({ reading }), onFailure: (unread) => ({ unread }) }))),
      published: Stream.fromPubSub(published),
    }

    return { rpc: rpc satisfies QuotaRpc, observe: keep } satisfies Source
  })
