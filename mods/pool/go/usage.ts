// The OpenCode Go key's limits, as the provider itself meters them for every
// host that uses the key (https://opencode.ai/docs/go/): GET
// `/inference/go/v1/usage` with `Authorization: Bearer <key>` answers
// `{ usage: { rolling, weekly, monthly } }` (meters.ts reads it as the pool's
// `5h`, `7d` and `1mo` windows). rolling is a 5-hour window that starts at first
// use, weekly resets Monday 00:00 UTC, monthly by the calendar month; past a limit
// the provider answers 429 (no extra usage). Nothing can reset a window early:
// the source claims nothing.
//
// It serves the pool what an auth plugin's quota RPC would (provider/source.ts).
// One key serves every host, so the meter is the fleet's: each host reads it,
// and while its agents run it reads it at most once per FRESH_MS on every path
// (a start's pace, the pool's own read, a status: one read in flight answers
// all of them, a good one stands FRESH_MS and a failed one RECHECK_MS).
//
// A meter that cannot be read (the endpoint answers 500, a body that is no
// usage, or nothing in USAGE_TIMEOUT_MS) is one case, whatever the cause: the
// last good reading stands, and starts are decided on it, while it is under
// STANDS_MS old; past that (or with none) the key is held until the recheck,
// so starts latch and never error, and the first good read releases them.
// `unreadable` says so for the status: the cause in a few words, when the last
// good reading was taken and when the meter is read again. The key is never
// kept, logged or put in a reading, an error or a log line: only a digest of a
// refused one, to see it change.
import { Clock, Deferred, Effect, Match, Option, Predicate, PubSub, Result, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import type { QuotaRpc } from "../opencode/quota.ts"
import { decodeAnswer, fromUsage } from "./meters.ts"
import { logAccount } from "../log-account.ts"
import { renewLine, unreadAnswer, unreadOfStatus, USAGE_TIMEOUT_MS, type ClaimAnswer, type QuotaReading, type UnreadAnswer, type UnreadCause } from "../quota.ts"
import { digest, ownRefusedTokens, type RefusedTokens, type Source } from "../provider/source.ts"

export const USAGE_URL = "https://opencode.ai/inference/go/v1/usage"

/** A held reading younger than this answers `reading` without asking the endpoint again: the read interval while agents run. */
export const FRESH_MS = 60_000

/**
 * How long a caller waits for a read before it is answered as unread: under the pace's own bound (8 s), so a start
 * asking on a hanging meter is held, not failed open. The read goes on, and its end is kept for every path.
 */
export const ANSWER_WAIT_MS = 4_000

/**
 * Whether a good reading still answers at `now` without asking the endpoint: under FRESH_MS old, and no window it
 * read has reset since. A window past its reset is used up no longer (a limited rolling window reopens then), and
 * only a new read says how it stands: the pool asks again at the reset, never a FRESH_MS later.
 */
export const standsAt = (reading: QuotaReading, now: number): boolean =>
  now - reading.at < FRESH_MS &&
  !reading.windows.some((window) => Option.exists(Option.fromUndefinedOr(window.resetAt), (reset) => reset > reading.at && reset <= now))

/** A failed read answers every path for this long before the endpoint is asked again. */
export const RECHECK_MS = 60_000

/** While the meter cannot be read, the last good reading decides starts until it is this old; then they are held. */
export const STANDS_MS = 10 * 60_000

/** A meter that cannot be read: why, in a few words, when the last good reading was taken and when it is read again. */
export interface Unreadable {
  readonly credentialID: string
  readonly cause: string
  readonly lastGoodAt: Option.Option<number>
  readonly recheckAt: number
}

/** A failed read's cause in a few words: the status the endpoint answered, an answer that is no usage, or none in time. */
export const causeText = (unread: UnreadAnswer): string =>
  Option.match(Option.fromUndefinedOr(unread.httpStatus), {
    onSome: (status) => `the usage endpoint answered ${status}`,
    onNone: () => Match.value(unread.cause).pipe(
      Match.when("decode", () => "the usage answer did not read"),
      Match.when("network", () => `no answer from the usage endpoint in ${USAGE_TIMEOUT_MS / 1000} s`),
      Match.orElse((cause) => `the usage read failed (${cause})`),
    ),
  })

/** How long ago `at` was, in minutes (under one: seconds). */
const ageText = (ms: number) =>
  Match.value(ms).pipe(Match.when((age) => age < 60_000, (age) => `${Math.round(age / 1000)} s`), Match.orElse((age) => `${Math.round(age / 60_000)} min`))

/** A meter that cannot be read as the status says it: the cause, the last good reading's age and what it decides, the recheck. */
export const unreadableText = (meter: Unreadable, now: number): string => {
  const last = Option.match(meter.lastGoodAt, {
    onNone: () => "no good reading yet, so starts are held",
    onSome: (at) => Match.value(now - at < STANDS_MS).pipe(
      Match.when(true, () => `the last good reading, ${ageText(now - at)} old, decides starts until it is ${STANDS_MS / 60_000} min old`),
      Match.orElse(() => `the last good reading is ${ageText(now - at)} old, so starts are held`),
    ),
  })
  return `meter cannot be read (${meter.cause}): ${last}; rechecks ${formatNotificationTime(meter.recheckAt)}`
}

/** A refused key's appointment: when the pool looks at the integration's key again. */
export const SIGNIN_HOLD_MS = 60_000

/** What a read needs of the integration's login: its API key. */
export interface Login {
  readonly key: string
}

/** What every copy of the source in a process shares for each key: its good read, its failed read, its read in flight. */
export interface Meters {
  readonly good: Map<string, QuotaReading>
  readonly failed: Map<string, { readonly unread: UnreadAnswer; readonly recheckAt: number }>
  readonly inflight: Map<string, Deferred.Deferred<Result.Result<QuotaReading, UnreadAnswer>>>
}

/** A record one copy keeps alone: a test's, or a simulated world's. */
export const ownMeters = (): Meters => ({ good: new Map(), failed: new Map(), inflight: new Map() })

const METERS = Symbol.for("dotfiles-opencode.pool/go-meters")
const isMeters = (value: unknown): value is Meters =>
  Predicate.hasProperty(value, "good") && Predicate.hasProperty(value, "failed") && Predicate.hasProperty(value, "inflight")

/**
 * The process's record: every copy of the plugin (one per location, and those the plugin loader evaluates again)
 * reads the meter through it, so the process reads it once per FRESH_MS, not once per copy.
 */
export const processMeters = (): Meters =>
  Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, METERS)), (property) => Option.liftPredicate(property.value, isMeters)),
    () => {
      const fresh = ownMeters()
      Object.defineProperty(globalThis, METERS, { value: fresh })
      return fresh
    },
  )

export interface Options {
  /** What the copies of the source share, by key (`processMeters`); default this copy's own. */
  readonly meters?: Meters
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
    const url = Option.getOrElse(Option.fromUndefinedOr(options.url), () => USAGE_URL)
    const meters = Option.getOrElse(Option.fromUndefinedOr(options.meters), ownMeters)
    /** Each key's last good read of the endpoint, by its meter (`meterOf`). */
    const good = meters.good
    /** Each key's failed read, which answers until its recheck. */
    const failed = meters.failed
    const inflight = meters.inflight
    /** The meter each credential this copy was asked of reads: credentials of one key share it. */
    const named = new Map<string, string>()
    /**
     * A credential's meter in the shared record: the endpoint and a digest of its key, so every copy and every
     * credential of one key read it once (a key signed in twice is two credentials); none known, the credential's own.
     */
    const meterOf = (credentialID: string) =>
      options.login(credentialID).pipe(
        Effect.map(Option.match({ onNone: () => `${url} credential ${credentialID}`, onSome: (login) => `${url} key ${digest(login.key)}` })),
        Effect.catchCause(() => Effect.succeed(`${url} credential ${credentialID}`)),
        Effect.tap((meter) => Effect.sync(() => void named.set(credentialID, meter))),
      )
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
        const request = HttpClientRequest.get(url).pipe(HttpClientRequest.bearerToken(login.key))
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
              yield* Effect.logWarning(`dotfiles-opencode.pool: ${renewLine("OpenCode Go", Option.getOrElse(Option.fromUndefinedOr(options.host), () => "this host"))} opencode-go (the usage read of ${logAccount(credentialID)} came back ${Option.getOrElse(Option.fromUndefinedOr(answer.failure.httpStatus), () => "refused")})`)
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
    const shared = (credentialID: string, meter: string): Effect.Effect<Result.Result<QuotaReading, UnreadAnswer>> =>
      Effect.suspend(() => {
        const running = Option.fromUndefinedOr(inflight.get(meter))
        if (Option.isSome(running)) return Deferred.await(running.value)
        return Effect.gen(function* () {
          const done = yield* Deferred.make<Result.Result<QuotaReading, UnreadAnswer>>()
          inflight.set(meter, done)
          // The read runs on its own: a caller that stops waiting leaves it to answer the others.
          // It leaves the in-flight map before it answers, so a caller after the answer reads afresh.
          const settle = (result: Result.Result<QuotaReading, UnreadAnswer>) =>
            Effect.sync(() => { if (inflight.get(meter) === done) inflight.delete(meter) }).pipe(Effect.andThen(Deferred.succeed(done, result)))
          // A read is kept for every path (a failed one until its recheck), though no caller waited for its end.
          const kept = (read: Result.Result<QuotaReading, UnreadAnswer>) =>
            Effect.flatMap(Clock.currentTimeMillis, (at) => Effect.sync(() => {
              Result.match(read, {
                onSuccess: (reading) => {
                  good.set(meter, reading)
                  failed.delete(meter)
                },
                onFailure: (unread) => void failed.set(meter, { unread, recheckAt: at + Math.max(RECHECK_MS, Option.getOrElse(Option.fromUndefinedOr(unread.retryAfterMs), () => 0)) }),
              })
              return read
            }))
          yield* Effect.forkDetach(fetchUsage(credentialID).pipe(
            Effect.flatMap(kept),
            Effect.flatMap(settle),
            Effect.onInterrupt(() => settle(Result.fail(unreadAnswer("unknown")))),
          ))
          return yield* Deferred.await(done)
        })
      })

    /**
     * The key's read: a good one under FRESH_MS old none of whose windows has reset since (`standsAt`), a failed one
     * before its recheck, else the endpoint's (shared).
     */
    const current = (credentialID: string): Effect.Effect<Result.Result<QuotaReading, UnreadAnswer>> =>
      Effect.gen(function* () {
        const meter = yield* meterOf(credentialID)
        const now = yield* Clock.currentTimeMillis
        const fresh = Option.filter(Option.fromUndefinedOr(good.get(meter)), (reading) => standsAt(reading, now))
        if (Option.isSome(fresh)) return Result.succeed(fresh.value)
        const cached = Option.filter(Option.fromUndefinedOr(failed.get(meter)), (failure) => now < failure.recheckAt)
        if (Option.isSome(cached)) return Result.fail(cached.value.unread)
        const waited = yield* shared(credentialID, meter).pipe(Effect.timeoutOption(ANSWER_WAIT_MS))
        if (Option.isNone(waited)) return Result.fail(unreadAnswer("network"))
        return waited.value
      })

    /**
     * What the pool is told of a read. A good one is the reading. A refused key is unread (its sign-in hold). A meter
     * that cannot be read answers the last good reading while it is under STANDS_MS old; past that, or with none, a
     * reading that holds the key until the recheck (its windows carried from the last one): starts latch, never error.
     */
    const told = (credentialID: string, read: Result.Result<QuotaReading, UnreadAnswer>) =>
      Effect.gen(function* () {
        if (Result.isSuccess(read)) return { reading: read.success }
        if (read.failure.cause === "signed-out") return { unread: read.failure }
        const now = yield* Clock.currentTimeMillis
        const meter = Option.getOrElse(Option.fromUndefinedOr(named.get(credentialID)), () => "")
        const standing = Option.filter(Option.fromUndefinedOr(good.get(meter)), (reading) => now - reading.at < STANDS_MS)
        if (Option.isSome(standing)) return { reading: standing.value }
        // The failed read's recheck; while a read goes on past it, that read's end.
        const recheckAt = Option.getOrElse(
          Option.filter(Option.map(Option.fromUndefinedOr(failed.get(meter)), (failure) => failure.recheckAt), (at) => at > now),
          () => now + USAGE_TIMEOUT_MS,
        )
        const holding: QuotaReading = { at: now, windows: [], status: "rejected", refusal: { kind: "rate-limit", until: recheckAt, cause: causeText(read.failure), causeOnly: true } }
        return { reading: holding }
      })

    /** Each key whose last read failed (a refused one aside: its sign-in says it): why, its last good reading's time and the recheck. */
    const unreadable: Effect.Effect<ReadonlyArray<Unreadable>> = Effect.sync(() =>
      Array.from(named).flatMap(([credentialID, meter]) => Option.toArray(Option.map(Option.fromUndefinedOr(failed.get(meter)), (failure) => ({ credentialID, meter, failure })))).filter(({ failure }) => failure.unread.cause !== "signed-out").map(({ credentialID, meter, failure }) => ({
        credentialID,
        cause: causeText(failure.unread),
        lastGoodAt: Option.map(Option.fromUndefinedOr(good.get(meter)), (reading) => reading.at),
        recheckAt: failure.recheckAt,
      })))

    const rpc: Source["rpc"] = {
      claim: () => Effect.succeed<ClaimAnswer>({ outcome: "failed", message: "OpenCode Go has no resets to claim: its windows end by themselves" }),
      reading: ({ credentialID }) =>
        // A refused key's reading is its sign-in hold, kept when it was refused.
        Effect.flatMap(current(credentialID), (read) => told(credentialID, read)).pipe(
          Effect.map((answer) => Option.match(Option.orElse(Option.fromUndefinedOr(answer.reading), () => Option.fromUndefinedOr(held.get(credentialID))), {
            onNone: () => ({}), onSome: (reading) => ({ reading }),
          })),
        ),
      usage: ({ credentialID }) => Effect.flatMap(current(credentialID), (read) => told(credentialID, read)),
      published: Stream.fromPubSub(published),
    }

    return { rpc: rpc satisfies QuotaRpc, observe: keep, unreadable } satisfies Source
  })
