// A provider's quota as its auth plugin reads it: each window's use and
// reset, and why the provider refuses an account, if it does. The pool reads
// it over the quota protocol (opencode/quota.ts) and checks it here field by field.
import { Array as Arr, Match, Option, Result, Schema } from "effect"

/** Bound for the provider's usage read, including the body and optional reset credits. */
export const USAGE_TIMEOUT_MS = 10_000
/** The part of that read a first send waits for. Its result can still arrive in the background. */
export const FIRST_USAGE_WAIT_MS = 3_000
export const FIRST_USAGE_RETRY_MS = 60_000

/**
 * Why a usage read came back with no reading, by class: the endpoint rate
 * limited it (429), failed (5xx), refused it otherwise (another 4xx, an
 * untrusted endpoint), the login was signed out or had no good token (401),
 * the read did not complete (a network error, a timeout), or its answer did
 * not read (`decode`); `unknown` when the integration did not say.
 */
export const UnreadCause = Schema.Literals(["rate-limited", "server-error", "refused", "signed-out", "network", "decode", "unknown"])
export type UnreadCause = typeof UnreadCause.Type

/**
 * Why a usage read has no reading, as the quota RPC's `usage` answers it
 * beside `reading: null` (`unread`): its cause, and the wait the endpoint
 * asked for (its `retry-after`), when it named one.
 */
export const UnreadAnswer = Schema.Struct({
  cause: UnreadCause,
  retryAfterMs: Schema.optionalKey(Schema.Finite),
  /** The endpoint's HTTP status, when it answered one. */
  httpStatus: Schema.optionalKey(Schema.Finite),
  /** The error type its body named (`token_expired`), never its message. */
  errorType: Schema.optionalKey(Schema.String),
})
export type UnreadAnswer = typeof UnreadAnswer.Type

/** Whose sign-in a pool's logins are: the name of the provider whose accounts they are (its data's `name`). */
export type SignInProvider = string

/** The command that signs a login in (or renews one) on a host. */
export const SIGN_IN_COMMAND = "opencode auth login"

/**
 * What a dead sign-in asks of the owner, on `host`: the provider, the host and the command that renews it, never a
 * credential id. The one line a held request, a latched start and the log all say.
 */
export const renewLine = (provider: SignInProvider, host: string) => `the ${provider} sign-in on ${host} must be renewed: ${SIGN_IN_COMMAND}`

/** A usage read that came back with no reading (`UnreadAnswer`). */
export const UsageUnread = Schema.TaggedStruct("UsageUnread", UnreadAnswer.fields)
export type UsageUnread = typeof UsageUnread.Type

/** A usage read: the reading, or why there is none. */
export type UsageRead = Result.Result<QuotaReading, UsageUnread>

/** Why a read of `cause` has no reading, with the wait its endpoint asked for, if any. */
export const unreadAnswer = (cause: UnreadCause, wait: Option.Option<number> = Option.none()): UnreadAnswer =>
  Option.match(wait, { onNone: () => ({ cause }), onSome: (retryAfterMs) => ({ cause, retryAfterMs }) })

/** An unread read of `cause`, with the wait its endpoint asked for, if any. */
export const unread = (cause: UnreadCause, wait: Option.Option<number> = Option.none()): UsageRead =>
  Result.fail(UsageUnread.make(unreadAnswer(cause, wait)))

/** A `retry-after` header (seconds, or an HTTP date) as a wait in ms from `now`; none when it names none. */
export const retryAfterMs = (header: Option.Option<string>, now: number): Option.Option<number> =>
  Option.flatMap(Option.filter(Option.map(header, (text) => text.trim()), (text) => text !== ""), (text) =>
    Option.orElse(
      Option.map(Option.filter(Option.some(Number(text)), (seconds) => Number.isFinite(seconds) && seconds >= 0), (seconds) => seconds * 1000),
      () => Option.map(Option.filter(Option.some(Date.parse(text)), Number.isFinite), (at) => Math.max(at - now, 0)),
    ),
  )

/** The class of a usage endpoint's answer that is neither a reading nor a 401. */
export const unreadOfStatus = (status: number): UnreadCause =>
  Match.value(status).pipe(
    Match.when(429, (): UnreadCause => "rate-limited"),
    Match.when((code) => code >= 500, (): UnreadCause => "server-error"),
    Match.orElse((): UnreadCause => "refused"),
  )

/** A login last failed to return a usage reading; `nextTryAt` bounds when the next read is tried. */
export const UsageReadFailure = Schema.Struct({
  failedAt: Schema.Finite,
  nextTryAt: Schema.Finite,
  /** Consecutive rate-limited usage reads behind this failure, from 1; absent for another cause or an older record. */
  tries: Schema.optionalKey(Schema.Number),
})
export type UsageReadFailure = typeof UsageReadFailure.Type

/** The longest back-off floor between consecutive rate-limited usage reads: 120 s. */
export const USAGE_BACKOFF_MAX_MS = 2 * FIRST_USAGE_RETRY_MS

/**
 * How long a failed usage read waits before the next one. A rate-limited read
 * waits for the longer of what its endpoint asked (`asked`, its `retry-after`)
 * and its back-off floor: 60 s after the first in a row (`tries` from 1),
 * doubling to 120 s after the next and capped there. Any other cause waits what
 * it asked for, else 60 s, as before.
 */
export const usageBackoffMs = (asked: Option.Option<number>, tries: number, rateLimited: boolean): number => {
  if (!rateLimited) return Option.getOrElse(asked, () => FIRST_USAGE_RETRY_MS)
  const floor = Math.min(FIRST_USAGE_RETRY_MS * 2 ** Math.max(tries - 1, 0), USAGE_BACKOFF_MAX_MS)
  return Math.max(Option.getOrElse(asked, () => 0), floor)
}

export const QuotaStatus = Schema.Literals(["allowed", "allowed_warning", "rejected"])
export type QuotaStatus = typeof QuotaStatus.Type

export const QuotaWindow = Schema.Struct({
  /**
   * `5h`, `7d`, or a provider's own name for another window. A window of one
   * model's own is `<window>:<model>` (`7d:<model>`): it counts that model's use
   * on top of the account's windows, and limits only that model (`scopeOf`).
   */
  name: Schema.String,
  /** 0 to 1. */
  utilization: Schema.Number,
  /** Epoch ms. */
  resetAt: Schema.optionalKey(Schema.Number),
  /**
   * For a model's own window: its whole allowance as a share of the account's
   * weekly window (0 to 1), as the usage endpoint's `weekly_scoped_shares`
   * says (`allowance_percent_of_weekly`).
   */
  ofWeekly: Schema.optionalKey(Schema.Number),
  /**
   * For a model's own window: the share of the account's weekly window its use
   * took (0 to 1), as the endpoint reports it (`used_percent_of_weekly`).
   */
  weeklyUsed: Schema.optionalKey(Schema.Number),
  /**
   * When this window (its use, reset and shares) was read, when not with the
   * reading that holds it: set only by `carryOver` when carrying a window from
   * an older reading so a fresh reading never makes it look fresh (resets.ts
   * `freshView`). Fresh header or usage readers must leave `at` unset.
   */
  at: Schema.optionalKey(Schema.Number),
})
export type QuotaWindow = typeof QuotaWindow.Type

export const RefusalKind = Schema.Literals(["usage-limit", "rate-limit", "unauthorized", "signin"])

/** What a refusal holds: the whole account, or the request's model on it alone. */
export const RefusalScope = Schema.Literals(["account", "model"])
export type RefusalScope = typeof RefusalScope.Type

/**
 * How long the pool remembers that an account refused a model (`refusesModel`): that model is held on that account
 * alone for so long, and the account serves its other models meanwhile. A refusal of this class (a region, a plan
 * that lacks the model) does not pass within the hour; a day keeps a fleet from trying it again on every start.
 */
export const MODEL_REFUSAL_MS = 24 * 60 * 60 * 1000

/**
 * A provider's refusal of a request, by what would change its answer: the pool's own model of it. Each provider turns
 * its wire answer into one (its host side's `refusal`, cmd/pool/host.ts); the pool decides on this alone.
 */
export const Refusal = Schema.TaggedUnion({
  /** Time changes it: a quota or rate limit, on the login or on the request's model alone. */
  Limit: { scope: RefusalScope },
  /** The login: its sign-in is no longer good; another login may serve. */
  SignIn: {},
  /** The login may not use the request's model; another login may. */
  Forbidden: {},
  /** The host's region: the model is unavailable from this host, on every login; no login or wait changes it. */
  Region: {},
  /** An answer the provider does not recognise: nothing is held, and its type is logged once. */
  Unrecognised: {},
})
export type Refusal = typeof Refusal.Type

/** A region refusal in the pool's words: whose it is, and that nothing a login or a wait does changes it. */
export const regionWords = (pool: string, model: string) =>
  `${pool} refuses ${model} from this host's region; no login or wait changes that; use another model or another host`

/** The rate-limit headers a response carries, by NAME only (never a value): what a hold's log line says it read. */
export const rateLimitHeaderNames = (names: Iterable<string>): ReadonlyArray<string> =>
  Array.from(names, (name) => name.toLowerCase()).filter((name) => /ratelimit|retry-after|should-retry/u.test(name)).toSorted()

export type RefusalKind = typeof RefusalKind.Type

/** Why an account cannot take a request now, until when (epoch ms), and the cause in a few words when known. */
export const QuotaRefusal = Schema.Struct({
  kind: RefusalKind,
  until: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.String),
  /** True when no provider refusal recorded the kind: rows show the cause alone. */
  causeOnly: Schema.optionalKey(Schema.Boolean),
})
export type QuotaRefusal = typeof QuotaRefusal.Type

/** The stored marker for a hold whose kind no provider refusal recorded, when true; an empty object otherwise. */
export const causeOnlyMark = (causeOnly?: boolean): { readonly causeOnly?: true } =>
  Option.match(Option.filter(Option.some(true as const), () => causeOnly === true), {
    onNone: () => ({}),
    onSome: () => ({ causeOnly: true as const }),
  })

/**
 * Whether a cause is one a provider's usage meter records for a failed read (the
 * words of its usage reader's causeText): holds and readings written before they
 * carried causeOnly keep their kind from the failed read, not a provider refusal.
 */
export const failedUsageReadCause = (cause?: string): boolean =>
  Option.match(Option.fromUndefinedOr(cause), {
    onNone: () => false,
    onSome: (text) =>
      text.startsWith("the usage endpoint answered ") ||
      text === "the usage answer did not read" ||
      text.startsWith("no answer from the usage endpoint in ") ||
      text.startsWith("the usage read failed ("),
  })

/**
 * A reset's kind as it is stored: a name the core does not know (`provider/domain.ts`
 * holds the same). Which names there are, and what each reads as, is the
 * provider's data; a name once stored is never renamed.
 */
export const ResetKind = Schema.NonEmptyString
export type ResetKind = typeof ResetKind.Type

/**
 * One grant of rate-limit resets: a provider's grant (`count` resets left on
 * it) or a single reset credit (one reset). `id` is what a claim names;
 * it is an opaque grant id, not a credential. `usable` when it can be claimed
 * now (not paused, not spent, not expired); `expiresAt` in epoch ms.
 */
export const ResetCredit = Schema.Struct({
  id: Schema.String,
  count: Schema.Number,
  usable: Schema.Boolean,
  status: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.Number),
  /**
   * The windows a claim empties, as the provider names them (a grant may clear
   * the 5-hour window and a model's own week but not the weekly one).
   */
  clears: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Its kind, when the reading names one. */
  kind: Schema.optionalKey(ResetKind),
  /**
   * A claim gives back to the weekly window what the model's own week used of
   * it (the provider's `gives_back_weekly`: such a reset empties the model's
   * week and takes the model's part of the weekly use off it; the weekly reset stays).
   */
  givesBack: Schema.optionalKey(Schema.Boolean),
  /** It can be claimed only once the account is at a limit it clears (the provider's `use_requires_limit`, true unless said). */
  requiresLimit: Schema.optionalKey(Schema.Boolean),
  /** Paused by the provider: not claimable until it resumes. */
  paused: Schema.optionalKey(Schema.Boolean),
})
export type ResetCredit = typeof ResetCredit.Type

/**
 * The resets an account holds: how many it can claim now, when the soonest
 * usable one expires, and each grant as listed (none when only the count was read).
 */
export const QuotaResets = Schema.Struct({
  /**
   * When they were read, when not with the reading that holds them: a reading
   * that carries them over from an older one (`carryOver`) names the older's time.
   */
  at: Schema.optionalKey(Schema.Number),
  available: Schema.Number,
  nextExpiresAt: Schema.optionalKey(Schema.Number),
  credits: Schema.Array(ResetCredit),
})
export type QuotaResets = typeof QuotaResets.Type

/**
 * What a claim of a reset came to, in one vocabulary for both providers:
 * `reset` (the windows were emptied), `nothing-to-reset` (not limited),
 * `no-credit` (none left, or ineligible), `already-redeemed` (this request id
 * was claimed before), `cooldown`, `rate-limited`, `unconfirmed` (the
 * provider could not say), `signed-out` (the login was refused), `failed` (no
 * answer, or one that does not read).
 */
export const ClaimOutcome = Schema.Literals([
  "reset",
  "nothing-to-reset",
  "no-credit",
  "already-redeemed",
  "cooldown",
  "rate-limited",
  "unconfirmed",
  "signed-out",
  "failed",
])
export type ClaimOutcome = typeof ClaimOutcome.Type

/** The quota RPC's `claim` answer: the outcome, and the provider's own word when it had one. */
export const ClaimAnswer = Schema.Struct({ outcome: ClaimOutcome, message: Schema.optionalKey(Schema.String) })
export type ClaimAnswer = typeof ClaimAnswer.Type

/** Two successful snapshots distinguish an unreported scope from a single incomplete usage response. */
export const SCOPE_REPORT_SAMPLES = 2
const UsageEvidence = Schema.Struct({ at: Schema.Finite, samples: Schema.Literals([1, SCOPE_REPORT_SAMPLES]) })

/**
 * The account-wide windows the pool holds and paces by, in every provider's
 * reading: the 5-hour and the weekly one. Any other account-wide window a
 * provider reports is shown, never binding (`windowReading`).
 */
export const TRACKED_WINDOWS = ["5h", "7d"] as const
export type TrackedWindow = (typeof TRACKED_WINDOWS)[number]

/**
 * A calendar month's account-wide window (a provider's `monthly` limit). Not a TRACKED window: it holds a start at
 * its own even line over the month before its reset (pace.ts), and at its limit through the reading's refusal.
 */
export const MONTH_WINDOW = "1mo"

/**
 * A tracked window the provider's successful usage answer says this account
 * does not have (a window field answered `null`, or window slots that hold no
 * window of that length), and when it said so. Only a
 * usage endpoint's whole answer establishes one; a response's headers never do.
 */
export const AbsentWindow = Schema.Struct({ name: Schema.String, at: Schema.Finite })
export type AbsentWindow = typeof AbsentWindow.Type

export const QuotaReading = Schema.Struct({
  at: Schema.Number,
  /** The latest successful usage endpoint sample and the number of distinct confirmed samples (capped at two). */
  usage: Schema.optionalKey(UsageEvidence),
  /** The tracked windows the usage endpoint said the account has none of (`AbsentWindow`), each with its own time. */
  absent: Schema.optionalKey(Schema.Array(AbsentWindow)),
  /**
   * The usage answer's fields that hold a window in a shape the reader does not
   * know (`five_hour`, `rate_limit.primary_window`), by the provider's name:
   * what the status names so a person sees the shape changed. Their windows read UNKNOWN.
   */
  unrecognised: Schema.optionalKey(Schema.Array(Schema.String)),
  status: Schema.optionalKey(QuotaStatus),
  windows: Schema.Array(QuotaWindow),
  refusal: Schema.optionalKey(QuotaRefusal),
  /** The account's rate-limit resets, when the reading read them (a usage endpoint's; never a response's headers). */
  resets: Schema.optionalKey(QuotaResets),
})
export type QuotaReading = typeof QuotaReading.Type

/** The model a window is scoped to (`7d:Kite` → `Kite`); none for a window of the whole account. */
export const scopeOf = (name: string): string | undefined => {
  const at = name.indexOf(":")
  return at < 0 ? undefined : name.slice(at + 1)
}

/** Whether a window counts against the whole account: every model's requests, and so every placement. */
export const accountWide = (window: QuotaWindow): boolean => scopeOf(window.name) === undefined

/** Whether a window is one the pool holds and paces by (`TRACKED_WINDOWS`). */
export const tracked = (name: string): name is TrackedWindow => TRACKED_WINDOWS.some((each) => each === name)

/** REPORTED: the provider read this window's use (and, when it runs, its reset). */
export const Reported = Schema.TaggedStruct("Reported", { window: QuotaWindow })
/** ABSENT: the provider's successful answer said the account has no such window, at `at`. It imposes nothing. */
export const Absent = Schema.TaggedStruct("Absent", { at: Schema.Finite })
/**
 * UNKNOWN: not read yet, the read failed, the field was missing, or its shape
 * did not read (`unrecognised` names that field). Never ABSENT, never room.
 */
export const Unknown = Schema.TaggedStruct("Unknown", { unrecognised: Schema.Array(Schema.String) })
/** One window of an account's reading, in exactly one of three states. */
export const WindowReading = Schema.Union([Reported, Absent, Unknown])
export type WindowReading = typeof WindowReading.Type

/**
 * The state of the window `name` in `reading`: REPORTED when the reading holds
 * it, ABSENT when the usage endpoint said there is none, else UNKNOWN. A
 * reading that holds a window and calls it absent cannot be built (`asReading`
 * drops the contradiction), and the reported one wins here.
 */
export const windowReading = (reading: QuotaReading, name: string): WindowReading =>
  Option.match(Option.fromUndefinedOr(reading.windows.find((window) => window.name === name)), {
    onSome: (window) => Reported.make({ window }),
    onNone: () =>
      Option.match(Option.fromUndefinedOr(absencesIn(reading).find((absent) => absent.name === name)), {
        onSome: (absent) => Absent.make({ at: absent.at }),
        onNone: () => Unknown.make({ unrecognised: unreadIn(reading) }),
      }),
  })

/** An account's window `name`: UNKNOWN while the account has no reading yet. */
export const accountWindow = (account: { readonly reading?: QuotaReading }, name: string): WindowReading =>
  Option.match(Option.fromUndefinedOr(account.reading), {
    onNone: () => Unknown.make({ unrecognised: [] }),
    onSome: (reading) => windowReading(reading, name),
  })

/** The absences a reading holds, none when it says nothing of them. */
const absencesIn = (reading: Pick<QuotaReading, "absent">): ReadonlyArray<AbsentWindow> => Option.getOrElse(Option.fromUndefinedOr(reading.absent), () => [])
/** The usage fields a reading could not read, none when it says nothing of them. */
const unreadIn = (reading: Pick<QuotaReading, "unrecognised">): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(reading.unrecognised), () => [])

/**
 * Whether a window scoped to `scope` (a model's display name, `Kite`) limits
 * the model `modelID` (`vendor-kite-5-2`): its id names the scope's words.
 */
export const limitsModel = (scope: string, modelID: string): boolean => {
  const id = modelID.toLowerCase()
  return scope
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter((word) => word !== "")
    .every((word) => id.includes(word))
}

const usageEvidence = (previous: Option.Option<typeof UsageEvidence.Type>, incoming: Option.Option<typeof UsageEvidence.Type>) =>
  Option.match(previous, {
    onNone: () => incoming,
    onSome: (held) => incoming.pipe(
      Option.filter((next) => next.at > held.at),
      Option.map((next) => UsageEvidence.make({ at: next.at, samples: SCOPE_REPORT_SAMPLES })),
      Option.orElse(() => previous),
    ),
  })

/** A list field of a reading, empty when the reading has none. */

/** Whether a held window is still carried while the new reading cannot say: one model's own (its existence outlives a reading), or a tracked one until its own reset passes. */
const carried = (window: QuotaWindow, next: QuotaReading): boolean =>
  !accountWide(window) || Option.exists(Option.fromUndefinedOr(window.resetAt), (resetAt) => resetAt > next.at)

/**
 * A reading taken over `held`, window by window. A window `next` REPORTS or
 * calls ABSENT takes that state at this read: a limit that comes back binds
 * at once, one removed drops its hold and pace at once. A window `next` cannot
 * speak to (UNKNOWN: a response's headers carry no model's window and no
 * absence, a usage answer may miss a field) keeps its last state with the time
 * it was read: a model's own window for good (an old time or a passed reset
 * makes it unusable as evidence, not an optional limit), an account-wide
 * window until its own reset passes (one the pool does not pace by stays
 * shown, never binding), an absence with its own time (`evidenceGap`
 * asks for it fresh). The resets that only a usage endpoint reads are kept
 * the same way while `next` has none of its own.
 */
export const carryOver = (held: QuotaReading | undefined, next: QuotaReading): QuotaReading => {
  if (held === undefined) return next
  const named = new Set(next.windows.map((window) => window.name))
  const said = new Set([...named, ...absencesIn(next).map((absent) => absent.name)])
  // Carried windows and resets keep the time they were read: a claim no one asked for needs each fresh (resets.ts `freshView`).
  const kept = held.windows
    .filter((window) => !said.has(window.name) && carried(window, next))
    .map((window) => ({ ...window, at: Option.getOrElse(Option.fromUndefinedOr(window.at), () => held.at) }))
  const absent = [...absencesIn(next), ...absencesIn(held).filter((entry) => !said.has(entry.name))]
  const resets = Option.fromUndefinedOr(held.resets).pipe(
    Option.filter(() => Option.isNone(Option.fromUndefinedOr(next.resets))),
    Option.map((resets) => ({ ...resets, at: Option.getOrElse(Option.fromUndefinedOr(resets.at), () => held.at) })),
  )
  const usage = usageEvidence(Option.fromUndefinedOr(held.usage), Option.fromUndefinedOr(next.usage))
  // A whole usage answer says what it could not read (`unrecognised`, maybe empty); a response's headers say nothing of it.
  const unrecognised = Option.orElse(Option.fromUndefinedOr(next.unrecognised), () => Option.fromUndefinedOr(held.unrecognised))
  const same = absent.length === absencesIn(next).length && Option.isSome(unrecognised) === Option.isSome(Option.fromUndefinedOr(next.unrecognised))
  if (kept.length === 0 && Option.isNone(resets) && Option.isNone(usage) && same) return next
  const { absent: _absent, unrecognised: _unrecognised, ...rest } = next
  return {
    ...rest,
    windows: [...next.windows, ...kept],
    ...Arr.match(absent, { onEmpty: () => ({}), onNonEmpty: (absent) => ({ absent }) }),
    ...Option.match(unrecognised, { onNone: () => ({}), onSome: (unrecognised) => ({ unrecognised }) }),
    ...Option.match(resets, { onNone: () => ({}), onSome: (resets) => ({ resets }) }),
    ...Option.match(usage, { onNone: () => ({}), onSome: (usage) => ({ usage }) }),
  }
}

const isRefusalKind = Schema.is(RefusalKind)
const isStatus = Schema.is(QuotaStatus)
const isKind = Schema.is(ResetKind)
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

const asUsage = Schema.decodeUnknownOption(UsageEvidence)
const asFinite = Schema.decodeUnknownOption(Schema.Finite)
const asAbsent = Schema.decodeUnknownOption(Schema.Array(AbsentWindow))
const asNames = Schema.decodeUnknownOption(Schema.Array(Schema.String))
const asCause = Schema.decodeUnknownOption(Schema.NonEmptyString)

/**
 * The absences an RPC reading claims, each of a tracked window, none after the
 * reading's own time and none of a window it reports (a contradiction reads
 * UNKNOWN). A reading from a host at 04287dc0 says `fiveHourAbsentAt`: the same
 * absence of the 5-hour window. Anything else is no absence: UNKNOWN, never ABSENT.
 */
const absencesOf = (absent: Option.Option<ReadonlyArray<AbsentWindow>>, legacyAt: Option.Option<number>, at: number, windows: ReadonlyArray<QuotaWindow>): ReadonlyArray<AbsentWindow> => {
  const legacy = Option.map(legacyAt, (absentAt) => [AbsentWindow.make({ name: "5h", at: absentAt })])
  const claimed = Option.getOrElse(Option.orElse(absent, () => legacy), () => [])
  return Arr.dedupeWith(
    claimed.filter((absent) => tracked(absent.name) && absent.at <= at && !windows.some((window) => window.name === absent.name)),
    (left, right) => left.name === right.name,
  )
}

/** Resets from another plugin, checked field by field; a malformed credit is left out. */
const asResets = (value: unknown): QuotaResets | undefined => {
  if (!isRecord(value) || !finite(value.available) || !Array.isArray(value.credits)) return undefined
  const credits = value.credits.flatMap((credit): ReadonlyArray<ResetCredit> =>
    isRecord(credit) && typeof credit.id === "string" && finite(credit.count) && typeof credit.usable === "boolean"
      ? [
          {
            id: credit.id,
            count: credit.count,
            usable: credit.usable,
            ...(typeof credit.status === "string" ? { status: credit.status } : {}),
            ...(finite(credit.expiresAt) ? { expiresAt: credit.expiresAt } : {}),
            ...(Array.isArray(credit.clears) ? { clears: credit.clears.filter((name) => typeof name === "string") } : {}),
            ...(isKind(credit.kind) ? { kind: credit.kind } : {}),
            ...(typeof credit.givesBack === "boolean" ? { givesBack: credit.givesBack } : {}),
            ...(typeof credit.requiresLimit === "boolean" ? { requiresLimit: credit.requiresLimit } : {}),
            ...(typeof credit.paused === "boolean" ? { paused: credit.paused } : {}),
          },
        ]
      : [],
  )
  return {
    ...(finite(value.at) ? { at: value.at } : {}),
    available: value.available,
    ...(finite(value.nextExpiresAt) ? { nextExpiresAt: value.nextExpiresAt } : {}),
    credits,
  }
}

/**
 * A reading from another plugin, checked field by field: RPC output is
 * untyped JSON. A malformed reading is dropped, a malformed window or refusal
 * is left out, and a window's use is clamped to 0..1. Nothing is trusted.
 */
export function asReading(value: unknown): QuotaReading | undefined {
  if (!isRecord(value)) return undefined
  if (!finite(value.at) || !Array.isArray(value.windows)) return undefined
  const windows: Array<QuotaWindow> = []
  for (const window of value.windows) {
    if (!isRecord(window)) continue
    if (typeof window.name !== "string" || !finite(window.utilization)) continue
    windows.push({
      name: window.name,
      utilization: Math.min(Math.max(window.utilization, 0), 1),
      ...(finite(window.resetAt) ? { resetAt: window.resetAt } : {}),
      ...(finite(window.ofWeekly) && window.ofWeekly > 0 ? { ofWeekly: Math.min(window.ofWeekly, 1) } : {}),
      ...(finite(window.weeklyUsed) && window.weeklyUsed >= 0 ? { weeklyUsed: Math.min(window.weeklyUsed, 1) } : {}),
      ...(finite(window.at) ? { at: window.at } : {}),
    })
  }
  const refusal = value.refusal
  const status = value.status
  const resets = asResets(value.resets)
  const usage = asUsage(value.usage)
  const absent = absencesOf(asAbsent(value.absent), asFinite(value.fiveHourAbsentAt), value.at, windows)
  const unrecognised = asNames(value.unrecognised)
  return {
    at: value.at,
    ...Arr.match(absent, { onEmpty: () => ({}), onNonEmpty: (absent) => ({ absent }) }),
    ...Option.match(unrecognised, { onNone: () => ({}), onSome: (unrecognised) => ({ unrecognised }) }),
    ...Option.match(usage, { onNone: () => ({}), onSome: (usage) => ({ usage }) }),
    ...(isStatus(status) ? { status } : {}),
    windows,
    ...(isRecord(refusal) && isRefusalKind(refusal.kind)
      ? { refusal: { kind: refusal.kind, ...(finite(refusal.until) ? { until: refusal.until } : {}), ...Option.match(asCause(refusal.cause), { onNone: () => ({}), onSome: (cause) => ({ cause }) }), ...causeOnlyMark(refusal.causeOnly === true || failedUsageReadCause(asCause(refusal.cause).pipe(Option.getOrUndefined))) } }
      : {}),
    ...(resets === undefined ? {} : { resets }),
  }
}

/**
 * The quota RPC a provider's auth plugin serves for its integration: the
 * newest reading it holds of a login, a fresh read of the login's usage
 * endpoint, a claim of one of its resets (`claim`: the reset `creditID`
 * names, under the idempotency key `requestID`; never called by a read), and
 * each reading as it comes. The wire contract, kept byte for byte.
 */
export function quotaProtocol(integrationID: string) {
  const credential = {
    type: "object",
    properties: { credentialID: { type: "string" } },
    required: ["credentialID"],
  } as const
  const answer = { type: "object", properties: { reading: {} } } as const
  // A usage read with no reading says why beside `reading: null` (`UnreadAnswer`).
  const usage = {
    type: "object",
    properties: { reading: {}, unread: { type: "object", properties: { cause: { type: "string" }, retryAfterMs: { type: "number" } }, required: ["cause"] } },
  } as const
  const claim = {
    type: "object",
    properties: { credentialID: { type: "string" }, creditID: { type: "string" }, requestID: { type: "string" } },
    required: ["credentialID", "creditID", "requestID"],
  } as const
  return {
    id: `credential-quota.${integrationID}`,
    methods: {
      reading: { input: credential, output: answer },
      usage: { input: credential, output: usage },
      claim: { input: claim, output: { type: "object", properties: { outcome: { type: "string" }, message: { type: "string" } } } },
    },
    events: {
      reading: {
        schema: {
          type: "object",
          properties: { credentialID: { type: "string" }, reading: {} },
          required: ["credentialID", "reading"],
        },
      },
    },
  } as const
}
