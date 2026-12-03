// The OpenCode Go key's limits, as the provider itself meters them for every
// host that uses the key (https://opencode.ai/docs/console/go/): GET
// `/inference/go/v1/usage` with `Authorization: Bearer <key>` answers
// `{ usage: { rolling, weekly, monthly } }`, each `{ status: "ok" | "rate-limited",
// percent, resetsAt }`. rolling is a 5-hour window that starts at first use, weekly
// resets Monday 00:00 UTC, monthly by the calendar month; past a limit the
// provider answers 429 (no extra usage). They read as the pool's `5h`, `7d` and
// `1mo` windows; a window rate-limited (or at 100%) refuses the key for its
// usage limit until the latest such reset. Nothing can reset a window early:
// the source claims nothing.
//
// It serves the pool what an auth plugin's quota RPC would (usage-source.ts).
// One key serves every host, so the meter is the fleet's: each host reads it,
// and while its agents run it reads it at most once per FRESH_MS (every
// dispatch asks; one read in flight answers all of them). The key is never
// kept, logged or put in a reading, an error or a log line: only a digest of a
// refused one, to see it change.
import { Clock, Deferred, Effect, Option, PubSub, Result, Schema, Stream } from "effect"
import type { QuotaRpc } from "../opencode/quota.ts"
import { MONTH_WINDOW, renewLine, unreadAnswer, unreadOfStatus, USAGE_TIMEOUT_MS, type ClaimAnswer, type QuotaReading, type QuotaWindow, type UnreadAnswer } from "../quota.ts"
import { digest, ownRefusedTokens, type RefusedTokens, type Source } from "../usage-source.ts"

export const USAGE_URL = "https://opencode.ai/inference/go/v1/usage"

/** A held reading younger than this answers `reading` without asking the endpoint again: the read interval while agents run. */
export const FRESH_MS = 60_000

/** A refused key's appointment: when the pool looks at the integration's key again. */
export const SIGNIN_HOLD_MS = 60_000

/** What a read needs of the integration's login: its API key. */
export interface Login {
  readonly key: string
}

/** The answer's windows, by the provider's names, as the pool names them. */
export const WINDOWS = [
  ["rolling", "5h"],
  ["weekly", "7d"],
  ["monthly", MONTH_WINDOW],
] as const

const Window = Schema.Struct({
  status: Schema.String,
  percent: Schema.Finite,
  resetsAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeWindow = Schema.decodeUnknownOption(Window)
const Answer = Schema.Struct({ usage: Schema.Record(Schema.String, Schema.Unknown) })
const decodeAnswer = Schema.decodeUnknownOption(Answer)

/** Why a window is limited: the provider says so, or it is used up. */
const limited = (window: typeof Window.Type) => window.status === "rate-limited" || window.percent >= 100

/**
 * The usage answer as a reading; none when no window reads. A window whose reset does not parse keeps its use; a
 * limited window refuses the key until the latest limited window's reset (none when no limited one names one).
 */
export const fromUsage = (body: unknown, now: number): QuotaReading | undefined =>
  Option.match(decodeAnswer(body), {
    onNone: () => undefined,
    onSome: ({ usage }) => {
      const read = WINDOWS.flatMap(([key, name]) =>
        Option.match(decodeWindow(usage[key]), {
          onNone: () => [],
          onSome: (window) => {
            const resetAt = Date.parse(window.resetsAt ?? "")
            const shown: QuotaWindow = {
              name,
              utilization: limited(window) ? 1 : Math.min(Math.max(window.percent / 100, 0), 1),
              ...(Number.isFinite(resetAt) ? { resetAt } : {}),
            }
            return [{ shown, limited: limited(window) }]
          },
        }),
      )
      if (read.length === 0) return undefined
      const windows = read.map((each) => each.shown)
      const ends = read.flatMap((each) => (each.limited && each.shown.resetAt !== undefined ? [each.shown.resetAt] : []))
      const base: QuotaReading = { at: now, windows, usage: { at: now, samples: 1 } }
      if (!read.some((each) => each.limited)) return { ...base, status: "allowed" }
      return { ...base, status: "rejected", refusal: { kind: "usage-limit", ...(ends.length === 0 ? {} : { until: Math.max(...ends) }) } }
    },
  })

export interface Options {
  /** Where refused keys are kept: shared by every copy of the plugin on the host; default this copy's own. */
  readonly refused?: RefusedTokens
  /** The key a credential id names; none when it is not an OpenCode Go key. */
  readonly login: (credentialID: string) => Effect.Effect<Login | undefined, unknown>
  /** The usage endpoint; another one for tests. */
  readonly url?: string
  /** How a request reaches the endpoint: the platform's `fetch`, or a test's network. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** This host's name, as the renew line says it. */
  readonly host?: string
}

export const make = (options: Options) =>
  Effect.gen(function* () {
    const send = options.fetch ?? fetch
    const held = new Map<string, QuotaReading>()
    const inflight = new Map<string, Deferred.Deferred<Result.Result<QuotaReading, UnreadAnswer>>>()
    const published = yield* PubSub.unbounded<{ readonly credentialID: string; readonly reading: QuotaReading }>()
    const refused = options.refused ?? ownRefusedTokens()

    const keep = (credentialID: string, reading: QuotaReading) =>
      Effect.suspend(() => {
        const before = held.get(credentialID)
        if (before !== undefined && before.at > reading.at) return Effect.void
        held.set(credentialID, reading)
        return PubSub.publish(published, { credentialID, reading }).pipe(Effect.asVoid)
      })

    /** The endpoint's answer: its JSON, or why there is none. Neither carries the key. */
    const get = (login: Login): Effect.Effect<Result.Result<unknown, UnreadAnswer>> =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise((signal) =>
          send(options.url ?? USAGE_URL, {
            headers: { authorization: `Bearer ${login.key}` },
            redirect: "manual",
            signal: AbortSignal.any([signal, AbortSignal.timeout(USAGE_TIMEOUT_MS)]),
          }),
        )
        if (!response.ok) {
          yield* Effect.tryPromise(() => response.body?.cancel() ?? Promise.resolve()).pipe(Effect.ignore)
          const cause = response.status === 401 || response.status === 403 ? "signed-out" : unreadOfStatus(response.status)
          return Result.fail<UnreadAnswer>({ ...unreadAnswer(cause), httpStatus: response.status })
        }
        return yield* Effect.tryPromise(() => response.json()).pipe(
          Effect.map((body): Result.Result<unknown, UnreadAnswer> => Result.succeed(body)),
          Effect.orElseSucceed(() => Result.fail(unreadAnswer("decode"))),
        )
      }).pipe(Effect.orElseSucceed(() => Result.fail(unreadAnswer("network"))))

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
        const found = Option.fromUndefinedOr(yield* options.login(credentialID))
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
              yield* Effect.logWarning(`dotfiles-opencode.pool: ${renewLine("OpenCode Go", options.host ?? "this host")} opencode-go (the usage read of ${credentialID} came back ${answer.failure.httpStatus ?? "refused"})`)
            yield* holdSignIn(credentialID)
          }
          return Result.fail(answer.failure)
        }
        if (Option.isSome(dead)) yield* refused.clear(credentialID)
        const reading = Option.fromUndefinedOr(fromUsage(answer.success, yield* Clock.currentTimeMillis))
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
        const running = inflight.get(credentialID)
        if (running !== undefined) return Deferred.await(running)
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
          const reading = Result.getOrUndefined(yield* shared(credentialID)) ?? held.get(credentialID)
          return reading === undefined ? {} : { reading }
        }),
      usage: ({ credentialID }) =>
        shared(credentialID).pipe(Effect.map(Result.match({ onSuccess: (reading) => ({ reading }), onFailure: (unread) => ({ unread }) }))),
      published: Stream.fromPubSub(published),
    }

    return { rpc: rpc satisfies QuotaRpc, observe: keep } satisfies Source
  })
