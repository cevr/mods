// The ChatGPT account's Codex quota, as the provider itself measures it: the
// same windows Codex CLI's /status shows, counting every place the account is
// used (this host, the workbox, Codex CLI, the ChatGPT apps). Three ways in,
// all from openai/codex (codex-rs):
// - GET https://chatgpt.com/backend-api/wham/usage with the login's bearer
//   token and `chatgpt-account-id` (backend-client/src/client/rate_limit_resets.rs:128-131,
//   headers in client.rs:367-385): `rate_limit.primary_window` and
//   `secondary_window`, each `used_percent`, `limit_window_seconds` and
//   `reset_at` in Unix seconds (codex-backend-openapi-models rate_limit_window_snapshot.rs).
// - The `x-codex-primary-used-percent`, `-window-minutes` and `-reset-at`
//   headers (and `secondary`) on a response (codex-api/src/rate_limits.rs:22-100).
// - A `codex.rate_limits` frame on the Responses websocket, the transport
//   OpenCode uses for ChatGPT (rate_limits.rs `parse_rate_limit_event`).
// It serves the pool what an auth plugin's quota RPC would (opencode/quota.ts's
// QuotaRpc), since OpenCode's ChatGPT login has none. A failed read is no
// reading, with its cause (status, error type): the pace fails open, never
// holds. A refused one (401, 403: the sign-in is dead, OpenCode's own refresh
// did not renew it) holds the login for a sign-in until its token changes. No
// token is kept or logged: only a digest of the refused one, to see it change.
import { Array as Arr, Cause, Clock, Effect, Hash, Option, PubSub, Result, Schema, Stream } from "effect"
import type { QuotaRpc } from "../opencode/quota.ts"
import { accountWide, renewLine, tracked, TRACKED_WINDOWS, unreadAnswer, unreadOfStatus, USAGE_TIMEOUT_MS, type ClaimAnswer, type QuotaReading, type QuotaWindow, type ResetCredit, type UnreadAnswer } from "../quota.ts"

export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"

/** The reset credits' list beside a usage endpoint (codex-rs backend-client rate_limit_resets.rs). */
export const creditsUrl = (usageUrl: string) => usageUrl.replace(/\/usage$/, "/rate-limit-reset-credits")

/**
 * Where a reset credit is consumed (codex-rs backend-client
 * rate_limit_resets.rs `consume_rate_limit_reset_credit_url`), with
 * `{ redeem_request_id, credit_id }`; `redeem_request_id` is the idempotency key.
 */
export const consumeUrl = (usageUrl: string) => `${creditsUrl(usageUrl)}/consume`

/** How long a claim has to answer. */
const CLAIM_TIMEOUT_MS = 25_000

const CODES: Readonly<Record<string, ClaimAnswer["outcome"]>> = {
  reset: "reset",
  nothing_to_reset: "nothing-to-reset",
  no_credit: "no-credit",
  already_redeemed: "already-redeemed",
}

/**
 * A consume's answer, by its status and body (`{ code, windows_reset }`,
 * codex-rs backend-client types.rs `ConsumeRateLimitResetCreditResponse`):
 * 401 or 403 is a refused login, 429 rate limited, any other failure or an
 * unknown code failed.
 */
export const claimOf = (status: number, body: unknown): ClaimAnswer => {
  if (status === 401 || status === 403) return { outcome: "signed-out", message: `the claim was refused: ${status}` }
  if (status === 429) return { outcome: "rate-limited", message: "ChatGPT is rate limiting resets" }
  if (status < 200 || status >= 300) return { outcome: "failed", message: `the claim answered ${status}` }
  const code = isRecord(body) ? body.code : undefined
  const outcome = typeof code === "string" ? CODES[code] : undefined
  if (outcome === undefined) return { outcome: "failed", message: `the claim's answer does not read: ${JSON.stringify(code) ?? "none"}` }
  const windows = isRecord(body) && finite(body.windows_reset) ? `${body.windows_reset} windows reset` : undefined
  return { outcome, ...(windows === undefined ? (outcome === "reset" ? {} : { message: String(code) }) : { message: windows }) }
}

/** A held reading younger than this answers `reading` without asking the endpoint again. */
export const FRESH_MS = 60_000

/**
 * A refused sign-in's appointment: when the pool looks at the login's token again. The same dead token renews the
 * hold from here, never sent; a new one (the owner signed in again) is read, and a reading lifts the hold.
 */
export const SIGNIN_HOLD_MS = 60_000

/** The error type a refusal's body names (`{ error: { code, type } }` or `{ detail: { code } }`): its code, else its type; never its message. */
const ErrorBody = Schema.Struct({
  error: Schema.optionalKey(Schema.Struct({ code: Schema.optionalKey(Schema.String), type: Schema.optionalKey(Schema.String) })),
  detail: Schema.optionalKey(Schema.Struct({ code: Schema.optionalKey(Schema.String) })),
})
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody))
export const errorTypeOf = (text: string): Option.Option<string> =>
  Option.flatMap(decodeErrorBody(text), (body) =>
    Option.firstSomeOf([
      Option.fromUndefinedOr(body.error?.code),
      Option.fromUndefinedOr(body.error?.type),
      Option.fromUndefinedOr(body.detail?.code),
    ]))

/** A 32-bit hash of an access token: enough to see it change, nothing to use. */
const digest = (access: string) => Hash.string(access)

/** What a read of the usage endpoint needs of one login: its access token and its ChatGPT account. */
export interface Login {
  readonly access: string
  readonly accountID?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

/** The pool's name for a window of `minutes`: the 5-hour and the weekly windows by their usual names. */
export const windowName = (minutes: number) => (minutes === 300 ? "5h" : minutes === 10_080 ? "7d" : `${minutes}m`)

// Codex reports a whole-second floor, not the instant the provider admits.
// Use the next second plus the one-ms margin used for a pace catch-up.
const resetAfter = (seconds: number) => (Math.floor(seconds) + 1) * 1_000 + 1

const window = (usedPercent: number, minutes: number | undefined, resetSeconds: number | undefined): QuotaWindow | undefined =>
  minutes === undefined || minutes <= 0
    ? undefined
    : {
        name: windowName(minutes),
        utilization: Math.min(Math.max(usedPercent / 100, 0), 1),
        ...(resetSeconds === undefined ? {} : { resetAt: resetAfter(resetSeconds) }),
      }

/**
 * A reading of `windows`, refused for its usage limit when the provider says
 * the limit is reached: until the last full window resets, else the first.
 */
const readingOf = (windows: ReadonlyArray<QuotaWindow>, now: number, reached: boolean): QuotaReading => {
  const full = windows.filter((w) => accountWide(w) && w.utilization >= 1).flatMap((w) => (w.resetAt === undefined ? [] : [w.resetAt]))
  const resets = windows.flatMap((w) => (w.resetAt === undefined ? [] : [w.resetAt]))
  const until = full.length ? Math.max(...full) : resets.length ? Math.min(...resets) : undefined
  return reached
    ? { at: now, status: "rejected", windows, refusal: { kind: "usage-limit", ...(until === undefined ? {} : { until }) } }
    : { at: now, status: "allowed", windows }
}

/** A usage answer's `rate_limit` windows, each named by its length and, for a model's own limit, `:<limit name>`. */
const usageWindows = (limit: unknown, scope?: string): ReadonlyArray<QuotaWindow> =>
  !isRecord(limit)
    ? []
    : [limit.primary_window, limit.secondary_window].flatMap((w) => {
        if (!isRecord(w) || !finite(w.used_percent) || !finite(w.limit_window_seconds)) return []
        const read = window(w.used_percent, Math.round(w.limit_window_seconds / 60), finite(w.reset_at) ? w.reset_at : undefined)
        return read === undefined ? [] : [scope === undefined ? read : { ...read, name: `${read.name}:${scope}` }]
      })

/** A window slot of a usage answer's `rate_limit` (codex-rs rate_limit_window_snapshot.rs): nullable, as the API answers an account without it. */
const WindowSlot = Schema.NullOr(
  Schema.Struct({
    used_percent: Schema.Finite,
    limit_window_seconds: Schema.Finite.check(Schema.isGreaterThan(0)),
    reset_at: Schema.optionalKey(Schema.Unknown),
  }),
)
const decodeSlot = Schema.decodeUnknownOption(WindowSlot)
const SLOTS = ["primary_window", "secondary_window"] as const
/** A rate limit's two window slots, each as it came: a key may be missing. */
const decodeSlots = Schema.decodeUnknownOption(Schema.Struct({ primary_window: Schema.optionalKey(Schema.Unknown), secondary_window: Schema.optionalKey(Schema.Unknown) }))
const decodeObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

/** The answer's key names, never a value: what a log may say of an answer that did not read. */
export const usageKeys = (body: Option.Option<unknown>): string =>
  Option.match(Option.flatMap(body, decodeObject), {
    onNone: () => "not an object",
    onSome: (object) => {
      const top = Arr.match(Object.keys(object).toSorted(), { onEmpty: () => "none", onNonEmpty: (keys) => keys.join(", ") })
      const limit = Option.flatMap(Option.fromUndefinedOr(object.rate_limit), decodeObject)
      const nested = Option.match(limit, {
        onNone: () => "",
        onSome: (entry) => `; rate_limit keys ${Arr.match(Object.keys(entry).toSorted(), { onEmpty: () => "none", onNonEmpty: (keys) => keys.join(", ") })}`,
      })
      return `keys ${top}${nested}`
    },
  })

/**
 * The tracked windows a usage answer says the account has none of. Its two
 * slots name every window it has: when both are present and read (each a
 * window or `null`), a tracked window (`5h`, `7d`) neither slot holds is
 * ABSENT, as for a plan with a weekly limit alone. A slot missing or in a
 * shape that does not read (`unrecognised`) leaves the unreported windows
 * UNKNOWN: it could be either.
 */
const slotsOf = (limit: { readonly primary_window?: unknown; readonly secondary_window?: unknown }, windows: ReadonlyArray<QuotaWindow>, now: number) => {
  const unrecognised = SLOTS.flatMap((slot) => Arr.filter([`rate_limit.${slot}`], () => Object.hasOwn(limit, slot) && Option.isNone(decodeSlot(limit[slot]))))
  const complete = SLOTS.every((slot) => Object.hasOwn(limit, slot) && Option.isSome(decodeSlot(limit[slot])))
  const absent = Arr.filter(
    TRACKED_WINDOWS.filter((name) => !windows.some((window) => window.name === name)).map((name) => ({ name, at: now })),
    () => complete,
  )
  return { unrecognised, absent }
}

/**
 * The usage endpoint's answer as a reading; anything else is none. Each
 * tracked window is REPORTED, ABSENT or UNKNOWN (`slotsOf`). A model's
 * own limit (`additional_rate_limits`, by its `limit_name`; codex-rs
 * backend-client types.rs) reads as windows scoped to it (`7d:<limit name>`),
 * which never hold the account. The reset credits' count comes along when the
 * answer carries it (`rate_limit_reset_credits.available_count`). An answer
 * with no tracked window read either way is a failed read.
 */
export const fromUsage = (body: unknown, now: number): QuotaReading | undefined => {
  if (!isRecord(body) || !isRecord(body.rate_limit)) return undefined
  const limit = body.rate_limit
  const windows = usageWindows(limit)
  const { unrecognised, absent } = slotsOf(Option.getOrElse(decodeSlots(limit), () => ({})), windows, now)
  if (!windows.some((item) => tracked(item.name)) && !absent.length) return undefined
  const additional = (Array.isArray(body.additional_rate_limits) ? body.additional_rate_limits : []).flatMap((extra) =>
    isRecord(extra) && typeof extra.limit_name === "string" && extra.limit_name !== "" ? usageWindows(extra.rate_limit, extra.limit_name) : [],
  )
  const read = readingOf([...windows, ...additional], now, limit.limit_reached === true || limit.allowed === false)
  const reading: QuotaReading = {
    ...read,
    usage: { at: now, samples: 1 },
    unrecognised,
    ...Arr.match(absent, { onEmpty: () => ({}), onNonEmpty: (absent) => ({ absent }) }),
  }
  const credits = body.rate_limit_reset_credits
  return isRecord(credits) && finite(credits.available_count)
    ? { ...reading, resets: { available: Math.max(0, credits.available_count), credits: [] } }
    : reading
}

/**
 * A reading with the account's reset credits as their list answers
 * (`wham/rate-limit-reset-credits`): each credit's id, status and expiry, what
 * a claim needs. A malformed list leaves the reading as it was. Reading them
 * never claims one.
 */
export const withCredits = (reading: QuotaReading, body: unknown): QuotaReading => {
  if (!isRecord(body) || !Array.isArray(body.credits)) return reading
  const credits = body.credits.flatMap((credit): ReadonlyArray<ResetCredit> => {
    if (!isRecord(credit) || typeof credit.id !== "string" || typeof credit.status !== "string") return []
    const expiresAt = typeof credit.expires_at === "string" ? Date.parse(credit.expires_at) : Number.NaN
    return [
      {
        id: credit.id,
        count: 1,
        usable: credit.status === "available",
        status: credit.status,
        ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
      },
    ]
  })
  const ends = credits.flatMap((credit) => (credit.usable && credit.expiresAt !== undefined ? [credit.expiresAt] : []))
  const available = finite(body.available_count) ? Math.max(0, body.available_count) : credits.filter((credit) => credit.usable).length
  return { ...reading, resets: { available, ...(ends.length === 0 ? {} : { nextExpiresAt: Math.min(...ends) }), credits } }
}

const number = (text: string | null | undefined) => {
  if (text === null || text === undefined || text.trim() === "") return undefined
  const value = Number(text)
  return Number.isFinite(value) ? value : undefined
}

/** A response's `x-codex-*` rate-limit headers as a reading; none when it carries none. */
export const fromHeaders = (header: (name: string) => string | null, now: number): QuotaReading | undefined => {
  const windows = (["primary", "secondary"] as const).flatMap((which) => {
    const used = number(header(`x-codex-${which}-used-percent`))
    if (used === undefined) return []
    const read = window(used, number(header(`x-codex-${which}-window-minutes`)), number(header(`x-codex-${which}-reset-at`)))
    return read === undefined ? [] : [read]
  })
  return windows.length ? readingOf(windows, now, windows.some((w) => w.utilization >= 1)) : undefined
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** A websocket frame as a reading, when it is a `codex.rate_limits` event; none otherwise. */
export const fromFrame = (frame: string, now: number): QuotaReading | undefined => {
  // Most frames are output deltas: only parse one that can be the event.
  if (!frame.includes("codex.rate_limits")) return undefined
  const parsed = parseJson(frame)
  if (parsed._tag === "None") return undefined
  const event = parsed.value
  if (!isRecord(event) || event.type !== "codex.rate_limits" || !isRecord(event.rate_limits)) return undefined
  const limits = event.rate_limits
  const windows = [limits.primary, limits.secondary].flatMap((w) => {
    if (!isRecord(w) || !finite(w.used_percent)) return []
    const read = window(w.used_percent, finite(w.window_minutes) ? w.window_minutes : undefined, finite(w.reset_at) ? w.reset_at : undefined)
    return read === undefined ? [] : [read]
  })
  return windows.length ? readingOf(windows, now, windows.some((w) => w.utilization >= 1)) : undefined
}

/** The ChatGPT quota source: the quota RPC the pool reads, and where the hooks hand it what a response showed. */
export interface Source {
  /** A QuotaRpc, typed as it answers. */
  readonly rpc: {
    readonly reading: (input: { readonly credentialID: string }) => Effect.Effect<{ readonly reading?: QuotaReading }>
    readonly usage: (input: { readonly credentialID: string }) => Effect.Effect<{ readonly reading?: QuotaReading; readonly unread?: UnreadAnswer }>
    readonly claim: (input: { readonly credentialID: string; readonly creditID: string; readonly requestID: string }) => Effect.Effect<ClaimAnswer>
    readonly published: Stream.Stream<{ readonly credentialID: string; readonly reading: QuotaReading }>
  }
  /** A reading a response or frame of the login `credentialID` carried. */
  readonly observe: (credentialID: string, reading: QuotaReading) => Effect.Effect<void>
}

/**
 * The refused token of each login, by its digest: one record for every copy of the plugin on the host (the host's
 * storage), so a dead token is sent and its renew line logged once in all, not once per copy.
 */
export interface RefusedTokens {
  /** The digest of the login's refused token, if one is recorded. */
  readonly get: (credentialID: string) => Effect.Effect<Option.Option<number>>
  /** Records `token` (a digest) as the login's refused one: whether this call recorded it, first of every copy. */
  readonly refuse: (credentialID: string, token: number) => Effect.Effect<boolean>
  /** The login reads again: its refused token is forgotten. */
  readonly clear: (credentialID: string) => Effect.Effect<void>
}

/** A record of refused tokens one copy keeps alone: a test's, or a host with no storage. */
export const ownRefusedTokens = (): RefusedTokens => {
  const refused = new Map<string, number>()
  return {
    get: (credentialID) => Effect.sync(() => Option.fromUndefinedOr(refused.get(credentialID))),
    refuse: (credentialID, token) => Effect.sync(() => {
      if (refused.get(credentialID) === token) return false
      refused.set(credentialID, token)
      return true
    }),
    clear: (credentialID) => Effect.sync(() => void refused.delete(credentialID)),
  }
}

export interface Options {
  /** Where the refused tokens are kept: shared by every copy of the plugin on the host; default this copy's own. */
  readonly refused?: RefusedTokens
  /** The login a credential id names, refreshed when it is about to expire; none when it is not a ChatGPT login. */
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
    const published = yield* PubSub.unbounded<{ readonly credentialID: string; readonly reading: QuotaReading }>()

    const keep = (credentialID: string, reading: QuotaReading) =>
      Effect.suspend(() => {
        const before = held.get(credentialID)
        if (before !== undefined && before.at > reading.at) return Effect.void
        held.set(credentialID, reading)
        return PubSub.publish(published, { credentialID, reading }).pipe(Effect.asVoid)
      })

    const headersOf = (login: Login) => ({
      authorization: `Bearer ${login.access}`,
      ...(login.accountID === undefined ? {} : { "chatgpt-account-id": login.accountID }),
      "user-agent": "codex-cli",
    })

    /** The digest of each login's refused token: its sign-in hold stands until the token the host resolves changes. */
    const refused = options.refused ?? ownRefusedTokens()

    /** A GET of `url` with the login's token and account: its JSON, or why there is none (no answer, a status and its error type). */
    const get = (url: string, login: Login): Effect.Effect<Result.Result<unknown, UnreadAnswer>> =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise((signal) =>
          send(url, {
            headers: headersOf(login),
            signal: AbortSignal.any([signal, AbortSignal.timeout(USAGE_TIMEOUT_MS)]),
          }),
        )
        if (!response.ok) {
          const errorType = errorTypeOf(yield* Effect.tryPromise(() => response.text()).pipe(Effect.orElseSucceed(() => "")))
          const cause = Option.match(Option.liftPredicate(response.status, (status) => status === 401 || status === 403), {
            onNone: () => unreadOfStatus(response.status), onSome: () => "signed-out" as const,
          })
          return Result.fail<UnreadAnswer>({
            ...unreadAnswer(cause),
            httpStatus: response.status,
            ...Option.match(errorType, { onNone: () => ({}), onSome: (type) => ({ errorType: type }) }),
          })
        }
        return yield* Effect.tryPromise(() => response.json()).pipe(
          Effect.map((body): Result.Result<unknown, UnreadAnswer> => Result.succeed(body)),
          Effect.orElseSucceed(() => Result.fail(unreadAnswer("decode"))),
        )
      }).pipe(Effect.orElseSucceed(() => Result.fail(unreadAnswer("network"))))

    /** A refused sign-in: the login is held for one (`signin`) until its token changes, its windows kept. */
    const refuseSignIn = (credentialID: string, login: Login, unread: UnreadAnswer) =>
      Effect.gen(function* () {
        // Said once per dead token, by the copy that recorded it first: every later read of it, in any copy, is
        // answered from the record, never sent.
        if (yield* refused.refuse(credentialID, digest(login.access))) yield* Effect.logWarning(`dotfiles-opencode.pool: ${renewLine("Codex", options.host ?? "this host")} (the usage read of ${credentialID} came back ${unread.httpStatus ?? "refused"}${Option.match(Option.fromUndefinedOr(unread.errorType), { onNone: () => "", onSome: (type) => ` (${type})` })})`)
        yield* holdSignIn(credentialID)
      })

    /** The login's sign-in hold, until the next appointment, its windows kept. */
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

    /**
     * A fresh read of the usage endpoint; none on any failure, a refusal or a
     * malformed answer. An account with reset credits has their list read too,
     * for what a claim needs; a failed list read keeps the count alone.
     */
    const fetchUsage = (credentialID: string): Effect.Effect<Result.Result<QuotaReading, UnreadAnswer>> =>
      Effect.gen(function* () {
        const found = Option.fromUndefinedOr(yield* options.login(credentialID))
        if (Option.isNone(found)) return Result.fail(unreadAnswer("signed-out"))
        const login = found.value
        // A sign-in refused on this very token is not asked again: a request on it would be refused the same.
        const dead = yield* refused.get(credentialID)
        if (Option.contains(dead, digest(login.access))) {
          yield* holdSignIn(credentialID)
          return Result.fail(unreadAnswer("signed-out"))
        }
        const url = options.url ?? USAGE_URL
        const answer = yield* get(url, login)
        if (Result.isFailure(answer)) {
          if (answer.failure.cause === "signed-out") yield* refuseSignIn(credentialID, login, answer.failure)
          return Result.fail(answer.failure)
        }
        if (Option.isSome(dead)) yield* refused.clear(credentialID)
        const raw = Option.some(answer.success)
        const now = yield* Clock.currentTimeMillis
        const usage = Option.fromUndefinedOr(fromUsage(answer.success, now))
        if (Option.isNone(usage)) {
          yield* Effect.logWarning(`dotfiles-opencode.pool: the ChatGPT usage answer did not read (${usageKeys(raw)}); the read counts as failed`)
          return Result.fail(unreadAnswer("decode"))
        }
        const reading =
          (usage.value.resets?.available ?? 0) > 0
            ? withCredits(usage.value, Result.getOrUndefined(yield* get(creditsUrl(url), login)))
            : usage.value
        yield* keep(credentialID, reading)
        return Result.succeed(reading)
      }).pipe(Effect.catchCause(() => Effect.succeed(Result.fail(unreadAnswer("unknown")))))

    /** Whether the login's sign-in was refused and its token has changed since: a new sign-in to read at once. */
    const signedInAgain = (credentialID: string, dead: Option.Option<number>) =>
      Option.match(dead, {
        onNone: () => Effect.succeed(false),
        onSome: (dead) => options.login(credentialID).pipe(
          Effect.map((login) => Option.exists(Option.fromUndefinedOr(login), (found) => digest(found.access) !== dead)),
          Effect.orElseSucceed(() => false),
        ),
      })

    /** Consume one credit; never fails, a failure is its outcome. */
    const claim = (input: { readonly credentialID: string; readonly creditID: string; readonly requestID: string }) =>
      Effect.gen(function* () {
        const login = yield* options.login(input.credentialID)
        if (login === undefined) return { outcome: "signed-out", message: "not a ChatGPT login" } satisfies ClaimAnswer
        const response = yield* Effect.tryPromise((signal) =>
          send(consumeUrl(options.url ?? USAGE_URL), {
            method: "POST",
            headers: { ...headersOf(login), "content-type": "application/json" },
            body: JSON.stringify({ redeem_request_id: input.requestID, credit_id: input.creditID }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(CLAIM_TIMEOUT_MS)]),
          }),
        )
        const body: unknown = response.ok ? yield* Effect.tryPromise(() => response.json()).pipe(Effect.orElseSucceed(() => undefined)) : undefined
        return claimOf(response.status, body)
      }).pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          return Effect.succeed<ClaimAnswer>({ outcome: "failed", message: error instanceof Error ? error.message : String(error) })
        }),
      )

    const rpc: Source["rpc"] = {
      claim,
      reading: ({ credentialID }) =>
        Effect.gen(function* () {
          const before = held.get(credentialID)
          const dead = yield* refused.get(credentialID)
          const again = yield* signedInAgain(credentialID, dead)
          const now = yield* Clock.currentTimeMillis
          const kept = Option.filter(Option.fromUndefinedOr(before), (reading) => !again && (Option.isSome(dead) || now - reading.at < FRESH_MS))
          if (Option.isSome(kept)) return { reading: kept.value }
          const reading = Result.getOrUndefined(yield* fetchUsage(credentialID)) ?? held.get(credentialID)
          return reading === undefined ? {} : { reading }
        }),
      usage: ({ credentialID }) =>
        fetchUsage(credentialID).pipe(
          Effect.map(Result.match({ onSuccess: (reading) => ({ reading }), onFailure: (unread) => ({ unread }) })),
        ),
      published: Stream.fromPubSub(published),
    }

    return { rpc: rpc satisfies QuotaRpc, observe: keep } satisfies Source
  })
