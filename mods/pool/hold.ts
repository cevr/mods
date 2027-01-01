import { Array as Arr, Option, Order, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { logAccount } from "./log-account.ts"
import { type QuotaReading, RefusalKind } from "./quota.ts"

/** No recovered refusal is allowed to extend beyond a weekly window; a spent window's hold is bounded by its reset instead (`withinWindow`). */
export const MAX_REFUSAL = 7 * 24 * 60 * 60_000
export const DEFAULT_HOLD_MS = 5 * 60_000
export const UNREADABLE_HOLD_MS = 60_000

/** An epoch millisecond that can be displayed and used as a recheck time. */
const LAST_EPOCH_MS = 8.64e15
export const HoldTime = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: LAST_EPOCH_MS }))
export const clampHoldEnd = (end: number, now: number): number => Math.min(end, now + MAX_REFUSAL, LAST_EPOCH_MS)

/** The window a reading hold waits out: its name and its reset, which the hold never outlasts. */
export const HoldWindow = Schema.Struct({ name: Schema.String, resetAt: HoldTime })
export type HoldWindow = typeof HoldWindow.Type

/** The windows a hold may wait out, each with the longest a window of it can run: past that, a reset is absurd. */
const WINDOW_SPANS = new Map<string, { readonly words: string; readonly span: number }>([
  ["5h", { words: "5-hour", span: 5 * 60 * 60_000 }],
  ["7d", { words: "weekly", span: 7 * 24 * 60 * 60_000 }],
  ["1mo", { words: "month", span: 31 * 24 * 60 * 60_000 }],
])

/** Whether `window` is one a hold may wait out, and its reset is one such a window can have, counted from `from`. */
const resetsWithin = (window: HoldWindow, from: number): boolean =>
  Option.exists(Option.fromUndefinedOr(WINDOW_SPANS.get(window.name)), ({ span }) => window.resetAt <= from + span)

/**
 * The rule a stored hold is read back by: a reading hold (one that names its spent window) is bounded by that
 * window's reset, and the reset by the window's own length from when the hold was made (or now, if earlier); a
 * refusal hold (no window) by MAX_REFUSAL from now. A hold past its bound is a corrupt record.
 */
export const withinWindow = (hold: { readonly until: number; readonly at: number; readonly window?: HoldWindow }, now: number): boolean =>
  Option.exists(Option.fromUndefinedOr(hold.window), (window) => hold.until <= window.resetAt && resetsWithin(window, Math.min(hold.at, now)))

/** The spent window of `reading` a hold until `until` waits out: the earliest reset at or after it. */
export const spentWindowOf = (reading: QuotaReading, until: number): Option.Option<HoldWindow> =>
  Arr.head(Arr.sort(
    reading.windows.flatMap((window) => Option.toArray(Option.filter(
      Option.map(Option.fromUndefinedOr(window.resetAt), (resetAt): HoldWindow => ({ name: window.name, resetAt })),
      (named) => window.utilization >= 1 && named.resetAt >= until && resetsWithin(named, reading.at),
    ))),
    Order.mapInput(Order.Number, (window: HoldWindow) => window.resetAt),
  ))

/** Why a spent window holds the login, naming the window and its reset; `also` is the provider's own cause. */
export const spentWindowCause = (window: HoldWindow, also: Option.Option<string>): string =>
  `its ${Option.getOrElse(Option.map(Option.fromUndefinedOr(WINDOW_SPANS.get(window.name)), ({ words }) => words), () => window.name)} window is spent until ${formatNotificationTime(window.resetAt)}${Option.match(also, { onNone: () => "", onSome: (cause) => ` (${cause})` })}`

/** An account refusal; `until` is an appointment, not permission to send, for recovery and sign-in; `cause` is why. */
export const Hold = Schema.Struct({
  kind: Schema.Union([RefusalKind, Schema.Literal("record-unreadable")]),
  until: HoldTime,
  at: HoldTime,
  rawKind: Schema.optionalKey(Schema.String),
  refusedUntil: Schema.optionalKey(HoldTime),
  cause: Schema.optionalKey(Schema.String),
  /** True when no provider refusal recorded the kind (a failed usage read): rows show the cause alone. */
  causeOnly: Schema.optionalKey(Schema.Boolean),
  /** The spent window the hold waits out, when a reading's window made it: it bounds the hold in place of MAX_REFUSAL. */
  window: Schema.optionalKey(HoldWindow),
})
export type Hold = typeof Hold.Type

/** The kind a row shows: its cause alone when no provider refusal recorded the kind. */
export const shownKind = (hold: { readonly kind: string; readonly cause?: string; readonly causeOnly?: boolean }): string =>
  Option.match(Option.filter(Option.fromUndefinedOr(hold.cause), () => hold.causeOnly === true), {
    onNone: () => hold.kind,
    onSome: (cause) => cause,
  })

/** What holds one login for a request: its own hold, the provider's refusal of the request's model there, and the model's own windows spent there. */
export interface LoginHolds {
  readonly credentialID: string
  readonly own: Option.Option<Pick<Hold, "kind" | "until" | "cause" | "causeOnly">>
  readonly model: Option.Option<Pick<Hold, "until">>
  readonly spent: ReadonlyArray<{ readonly name: string; readonly resetAt: number }>
}

/** A login's own hold in words. A dead sign-in names no time, and not the word a row reads as "every login needs one". */
const ownHoldWords = (hold: Pick<Hold, "kind" | "until" | "cause" | "causeOnly">): string => {
  if (hold.kind === "signin") return "its key or token is refused until it is renewed"
  return `held until ${formatNotificationTime(hold.until)} (${shownKind(hold)})`
}

/**
 * Each login's own hold, after a hold's reason or a held turn's end: one text for every provider. Logins are named as
 * the log and the lift list name them (`logAccount`), never by id or label. Empty for a pool of one login, whose hold
 * the reason already is.
 */
export const eachLoginText = (logins: ReadonlyArray<LoginHolds>, model?: string): string => {
  if (logins.length < 2) return ""
  const said = logins.flatMap(({ credentialID, own, model: refused, spent }) => {
    const words = [
      ...Option.toArray(Option.map(own, ownHoldWords)),
      ...Option.toArray(Option.map(refused, ({ until }) => `refused ${model} until ${formatNotificationTime(until)}`)),
      ...spent.map(({ name, resetAt }) => `${name} spent until ${formatNotificationTime(resetAt)}`),
    ]
    return Arr.match(words, { onEmpty: () => [], onNonEmpty: (all) => [`${logAccount(credentialID)} ${all.join(" and ")}`] })
  })
  return Arr.match(said, { onEmpty: () => "", onNonEmpty: (all) => `; each login: ${all.join(", ")}` })
}

/** The reason an active login is held: kind and cause, or the cause alone when no provider refusal recorded the kind. */
export const activeHeldReason = (hold: Hold): string =>
  Option.match(Option.filter(Option.fromUndefinedOr(hold.cause), () => hold.causeOnly === true), {
    onNone: () =>
      Option.match(Option.fromUndefinedOr(hold.cause), {
        onNone: () => `the active login is held (${hold.kind})`,
        onSome: (cause) => `the active login is held (${hold.kind}): ${cause}`,
      }),
    onSome: (cause) => cause,
  })

/** Pace names precisely the time at which dispatch will seek new evidence. */
export const holdRecheckAt = (hold: Hold): number => hold.until

declare const futureRetry: unique symbol
/** Constructed only by comparing an appointment to the decision's clock. */
export type FutureRetryAt = number & { readonly [futureRetry]: true }
const isFutureRetry = (now: number) => (at: number): at is FutureRetryAt =>
  Number.isFinite(at) && at > now && at <= LAST_EPOCH_MS
export const futureRetryAt = (now: number, at: number): Option.Option<FutureRetryAt> =>
  Option.liftPredicate(at, isFutureRetry(now))

/** The next attempt after a due recheck was reserved but evidence is still missing. */
export const pendingRecoveryAt = (now: number): number => clampHoldEnd(now + UNREADABLE_HOLD_MS, now)
export const RecoveryAttempt = Schema.Struct({ at: HoldTime, until: HoldTime })
export type RecoveryAttempt = typeof RecoveryAttempt.Type

/** A known authentication/usage condition is rechecked with authenticated evidence, not guessed at. */
export const recoveryDelay = (kind: RefusalKind): number => {
  switch (kind) {
    case "usage-limit":
    case "signin":
      return 0
    case "unauthorized":
    case "rate-limit":
      return DEFAULT_HOLD_MS
  }
}
