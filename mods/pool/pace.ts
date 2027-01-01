// Quota-space admission, across every harness spending these accounts. The
// shared provider budget scans its own client's transcripts only, so its calibrated
// cost/agent estimates exclude OpenCode. Here 99% of the weekly allowance is
// spent evenly, with 5 percentage points of leeway. No tokens or USD are
// mistaken for provider quota. This is less predictive than the shared queue.
// A held start latches until retryAt (orchestrate's latch, a wake of its
// parent's), and is decided again then; nothing grants a stale slot.
//
// A reading lags the agents just admitted, on this host and on the others of
// the fleet (fleet.ts): each start that has not settled yet is charged a fixed
// share of one account's week until it has, so a wave on one host holds the
// next start on any host before the readings show it.
import { Array as Arr, DateTime, Match, Option, Order, Result, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import type { RequestKind } from "./accounts.ts"
import { eachLoginText, futureRetryAt, holdRecheckAt, pendingRecoveryAt, type FutureRetryAt } from "./hold.ts"
import { declaredModelWindows } from "./provider/domain.ts"
import { PROVIDERS } from "./provider/catalog.ts"
import { accountWindow, MONTH_WINDOW, regionWords, limitsModel, type QuotaReading, type QuotaWindow, Reported, SCOPE_REPORT_SAMPLES, scopeOf, tracked, TRACKED_WINDOWS, windowReading, type WindowReading } from "./quota.ts"
import { lineOf, monthCatchUpAt, monthLineOf, ordinaryPlan, usedOf, weeklyPace, TARGET, WEEK, type PacePlan } from "./weekly-pace.ts"
export { lineOf, usedOf, TARGET, type PacePlan } from "./weekly-pace.ts"
import type { AccountStatus, Standing } from "./status.ts"
import { byCount, holdsAt, SIGN_IN_REASON, tryAgainAt, used } from "./usage-text.ts"

/** A share to a tenth of a percent: `0.567` → `56.7%`. */
const tenth = (share: number) => `${(100 * share).toFixed(1)}%`

const FIVE_HOURS = 5 * 3_600_000
/** A 5-hour window used this much has no room for a new start. */
export const SHORT_5H = 0.9
/** How far past a window's natural length a reset may read (a header's reset is rounded to the second). */
const RESET_SLACK_MS = 60_000

/** A weekly window's reset, when it is one a week now can have: after now, and no more than a week ahead. */
const validWeekReset = (window: { readonly resetAt?: number }, now: number): Option.Option<number> =>
  Option.filter(Option.fromUndefinedOr(window.resetAt), (resetAt) => resetAt > now && resetAt <= now + WEEK + RESET_SLACK_MS)

/** The account's last reading, including any older carried windows. */
const windowsOf = (account: AccountStatus) =>
  Option.match(Option.fromUndefinedOr(account.reading), { onNone: () => [], onSome: (reading) => reading.windows })
/** A window of an account's reading, by name. */
const windowOf = (account: AccountStatus, name: string) => Arr.findFirst(windowsOf(account), (w) => w.name === name)

/** The account-wide week of an account's reading, when REPORTED. */
const weekOf = (account: AccountStatus) => windowOf(account, "7d")

/** Whether a successful usage read in the last STALE_AFTER_MS is recorded on `reading`. */
const freshUsage = (reading: QuotaReading, now: number): boolean =>
  Option.exists(Option.fromUndefinedOr(reading.usage), (sample) => sample.at <= now && now - sample.at <= STALE_AFTER_MS)

/** Whether a login already has a measured reading (a usage sample, reported window, or explicit absence). */
const hasMeasuredReading = (reading: QuotaReading): boolean =>
  Option.isSome(Option.fromUndefinedOr(reading.usage)) ||
  reading.windows.length > 0 ||
  Option.exists(Option.fromUndefinedOr(reading.absent), (absent) => absent.length > 0)

/** A login never read whose first measure failed (`measurement` "unmeasured" with its failure): only a pool that only paces says so. */
const firstMeasureFailed = (account: AccountStatus): boolean =>
  account.measurement === "unmeasured" && Option.isSome(Option.fromUndefinedOr(account.usageReadFailure))

/** Whether an already-measured login had a bounded usage read fail in the last STALE_AFTER_MS, not superseded by a newer successful usage read. */

const freshFailedUsage = (account: AccountStatus, now: number): boolean =>
  Option.exists(Option.all([Option.fromUndefinedOr(account.reading), Option.fromUndefinedOr(account.usageReadFailure)]), ([reading, failure]) =>
    hasMeasuredReading(reading) &&
    failure.failedAt <= now &&
    now - failure.failedAt <= STALE_AFTER_MS &&
    !Option.exists(Option.fromUndefinedOr(reading.usage), (sample) => sample.at > failure.failedAt),
  )

/** Whether the usage endpoint said, in the last STALE_AFTER_MS, that the account has no window `name`: it imposes nothing. */
const freshlyAbsent = (account: AccountStatus, name: string, now: number): boolean =>
  Match.value(accountWindow(account, name)).pipe(
    Match.tag("Absent", ({ at }) => at <= now && now - at <= STALE_AFTER_MS),
    Match.orElse(() => false),
  )

/**
 * A REPORTED window that holds a start, with the reset it waits for. Built only
 * here, from the window's own reset through futureRetryAt: an ABSENT or UNKNOWN
 * window has no reset and so holds nothing, and a hold with no reset to wait
 * for cannot be made.
 */
interface Binding {
  readonly name: string
  readonly resetAt: FutureRetryAt
}
const bindingOf = (state: WindowReading, now: number, holds: (window: QuotaWindow) => boolean): Option.Option<Binding> =>
  Match.value(state).pipe(
    Match.tag("Reported", ({ window }) =>
      Option.flatMap(
        Option.filter(Option.fromUndefinedOr(window.resetAt), () => holds(window)),
        (at) => Option.map(futureRetryAt(now, at), (resetAt) => ({ name: window.name, resetAt })),
      ),
    ),
    Match.orElse(() => Option.none()),
  )

/**
 * What room admits a start or a request: `ordinary`, the even line with its
 * leeway; `backed`, past that line but within one a reset the pool claimed and
 * a fresh reading after it observed (`PacePlan.rebase`); `held`, neither.
 */
export const Admission = Schema.Literals(["ordinary", "backed", "held"])
export type Admission = typeof Admission.Type

/** Total remedy order, from getting a trustworthy pool/candidate to spending its room. */
export const HoldReason = Schema.Literals([
  "store-unavailable", "logins-unavailable", "usage-unread", "model-unreported", "record-unreadable", "account-held", "model-limit", "quota-limit",
  "even-line", "reset-room", "auxiliary", "placement-changed",
  "fleet-busy", "fleet-unavailable",
  /** The provider refuses the model from this host's region: no login or wait opens it, so a start is refused, not latched. */
  "model-unavailable",
])
export type HoldReason = typeof HoldReason.Type
/** The holds a REPORTED window makes: a person is told of these before an unread login's. */
const REPORTED_LIMITS: ReadonlyArray<HoldReason> = ["model-limit", "quota-limit", "even-line"]
/**
 * The unmeasured holds that leave the work no login while a reset could free one (a damaged record, every
 * login refused): the work waits as a measured hold's does, so the reset review hears of it (model.ts
 * `pace`). Not `usage-unread`: it holds only when no login has a fresh reading, and no claim rests on
 * less (resets.ts `freshView`), so the review would weigh nothing.
 */
export const LACKS_LOGIN: ReadonlyArray<HoldReason> = ["record-unreadable", "account-held"]

/** The pace method's answer: whether a new agent may start now, and if not, when to ask again. */
export const NoPoolLogin = Schema.Literal("not-tracked-no-pool-login")
const paceFields = {
  forecast: Schema.optionalKey(Schema.Struct({ cost: Schema.Finite, samples: Schema.Int, source: Schema.Literals(["hour", "day", "floor"]) })),
  measured: Schema.Boolean,
  reason: Schema.String,
  tracking: Schema.optionalKey(NoPoolLogin),
  /** A hold of the spend-evenly target only: the accounts still have quota. */
  soft: Schema.optionalKey(Schema.Boolean),
  /** What room the answer rests on, when measured. An older pool answers none: read it as `ok`'s. */
  admission: Schema.optionalKey(Admission),
  /**
   * A dispatch's answer (`dispatch`), when measured: the logins a request of the model may go out on now
   * (`eligibleFor`). A send outside the host's hooks (the cache's keepalive) goes out only on one of these.
   */
  eligible: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The open logins a measured ordinary dispatch leaves out for its pace alone (past their even line while others
   * take new work): no refusal, hold, spent window or claim keeps them out. A run whose cache lives on one may stay
   * there (placement.ts `SOFT_QUOTA_WARNING`); new work goes to the `eligible`.
   */
  paced: Schema.optionalKey(Schema.Array(Schema.String)),
}
export const Pace = Schema.Union([
  Schema.Struct({ ...paceFields, ok: Schema.Literal(true), retryAt: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({ ...paceFields, ok: Schema.Literal(false), retryAt: Schema.Finite, reasonCode: HoldReason, signIn: Schema.optionalKey(Schema.Array(Schema.String)) }),
])
export type WirePace = typeof Pace.Type
type HeldPace = Omit<Extract<WirePace, { readonly ok: false }>, "retryAt"> & { readonly retryAt: FutureRetryAt }
export type Pace = Extract<WirePace, { readonly ok: true }> | HeldPace

/** A model the provider refuses from this host's region (account-pool.ts `regions`): its words, and when the mark lapses. */
export const regionPace = (pool: string, model: string, mark: { readonly at: number; readonly until: number }, now: number): HeldPace => ({
  ok: false, measured: false, admission: "held", eligible: [], reasonCode: "model-unavailable",
  reason: regionWords(pool, model),
  retryAt: nextRetryAt(now, [mark.until]),
})

export const storeHeld = (retryAt: number, now: number): HeldPace => ({
  ok: false, measured: false, admission: "held", eligible: [], reasonCode: "store-unavailable",
  reason: "the pool could not confirm its current holds; retry the hold store read", retryAt: nextRetryAt(now, [retryAt]),
})

/** A sign-in is an account prerequisite, not a quota deadline; its date only schedules a recheck. */
export const needsSignIn = (account: AccountStatus): boolean =>
  account.hold?.kind === "signin" || account.reading?.refusal?.kind === "signin"

const unreadableAt = (accounts: ReadonlyArray<AccountStatus>) => accounts.flatMap(({ hold }) => {
  const damaged = Option.filter(Option.fromUndefinedOr(hold), (entry) => entry.kind === "record-unreadable")
  if (Option.isNone(damaged)) return []
  return [holdRecheckAt(damaged.value)]
})
const unreadablePace = (now: number, times: ReadonlyArray<number>): HeldPace => ({
  ok: false, measured: false, admission: "held", eligible: [], reasonCode: "record-unreadable",
  reason: "a login's hold record is unreadable; the pool checks fresh authenticated usage after its recheck time",
  retryAt: nextRetryAt(now, times),
})

/** The causes the held accounts record, deduped, for the all-held reason the row shows. */
const heldCauseText = (accounts: ReadonlyArray<AccountStatus>): string => {
  const causes = Arr.dedupe(accounts.flatMap((account) => Option.toArray(Option.map(Option.fromUndefinedOr(account.hold?.cause), (cause) => cause))))
  if (causes.length === 0) return ""
  return `: ${causes.join("; ")}`
}

const fromAccountHolds = (accounts: ReadonlyArray<AccountStatus>, now: number, required: ReadonlyArray<string> = [], renew = Option.none<string>()): Option.Option<HeldPace> => {
  if (accounts.length === 0) return Option.none()
  const signIn = accounts.values().filter((a) => a.hold?.kind !== "record-unreadable" && needsSignIn(a)).map((a) => a.credentialID).toArray().sort()
  if (signIn.length === accounts.length) return Option.some({
    ok: false, measured: false, admission: "held", eligible: [], reasonCode: "account-held", signIn,
    reason: `${Option.getOrElse(renew, () => SIGN_IN_REASON)}; time alone will not clear this hold`,
    retryAt: nextRetryAt(now, []),
  })
  const ends: Array<number> = []
  const unreadable = unreadableAt(accounts)
  for (const account of accounts) {
    if (account.hold?.kind === "record-unreadable") continue
    if (needsSignIn(account) || Option.isSome(unreportedScope(account, required))) continue
    const hold = liveHold(account, now)
    if (Option.isSome(hold)) ends.push(hold.value.until)
  }
  if (ends.length + unreadable.length + signIn.length !== accounts.length) return Option.none()
  if (unreadable.length > 0 && Math.min(...unreadable) <= Math.min(...ends)) return Option.some(unreadablePace(now, unreadable))
  return Option.some({
    ok: false, measured: true, admission: "held", eligible: [], reasonCode: "account-held", signIn: [],
    reason: `all pool accounts are held${heldCauseText(accounts)}`, retryAt: nextRetryAt(now, ends),
  })
}

/**
 * Compare viable paths back, not just the most severe fault on any login.
 * A readable alternative makes sign-in or a model change unnecessary.
 * Among the remaining remedies use the closed order above; a stable deadline
 * breaks ties, never the ordering of the accounts in the provider response.
 */
const selectHold = (primary: HeldPace, alternatives: ReadonlyArray<HeldPace>): HeldPace => {
  const actionOnly = (held: HeldPace) =>
    held.reasonCode === "model-unreported" || held.reasonCode === "logins-unavailable" ||
    Option.exists(Option.fromUndefinedOr(held.signIn), (ids) => ids.length > 0)
  const choices = [primary, ...alternatives]
  const timed = choices.filter((choice) => !actionOnly(choice))
  const order = HoldReason.literals
  return Arr.match(timed, { onEmpty: () => choices, onNonEmpty: (some) => some })
    .reduce((best, next) => {
      const prior = order.indexOf(best.reasonCode)
      const candidate = order.indexOf(next.reasonCode)
      if (candidate < prior || (candidate === prior && next.retryAt < best.retryAt)) return next
      return best
    })
}

/**
 * A model request the pool's pace holds at its dispatch: no credential is set
 * and nothing goes out. The same answer a start of the model would get now
 * (`poolPace`), its reason and when to ask again; the reset review was told of
 * the held work, so a reset that relieves it is claimed meanwhile.
 */
export class RequestHeld extends Schema.TaggedError<RequestHeld>()("RequestHeld", {
  sessionID: Schema.String,
  reason: Schema.String,
  reasonCode: HoldReason,
  retryAt: Schema.Finite,
}) {}

/** The turn's end a held request names: the pace's words, and when it asks again. */
export const requestHeldMessage = (held: RequestHeld): string => {
  const prefix = `dotfiles-opencode.pool: the request is held: ${held.reason}`
  if (held.reasonCode === "model-unreported") return `${prefix} After switching, ${tryAgainAt(held.retryAt)} (next usage refresh).`
  return `${prefix}; ${tryAgainAt(held.retryAt)}`
}

/** The answer for a provider the pool does not hold. */
export const UNPOOLED: Pace = { ok: true, measured: false, reason: "provider is not pooled" }

/**
 * The agents admitted in the fleet whose spend may not show in a reading yet:
 * when each started (epoch ms), what each is charged (a share of one account's
 * week, 0 to 1) and how long until a start has settled into the readings.
 */
export interface Inflight {
  readonly starts: ReadonlyArray<number>
  readonly cost: number
  readonly settleMs: number
  /** Frozen per-start estimates; absent entries retain the configured floor. */
  readonly costs?: ReadonlyArray<number>
  /** A new launch must fit its own estimate as well as starts already admitted. */
  readonly nextCost?: number
}

export const NO_INFLIGHT: Inflight = { starts: [], cost: 0, settleMs: 0 }

/**
 * Until when an account cannot take a start of `model`: its hold, and, for a
 * model with a window of its own on the account (`7d:Kite` for
 * `vendor-kite-5-2`), that window while it is spent. None when it can.
 */
const blockedUntil = (account: AccountStatus, now: number, model: string | undefined): number | undefined => {
  const untils = [
    ...Option.toArray(Option.map(liveHold(account, now), (hold) => hold.until)),
    ...spentOwn(account, now, model).map((w) => w.resetAt),
    ...Option.toArray(refusedModel(account, now, model)),
  ]
  return untils.length ? Math.max(...untils) : undefined
}

/** Until when the provider refused `model` on the account alone (`AccountStatus.modelHolds`); none when it did not. */
const refusedModel = (account: AccountStatus, now: number, model?: string): Option.Option<number> =>
  Option.fromUndefinedOr(model).pipe(
    Option.flatMap((id) => Option.fromUndefinedOr(account.modelHolds?.[id])),
    Option.map((hold) => hold.until),
    Option.filter((until) => until > now),
  )

/**
 * Why every account that is not held refuses a start of `model`: its own weekly window spent there, or the provider's
 * refusal of that model there alone (`AccountStatus.modelHolds`); and when the first opens.
 */
const modelHeldReason = (accounts: ReadonlyArray<AccountStatus>, now: number, retryAt: number, model?: string): string => {
  const names = [...new Set(accounts.flatMap((a) => spentOwn(a, now, model).map((w) => w.name)))]
  const refused = Arr.filter([`was refused ${model} by the provider (its other models still go out)`], () =>
    accounts.some((a) => Option.isSome(refusedModel(a, now, model))))
  const causes = [
    ...Arr.match(names, { onEmpty: () => [], onNonEmpty: (names) => [`has ${model}'s own weekly window (${names.join(", ")}) at ${used(1)}`] }),
    ...refused,
  ]
  const [waits, opens] = Arr.match(refused, { onEmpty: () => [holdsAt(1), "resets"], onNonEmpty: () => ["waits", "opens"] })
  return `every pool account is held or ${causes.join(" or ")}: a ${model} start ${waits} there; the first ${opens} ${formatNotificationTime(retryAt)}`
}

/** The windows of `model`'s own on an account (`7d:<model>`) that are spent now, by name, with when each resets. */
const spentOwn = (account: AccountStatus, now: number, model?: string): ReadonlyArray<Binding> =>
  Option.match(Option.fromUndefinedOr(model), {
    onNone: () => [],
    onSome: (id) =>
      windowsOf(account).flatMap((window) =>
        Option.toArray(bindingOf(Reported.make({ window }), now, (w) =>
          Option.exists(Option.fromUndefinedOr(scopeOf(w.name)), (scope) => limitsModel(scope, id)) && w.utilization >= 1)),
      ),
  })

/**
 * The accounts that can take a start or a request of `model` now: not held,
 * no window of the model's own spent, the 5-hour window under SHORT_5H and the
 * week under TARGET. Placement chooses among these alone, the cache's account
 * too, so the pace and the request boundary read one rule.
 */
export const eligibleFor = (accounts: ReadonlyArray<AccountStatus>, now: number, model?: string, liftMonth = false): ReadonlyArray<AccountStatus> =>
  accounts.filter((a) => Option.isNone(Option.fromUndefinedOr(blockedUntil(a, now, model))) && Option.isNone(shortUntil(a, now, liftMonth)))

/** Whether a window holds a start at its hold line: the 5-hour at SHORT_5H, the week at TARGET. */
const atHoldLine = (w: { readonly name: string; readonly utilization: number }) =>
  (w.name === "5h" && w.utilization >= SHORT_5H) || (w.name === "7d" && w.utilization >= TARGET)

/**
 * The account's REPORTED month at or past its even line (`monthLineOf`), held until the line passes its use: no reset
 * can move a month, so a start never spends ahead of it. A month that has reset, or reads no reset, holds nothing.
 */
const monthBinding = (account: AccountStatus, now: number): Option.Option<Binding> =>
  Match.value(accountWindow(account, MONTH_WINDOW)).pipe(
    Match.tag("Reported", ({ window }) =>
      Option.fromUndefinedOr(window.resetAt).pipe(
        Option.filter((resetAt) => resetAt > now && window.utilization >= monthLineOf(resetAt, now)),
        Option.flatMap((resetAt) => futureRetryAt(now, monthCatchUpAt(window.utilization, resetAt, now))),
        Option.map((resetAt) => ({ name: MONTH_WINDOW, resetAt })),
      ),
    ),
    Match.orElse(() => Option.none()),
  )

/**
 * The account's REPORTED 5-hour and weekly windows at their hold lines, and its month at its even line unless an
 * orchestrator's force lifts it (`liftMonth`, DispatchPolicy `forced`); an ABSENT or UNKNOWN one holds nothing. A lift
 * moves the month's even line alone: the 5-hour and weekly hold lines, the evidence and every limit the provider reports
 * hold as without it.
 */
const atHoldLines = (account: AccountStatus, now: number, liftMonth = false): ReadonlyArray<Binding> => [
  ...TRACKED_WINDOWS.flatMap((name) => Option.toArray(bindingOf(accountWindow(account, name), now, atHoldLine))),
  ...Option.toArray(Option.filter(monthBinding(account, now), () => !liftMonth)),
]

/** Until when an account's 5-hour or weekly window holds a start at its hold line; none when neither does. */
const shortUntil = (account: AccountStatus, now: number, liftMonth = false): Option.Option<FutureRetryAt> =>
  Arr.match(atHoldLines(account, now, liftMonth), {
    onEmpty: () => Option.none(),
    onNonEmpty: (bindings) => Option.some(Arr.max(bindings, byReset).resetAt),
  })
const byReset = Order.mapInput(Order.Number, (binding: Binding) => binding.resetAt)

/** The hold lines the accounts are at, only those of windows they report: a weekly-only account is never told of a 5-hour window. */
const holdLinesText = (accounts: ReadonlyArray<AccountStatus>, now: number, liftMonth = false): string => {
  const names = new Set(accounts.flatMap((a) => atHoldLines(a, now, liftMonth).map((binding) => binding.name)))
  const lines = [
    ...Arr.filter([`its 5-hour window at ${used(SHORT_5H)} or more`], () => names.has("5h")),
    ...Arr.filter([`its week at ${used(TARGET)} or more`], () => names.has("7d")),
    ...Arr.filter(["its month past its spend-evenly line (nothing resets a month early)"], () => names.has(MONTH_WINDOW)),
  ]
  return lines.join(", or ")
}

/** The accounts with no week, as the pace names them: how many, and how many of those report no usage window at all. */
const weeklessText = (weekless: ReadonlyArray<AccountStatus>, now: number): string => {
  const none = weekless.filter((a) => freshlyAbsent(a, "5h", now)).length
  const all = Match.value(none).pipe(
    Match.when(0, () => ""),
    Match.when(weekless.length, () => byCount(none, "; it reports no usage windows at all (limited by nothing the pool can read)", "; they report no usage windows at all (limited by nothing the pool can read)")),
    Match.orElse(() => `; ${none} of them ${byCount(none, "reports", "report")} no usage windows at all`),
  )
  return `${weekless.length} ${byCount(weekless.length, "account has", "accounts have")} no weekly window to pace (${weekless.map((a) => a.credentialID).join(", ")})${all}`
}

/** The unread tracked windows (by pool window name) and any unreadable provider fields on `accounts`, named uniformly for status and pace text. */
const unknownNote = (accounts: ReadonlyArray<AccountStatus>): string => {
  const windows = [
    ...new Set(
      accounts.flatMap((account) =>
        TRACKED_WINDOWS.filter((name) => accountWindow(account, name)._tag === "Unknown"),
      ),
    ),
  ]
  const unreadable = [
    ...new Set(
      accounts.flatMap((account) =>
        TRACKED_WINDOWS.flatMap((name) =>
          Match.value(accountWindow(account, name)).pipe(
            Match.tag("Unknown", ({ unrecognised }) => [...unrecognised]),
            Match.orElse(() => []),
          ),
        ),
      ),
    ),
  ]
  const details = Arr.match(unreadable, { onEmpty: () => "", onNonEmpty: (fields) => `; unreadable: ${fields.join(", ")}` })
  return Arr.match(windows, { onEmpty: () => "", onNonEmpty: (names) => ` (unknown: ${names.join(", ")}${details})` })
}

const shortOnlyText = (accounts: ReadonlyArray<AccountStatus>): string =>
  `${accounts.length} ${byCount(accounts.length, "account's weekly window was", "accounts' weekly windows were")} not read${unknownNote(accounts)}; ${byCount(accounts.length, "its", "their")} 5-hour window binds alone`

const unmeasuredText = (accounts: ReadonlyArray<AccountStatus>): string =>
  `weekly pace unmeasured: ${accounts.length} ${byCount(accounts.length, "account has", "accounts have")} no reported usage window${unknownNote(accounts)}`

const failedReadText = (accounts: ReadonlyArray<AccountStatus>): string =>
  `weekly pace unmeasured: ${accounts.length} ${byCount(accounts.length, "account's usage read", "accounts' usage reads")} failed; sending on last reported limits`

/** Admission when no account has a valid-reset weekly window to pace against. */
const admitUnpaced = (
  absentWeek: ReadonlyArray<AccountStatus>,
  shortOnly: ReadonlyArray<AccountStatus>,
  unmeasured: ReadonlyArray<AccountStatus>,
  failedRead: ReadonlyArray<AccountStatus>,
  now: number,
): Pace => {
  if (absentWeek.length > 0)
    return { ok: true, measured: true, admission: "ordinary", eligible: absentWeek.map((a) => a.credentialID), reason: `no pool account has a weekly window to pace against: ${weeklessText(absentWeek, now)}` }
  if (shortOnly.length > 0) return { ok: true, measured: false, eligible: shortOnly.map((a) => a.credentialID), reason: shortOnlyText(shortOnly) }
  if (unmeasured.length > 0) return { ok: true, measured: false, eligible: unmeasured.map((a) => a.credentialID), reason: unmeasuredText(unmeasured) }
  if (failedRead.length > 0) return { ok: true, measured: false, eligible: failedRead.map((a) => a.credentialID), reason: failedReadText(failedRead) }
  return { ok: true, measured: false, reason: "weekly pace unmeasured" }
}

/**
 * The pace of a pool whose accounts read `accounts` at `now`, with the agents
 * `inflight` charged on top, for a start of `model` when one is named. A
 * model's own weekly window (`7d:<model>`) holds only that model's starts; the
 * account's 5-hour and weekly windows hold every start, since every model's
 * requests spend them. `plans` moves an account's line by its resets.
 */
function budgetPace(
  accounts: ReadonlyArray<AccountStatus>,
  now: number,
  inflight: Inflight = NO_INFLIGHT,
  model?: string,
  plans: Readonly<Record<string, PacePlan>> = {},
  liftMonth = false,
): Pace {
  if (!accounts.length) return { ok: true, measured: false, reason: "no pooled account readings" }
  const available = accounts.filter((a) => blockedUntil(a, now, model) === undefined)
  if (!available.length) {
    const untils = accounts.flatMap((a) => {
      const until = blockedUntil(a, now, model)
      return until === undefined ? [] : [until]
    })
    const scoped = accounts.some((a) => a.hold === undefined || a.hold.until <= now)
    const retryAt = nextRetryAt(now, untils)
    return {
      ok: false,
      measured: true,
      reason: scoped ? modelHeldReason(accounts, now, retryAt, model) : `all pool accounts are held${heldCauseText(accounts)}`,
      retryAt,
      reasonCode: Match.value(scoped).pipe(Match.when(true, () => "model-limit" as const), Match.orElse(() => "account-held" as const)),
      admission: "held",
    }
  }
  // Only accounts that can take this model now supply pacing room. A spent
  // week, short-window limit or refusal contributes neither room nor debt.
  const known = eligibleFor(accounts, now, model, liftMonth).flatMap((a) =>
    Match.value(accountWindow(a, "7d")).pipe(
      Match.tag("Reported", ({ window: w }) =>
        Option.toArray(Option.map(validWeekReset(w, now), (resetAt) => ({ credentialID: a.credentialID, used: usedOf(w.utilization, plans[a.credentialID]), resetAt, plan: plans[a.credentialID] }))),
      ),
      Match.orElse(() => []),
    ),
  )
  const short = available.flatMap((a) => Option.toArray(shortUntil(a, now, liftMonth)))
  if (short.length === available.length) {
    const retryAt = nextRetryAt(now, short)
    return {
      ok: false,
      measured: true,
      reason: `every pool account is at a hold line: ${holdLinesText(available, now, liftMonth)}; the first resets ${formatNotificationTime(retryAt)}`,
      retryAt,
      reasonCode: "quota-limit",
      admission: "held",
    }
  }
  const open = available.filter((a) => Option.isNone(evidenceGap(a, now)) && Option.isNone(shortUntil(a, now, liftMonth)))
  // Each open account is classified solely by the decoder-established WindowReading states and failed-read fallback:
  // - failedRead: tracked windows rely on a bounded failed usage read (never unlimited, always unmeasured)
  // - absentWeek: 7d is freshly ABSENT and 5h is not UNKNOWN (so nothing is unknown)
  // - shortOnly: 5h is REPORTED (and binds) while 7d is UNKNOWN (weekly pace unmeasured)
  // - unmeasured: no tracked window is REPORTED and at least one is UNKNOWN
  const failedRead = open.filter((a) => staleTracked(a, now))
  const freshOpen = open.filter((a) => !staleTracked(a, now))
  const absentWeek = freshOpen.filter((a) => freshlyAbsent(a, "7d", now) && accountWindow(a, "5h")._tag !== "Unknown")
  const shortOnly = freshOpen.filter((a) => accountWindow(a, "5h")._tag === "Reported" && accountWindow(a, "7d")._tag === "Unknown")
  const unmeasured = freshOpen.filter(
    (a) => !TRACKED_WINDOWS.some((name) => accountWindow(a, name)._tag === "Reported") && TRACKED_WINDOWS.some((name) => accountWindow(a, name)._tag === "Unknown"),
  )
  const takenWeekless = (chosen: ReadonlyArray<AccountStatus>, reason: string): Pace => ({
    ok: true, measured: true, admission: "ordinary", eligible: chosen.map((a) => a.credentialID), reason: `${reason}${weeklessText(chosen, now)}`,
  })
  if (!known.length) return admitUnpaced(absentWeek, shortOnly, unmeasured, failedRead, now)
  const read = known.reduce((n, a) => n + a.used, 0)
  const pending = inflight.starts.reduce((sum, _at, index) => sum + Option.getOrElse(Option.fromUndefinedOr(inflight.costs?.[index]), () => inflight.cost), 0)
  const nextCost = Option.getOrElse(Option.fromUndefinedOr(inflight.nextCost), () => 0)
  const charged = pending + nextCost
  const allowance = known.reduce((n, a) => n + lineOf(a.resetAt, now, a.plan), 0)
  const ordinary = known.reduce((n, a) => n + lineOf(a.resetAt, now, ordinaryPlan(a.plan)), 0)
  const weekly = weeklyPace(known, now, charged)
  if (!weekly.ordinary && absentWeek.length > 0)
    return takenWeekless(absentWeek, `the paced ${byCount(known.length, "account's week is", "accounts' weeks are")} past the spend-evenly line, so the start goes out only where no week is reported: `)
  if (weekly.backed) {
    // Past the even line but within one a claimed, observed reset rebased: the room is that reset's.
    if (weekly.ordinary) {
      if (open.length > 0 && freshOpen.length === 0)
        return { ok: true, measured: false, eligible: open.map((a) => a.credentialID), reason: failedReadText(open) }
      const paced = new Set(known.map((a) => a.credentialID))
      const admitted = new Set(weekly.eligible)
      return {
        ok: true, measured: true, reason: "the pool has accounts within their weekly pace", admission: "ordinary",
        eligible: Arr.filterMap(open, (a) => Result.liftPredicate(a.credentialID, (id) => !paced.has(id) || admitted.has(id), () => false)),
      }
    }
    return {
      ok: true,
      measured: true,
      reason: `the pool is within its weekly pace on the room a claimed reset gave back, observed after the claim (the even line alone ${byCount(known.length, "is", "averages")} ${tenth(ordinary / known.length)} used of 100%)`,
      admission: "backed",
    }
  }
  const settles = inflight.starts.length ? [Math.min(...inflight.starts) + inflight.settleMs + 1] : []
  // Pool-wide figures read per account, on average, so each stays out of 100%.
  const n = known.length
  const starting = inflight.starts.length
    ? `, plus ${tenth(pending / n)} of the week counted for ${inflight.starts.length} agent${inflight.starts.length === 1 ? "" : "s"} started in the last ${Math.round(inflight.settleMs / 60_000)} min`
    : ""
  const candidate = Option.match(Option.filter(Option.some(nextCost), (cost) => cost > 0), {
    onNone: () => "", onSome: (cost) => `, plus ${tenth(cost / n)} of the week reserved for the next agent`,
  })
  return {
    ok: false,
    measured: true,
    soft: true,
    reason:
      `the pool's weekly pace is over: its ${n} ${byCount(n, "account's week is", "accounts' weeks are")} at ${tenth(read / n)} used of 100%${byCount(n, "", " on average")}${starting}${candidate}; ` +
      `the spend-evenly line ${byCount(n, "is", "averages")} ${tenth(allowance / n)} used of 100% now, and the start holds past it`,
    retryAt: nextRetryAt(now, [...Option.toArray(weekly.retryAt), ...settles, ...known.map((a) => a.resetAt)]),
    reasonCode: "even-line",
    admission: "held",
  }
}

/**
 * A reading older than this admits no request of a managed pool: the auth
 * plugin reads a login's usage again by then, so an older one is a read that
 * failed since (a 429, an outage), and the week may have moved any way.
 */
export const STALE_AFTER_MS = 30 * 60_000
/** When a request held for want of a fresh reading asks again: the next sweep's reading may be in. */
export const UNREAD_RETRY_MS = 60_000

/** An unnamed pace is an advisory weekly reading; a start with a model uses exactly the request's admission rule. */
export function poolPace(
  accounts: ReadonlyArray<AccountStatus>,
  now: number,
  inflight: Inflight = NO_INFLIGHT,
  model?: string,
  plans: Readonly<Record<string, PacePlan>> = {},
  policy: DispatchPolicy = {},
): Pace {
  return Option.match(Option.fromUndefinedOr(model), {
    onNone: () => Option.getOrElse(Option.orElse(fromAccountHolds(accounts, now, [], Option.fromUndefinedOr(policy.renew)), () => worthHold(accounts, now, [], Option.fromUndefinedOr(policy.standings))), (): Pace => withForce(budgetPace(accounts.filter((a) => !needsSignIn(a)), now, inflight, model, plans, policy.forced === true), accounts, now, policy)),
    onSome: (id) => dispatchPace(accounts, now, plans, inflight.cost, id, { ...policy, inflight }),
  })
}

/** The first future event worth rechecking; absent usable events, ask for a new reading. */
export const nextRetryAt = (now: number, candidates: ReadonlyArray<number>): FutureRetryAt => {
  const future = candidates.filter((at) => Option.isSome(futureRetryAt(now, at)))
  return Option.getOrThrow(Option.orElse(futureRetryAt(now, Math.min(...future)), () => futureRetryAt(now, pendingRecoveryAt(now))))
}

/** The account-wide week of an account's reading when it was read in the last STALE_AFTER_MS (a window carried over by its own time) and its reset is a valid one. */
export const freshWeek = (account: AccountStatus, now: number): Option.Option<{ readonly utilization: number; readonly resetAt: number }> =>
  Option.flatMap(weekOf(account), (w) =>
    Option.map(
      Option.filter(validWeekReset(w, now), (at) => at > readAt(account, w) && now - readAt(account, w) <= STALE_AFTER_MS),
      (resetAt) => ({ utilization: w.utilization, resetAt }),
    ),
  )

/** A window's own reading time, never the arrival time of newer headers that lacked it. */
const readAt = (account: AccountStatus, window: { readonly at?: number }): number =>
  Option.fromUndefinedOr(window.at).pipe(
    Option.orElse(() => Option.map(Option.fromUndefinedOr(account.reading), (r) => r.at)),
    Option.getOrElse(() => Number.NEGATIVE_INFINITY),
  )

/**
 * The model's own windows a request of `model` needs read on every account
 * (`7d:Kite` for `vendor-kite-5-2`): those the provider defines, and
 * those ever seen on the pool (carry-over keeps their names across readings).
 * An account whose reading lacks one is no evidence of the
 * model's room, whatever its week says. None for a model with no window of
 * its own, or none named.
 */
export const requiredScopes = (accounts: ReadonlyArray<AccountStatus>, model?: string): ReadonlyArray<string> =>
  Option.match(Option.fromUndefinedOr(model), {
    onNone: () => [],
    onSome: (id) => {
      const names = [...declaredModelWindows(PROVIDERS), ...accounts.flatMap((a) => windowsOf(a).map((w) => w.name))].filter((name) =>
        Option.exists(Option.fromUndefinedOr(scopeOf(name)), (scope) => limitsModel(scope, id)),
      )
      return [...new Set(names)].toSorted()
    },
  })

/**
 * Why one window `name` on `reading` is not fresh evidence at `now`, before
 * applying the failed-read fallback for already-measured logins.
 */
const windowGap = (account: AccountStatus, reading: QuotaReading, name: string, now: number): Option.Option<Gap> =>
  Match.value(windowReading(reading, name)).pipe(Match.tagsExhaustive({
    // ABSENT imposes nothing while the usage endpoint said so freshly; an old absence is read again, as an old window is.
    Absent: () => Option.liftPredicate(
      Unread.make({ why: `its usage last reported no ${name} window more than ${Math.round(STALE_AFTER_MS / 60_000)} min ago`, stale: true }),
      () => !freshlyAbsent(account, name, now),
    ),
    Unknown: ({ unrecognised }) => {
      const model = Option.fromUndefinedOr(scopeOf(name))
      const usage = Option.fromUndefinedOr(reading.usage)
      // A tracked window a successful usage read in the last STALE_AFTER_MS left UNKNOWN (missing, or a shape that did
      // not read) waits for that one read and no more: what the read reported binds, the unknown window stays unmeasured
      // (named in the status), a window reported later binds at once, and a refusal holds as ever.
      const answered = tracked(name) && freshUsage(reading, now)
      if (answered) return Option.none()
      const refreshAt = Option.getOrElse(Option.map(usage, (sample) => sample.at + UNREAD_RETRY_MS), () => now)
      const gapNote = Arr.match(unrecognised, { onEmpty: () => "", onNonEmpty: (fields) => ` (its usage answer's ${fields.join(", ")} did not read)` })
      return Option.some(Unread.make({ why: `no ${name} window in its reading${gapNote}`, stale: Option.isNone(model) || refreshAt <= now }))
    },
    Reported: ({ window: w }) => {
      const seen = readAt(account, w)
      // A tracked window read before a fresh usage sample (carried over because that usage read left it UNKNOWN)
      // keeps binding until its reset without blocking on staleness beyond that one bounded usage read.
      const carriedPastUsage = tracked(name) && Option.exists(Option.fromUndefinedOr(reading.usage), (sample) =>
        sample.at <= now && now - sample.at <= STALE_AFTER_MS && seen < sample.at)
      if (now - seen > STALE_AFTER_MS && !carriedPastUsage)
        return Option.some(Unread.make({ why: `its ${name} window was read more than ${Math.round(STALE_AFTER_MS / 60_000)} min ago`, stale: true }))
      const short = name === "5h" || name.startsWith("5h:")
      const { duration, span } = Match.value(short).pipe(
        Match.when(true, () => ({ duration: FIVE_HOURS, span: "5 hours" })),
        Match.orElse(() => ({ duration: WEEK, span: "7 days" })),
      )
      // An explicit empty, inactive 5-hour window has no running period yet.
      const reset = Option.fromUndefinedOr(w.resetAt)
      if (short && w.utilization === 0 && Option.isNone(reset)) return Option.none()
      const at = Option.filter(reset, (time) => Option.isSome(DateTime.make(time)))
      const rolled = !Option.exists(at, (time) => time > Math.max(now, seen))
      if (!rolled && Option.exists(at, (time) => time <= now + duration + RESET_SLACK_MS)) return Option.none()
      const named = Option.getOrElse(Option.map(at, formatNotificationTime), () => "none given")
      return Option.some(Unread.make({ why: `its ${name} window's reset (${named}) is not within the next ${span}`, stale: rolled }))
    },
  }))

/** Whether an already-measured login's tracked windows rely on a bounded failed usage read at `now` (unmeasured admission). */
export const staleTracked = (account: AccountStatus, now: number): boolean =>
  freshFailedUsage(account, now) &&
  Option.exists(Option.fromUndefinedOr(account.reading), (reading) =>
    TRACKED_WINDOWS.some((name) => Option.exists(windowGap(account, reading, name, now), (gap) => gap._tag === "Unread" && gap.stale)),
  )

/**
 * Why an account's reading is no evidence of room for a request needing the
 * windows `required` (`requiredScopes`) at `now`: no weekly window read in the
 * last STALE_AFTER_MS, a weekly reset no week can have, or a required window
 * of the model's own absent, stale, or with such a reset. None when it is
 * evidence. After one bounded failed usage read on an already-measured login,
 * stale or rolled tracked windows do not block on `usage-unread` (its last
 * REPORTED windows still bind until their own resets, and the pace answers
 * `measured: false`). `stale` says whether reading the login again may mend it.
 */
export const evidenceGap = (
  account: AccountStatus,
  now: number,
  required: ReadonlyArray<string> = [],
): Option.Option<Gap> => {
  const unreported = unreportedScope(account, required)
  if (Option.isSome(unreported)) return unreported
  const known = Option.fromUndefinedOr(account.reading)
  // A login of a pool the pool only paces whose first measure failed sends on no reading, as it always did: the
  // measure is retried after its cooldown (model.ts `measureFirst`), and the first answer binds.
  if (Option.isNone(known) && firstMeasureFailed(account)) return Option.none()
  if (Option.isNone(known)) return Option.some(Unread.make({ why: "no reading", stale: true }))
  const failed = freshFailedUsage(account, now)
  const gapOf = (name: string): Option.Option<Gap> =>
    Option.filter(windowGap(account, known.value, name, now), (gap) => !(tracked(name) && failed && gap._tag === "Unread" && gap.stale))
  return Arr.findFirst(["7d", "5h", ...required], gapOf)
}

/** Whether a dispatch should try a bounded usage read for `account` now: either `evidenceGap` asks for one, or a failed-read login is past its retry cooldown. */
export const needsUsageRefresh = (account: AccountStatus, now: number, required: ReadonlyArray<string> = []): boolean =>
  Option.exists(evidenceGap(account, now, required), (gap) => refreshEvidence(gap, now)) ||
  (staleTracked(account, now) && Option.exists(Option.fromUndefinedOr(account.usageReadFailure), (failure) => failure.nextTryAt <= now))

/** Why a reading is no evidence of room, and whether reading the login again may mend it (`evidenceGap`). */
const Unread = Schema.TaggedStruct("Unread", { why: Schema.String, stale: Schema.Boolean })
const Unreported = Schema.TaggedStruct("Unreported", { scope: Schema.String, refreshAt: Schema.Finite })
const Gap = Schema.Union([Unread, Unreported])
export type Gap = typeof Gap.Type

const liveHold = (account: AccountStatus, now: number) =>
  Option.filter(Option.fromUndefinedOr(account.hold), (hold) => hold.kind === "record-unreadable" || hold.until > now)

/** Fixing another missing window cannot bring up a login whose usage never reported the model. */
const unreportedScope = (account: AccountStatus, required: ReadonlyArray<string>): Option.Option<typeof Unreported.Type> => {
  if (required.length === 0) return Option.none()
  const usage = Option.flatMap(Option.fromUndefinedOr(account.reading), (reading) => Option.fromUndefinedOr(reading.usage))
  if (!Option.exists(usage, (sample) => sample.samples >= SCOPE_REPORT_SAMPLES)) return Option.none()
  const scope = Arr.findFirst(required, (name) => Option.isNone(windowOf(account, name)))
  return Option.all([scope.pipe(Option.flatMap((name) => Option.fromUndefinedOr(scopeOf(name)))), usage])
    .pipe(Option.map(([scope, usage]) => Unreported.make({ scope, refreshAt: usage.at + UNREAD_RETRY_MS })))
}

export const refreshEvidence = (gap: Gap, now: number): boolean =>
  Match.value(gap).pipe(Match.tagsExhaustive({ Unread: (missing) => missing.stale, Unreported: (missing) => missing.refreshAt <= now }))

const gapText = (gap: Gap) => Match.value(gap).pipe(Match.tagsExhaustive({
  Unread: (missing) => missing.why,
  Unreported: ({ scope }) => `no ${scope} window reported by this login after ${SCOPE_REPORT_SAMPLES} successful usage reads (an incomplete or changed usage report: pooled logins are expected to report their required windows)`,
}))

const alternate = "Use another model or login; time alone will not clear this hold. The retry time is the next usage refresh, not an opening time."

/** What a forced start's words say of the month's even line: it passes it, by its orchestrator's force. */
export const FORCED_MONTH = "past the month's even line by its orchestrator's force"
/** ... and of the week's. */
export const FORCED_WEEK = "past the week's even line by its orchestrator's force"

/**
 * What a forced start or run adds to an answer's words when its force moved something: an account past its month's
 * even line that it lets take work. None without a force, or when no account is past the line.
 */
const forcedMonthWords = (accounts: ReadonlyArray<AccountStatus>, now: number, forced: boolean): Option.Option<string> => {
  const past = accounts.filter((a) => Option.isSome(monthBinding(a, now))).length
  if (!forced || past === 0) return Option.none()
  return Option.some(`${FORCED_MONTH} (${past} ${byCount(past, "account is", "accounts are")} past it; an account may be spent before its month resets, and then nothing runs on it until that date)`)
}

/** The answer with the force's words (`forcedMonthWords`) added to its reason, when the force moved something and it goes. */
const withForce = (answer: Pace, accounts: ReadonlyArray<AccountStatus>, now: number, policy: DispatchPolicy): Pace =>
  Option.match(forcedMonthWords(accounts, now, policy.forced === true && answer.ok), {
    onNone: () => answer,
    onSome: (words) => ({ ...answer, reason: `${answer.reason}; ${words}` }),
  })

export interface DispatchPolicy {
  /** Trusted root primary/compaction traffic may spend the worker safety margin while real quota remains. */
  readonly priority?: boolean
  readonly auxiliary?: Exclude<RequestKind, "primary" | "compaction">
  readonly liftEvenLine?: boolean
  /**
   * An orchestrator's force on this start, or on the run the request is of (model.ts `paceAsked`). The month's
   * spend-evenly line holds no account then (`atHoldLines`), and the week's even line is lifted (`liftEvenLine`, by the
   * pool on a soft hold); the 5-hour and weekly hold lines, the evidence and every hard limit still hold.
   */
  readonly forced?: boolean
  /** Fleet starts not yet visible in the readings, when quoting a new start; an existing request already counted its launch. */
  readonly inflight?: Inflight
  /** What a hold for a sign-in says, when every login needs one: the pool's renew line (quota.ts `renewLine`). */
  readonly renew?: string
  /** Where each account's windows stand by the kept usage and tokens (the pool's `Worth`), by credential: none where the pool has no Worth. */
  readonly standings?: Standings
}

/** Each account's windows as `Worth.standing` answers them now, by credential; an account or window it did not answer is absent. */
export type Standings = Readonly<Record<string, ReadonlyArray<{ readonly window: string; readonly standing: Standing }>>>

/**
 * The hold a pool's standings make when no account it may send on has fresh
 * evidence (`evidenceGap`, or a failed read over a stale tracked window): every
 * such account has a window `Worth` holds (never read, its reading too old to
 * estimate by, no rate, or too wide a range), and the hold's words are each
 * one's way out (`Held.way`). An unread or stale window is never paced as
 * empty or let go unpaced. None while one account has fresh evidence (the
 * pace is the reading's, as it was), or one with none still stands by an
 * estimate or had its last usage read fail (it sends on its last reported
 * limits, as it did), or without standings.
 */
const worthHold = (accounts: ReadonlyArray<AccountStatus>, now: number, required: ReadonlyArray<string>, standings: Option.Option<Standings>): Option.Option<HeldPace> =>
  Option.flatMap(Option.filter(standings, () => noFreshEvidence(accounts, now, required)), (stands) => {
    // A login whose last usage read failed sends on its last reported limits, as it did, however old its reading
    // (owner, q339): it has no way, so the pool is not held while one is open.
    const ways = openAccounts(accounts, now).map((a) =>
      Option.match(failingSince(a), {
        onSome: () => [],
        onNone: () => Option.getOrElse(Option.fromUndefinedOr(stands[a.credentialID]), () => []).flatMap(({ window, standing }) =>
          Match.valueTags(standing, { Held: ({ way }) => [`${a.credentialID} ${window}: ${way}`], Paced: () => [] })),
      }))
    return Option.liftPredicate({
      ok: false, measured: false, admission: "held", eligible: [], reasonCode: "usage-unread",
      reason: `no account of the pool has usage it may be paced on: ${ways.flat().join("; ")}`,
      retryAt: nextRetryAt(now, [now + UNREAD_RETRY_MS]),
    } satisfies HeldPace, () => ways.every((each) => each.length > 0))
  })

/** When the login's last usage read failed, unless a read succeeded after it. */
const failingSince = (account: AccountStatus): Option.Option<number> =>
  Option.filter(Option.map(Option.fromUndefinedOr(account.usageReadFailure), (failure) => failure.failedAt), (failedAt) =>
    !Option.exists(Option.flatMap(Option.fromUndefinedOr(account.reading), (reading) => Option.fromUndefinedOr(reading.usage)), (usage) => usage.at >= failedAt))

/** The accounts a start could go out on but for their readings: signed in, no damaged record, no live hold. */
const openAccounts = (accounts: ReadonlyArray<AccountStatus>, now: number) =>
  accounts.filter((a) => !needsSignIn(a) && a.hold?.kind !== "record-unreadable" && Option.isNone(liveHold(a, now)))

/**
 * Whether no account a start could go out on has fresh evidence of its room
 * (`evidenceGap`, or a failed read over a stale tracked window), and there is
 * one: the only case the pool's standings decide (`worthHold`), so the pool
 * asks `Worth` then alone.
 */
export const noFreshEvidence = (accounts: ReadonlyArray<AccountStatus>, now: number, required: ReadonlyArray<string>): boolean => {
  const open = openAccounts(accounts, now)
  return open.length > 0 && open.every((a) => Option.isSome(evidenceGap(a, now, required)) || staleTracked(a, now))
}

const splitEvidence = (accounts: ReadonlyArray<AccountStatus>, now: number, required: ReadonlyArray<string>) => {
  const fresh: Array<AccountStatus> = []
  const gaps: Array<Gap> = []
  const heldUnread: Array<number> = []
  for (const account of accounts) {
    if (needsSignIn(account) || account.hold?.kind === "record-unreadable") continue
    const gap = evidenceGap(account, now, required)
    if (Option.isNone(gap)) {
      fresh.push(account)
      continue
    }
    const hold = liveHold(account, now)
    if (gap.value._tag === "Unreported" || Option.isNone(hold)) gaps.push(gap.value)
    else heldUnread.push(hold.value.until)
  }
  return { fresh, gaps, heldUnread }
}

/**
 * Whether placement may send a request of `model` on the account now, by the
 * account alone: not signed out, no damaged record, its reading evidence of
 * room (`evidenceGap`), no live hold of any kind, no window of the model's own
 * spent, and nothing at a hold line (`eligibleFor`). The logins a dispatch
 * names (`dispatchPace`'s `eligible`) are these, within the pace's even line;
 * the room the reset review counts (`hasRoom`) is these on a trusted reading.
 */
export const takesWork = (account: AccountStatus, now: number, model?: string, required: ReadonlyArray<string> = requiredScopes([account], model), liftMonth = false): boolean =>
  !needsSignIn(account) &&
  account.hold?.kind !== "record-unreadable" &&
  Option.isNone(evidenceGap(account, now, required)) &&
  eligibleFor([account], now, model, liftMonth).length > 0

/**
 * Whether the account is room for the running work, as the reset review reads
 * it (resets.ts): placement would send work there now (`takesWork`), on a
 * reading fresh enough to trust: each tracked window read in the last
 * STALE_AFTER_MS (30 min) or reported absent there, no failed usage read since
 * the last good one, and at least one tracked window REPORTED, under its hold
 * line. An unread or absent window is no room; an account may lack either.
 * With `model`, room for a request of that model (its own windows too).
 */
export const hasRoom = (account: AccountStatus, now: number, model?: string): boolean =>
  takesWork(account, now, model) &&
  !freshFailedUsage(account, now) &&
  TRACKED_WINDOWS.some((name) => accountWindow(account, name)._tag === "Reported")

/** What room an account has on its claim's room for one more request of `cost`: its rebased line less its use (`usedOf`), when it has one. */
export const roomLeft = (account: AccountStatus, now: number, plan?: PacePlan): Option.Option<number> =>
  Option.all([freshWeek(account, now), Option.fromUndefinedOr(plan?.rebase)]).pipe(Option.map(([week]) => lineOf(week.resetAt, now, plan) - usedOf(week.utilization, plan)))

/** When an account's planned line (`lineOf`, which never falls) has risen `short` more of its week; its reset at the latest. */
const roomAt = (account: AccountStatus, now: number, short: number, plan?: PacePlan): ReadonlyArray<number> =>
  Option.toArray(
    Option.all([freshWeek(account, now), Option.fromUndefinedOr(plan?.rebase)]).pipe(
      Option.map(([week]) => {
        const base = lineOf(week.resetAt, now, plan)
        const risen = (at: number) => lineOf(week.resetAt, at, plan) - base >= short - 1e-12
        if (!risen(week.resetAt)) return week.resetAt
        let before = now
        let after = week.resetAt
        while (after - before > 1) {
          const middle = Math.floor((before + after) / 2)
          if (risen(middle)) after = middle
          else before = middle
        }
        return after + 1
      }),
    ),
  )

/**
 * The pace of one request of a managed pool at its dispatch, the last point
 * before it goes out, and the logins it may go out on (`eligible`). Only
 * accounts read in the last STALE_AFTER_MS count (`freshWeek`): with none, the
 * request is held, whatever a stale reading said. Within the even line
 * (`ordinary`), every eligible account takes it (`eligibleFor`). Past it, on a
 * claim's room (`backed`), only an account whose own claim's room still holds
 * `cost` more (one request's fixed share of its week) takes it, so a cached
 * login never spends another login's refund, and two requests never spend one
 * reservation: the caller reserves `cost` on the account it chose (resets.ts
 * `Spend`) before the request goes out.
 */
export function dispatchPace(
  accounts: ReadonlyArray<AccountStatus>,
  now: number,
  plans: Readonly<Record<string, PacePlan>>,
  cost: number,
  model?: string,
  policy: DispatchPolicy = {},
): Pace {
  return withEachLogin(withForce(dispatchPaceOf(accounts, now, plans, cost, model, policy), accounts, now, policy), accounts, now, model)
}

/** A hold the accounts' own holds make, with each login's own named: the first opening alone hides what holds the others. */
const withEachLogin = (answer: Pace, accounts: ReadonlyArray<AccountStatus>, now: number, model?: string): Pace => {
  if (answer.ok || (answer.reasonCode !== "account-held" && answer.reasonCode !== "model-limit")) return answer
  // Every login needs a sign-in: the renew line says so, and which is never in a letter.
  if (Option.exists(Option.fromUndefinedOr(answer.signIn), (ids) => ids.length > 0)) return answer
  return { ...answer, reason: `${answer.reason}${eachLoginText(accounts.map((account) => ({
    credentialID: account.credentialID,
    own: liveHold(account, now),
    model: Option.map(refusedModel(account, now, model), (until) => ({ until })),
    spent: spentOwn(account, now, model),
  })), model)}` }
}

function dispatchPaceOf(
  accounts: ReadonlyArray<AccountStatus>,
  now: number,
  plans: Readonly<Record<string, PacePlan>>,
  cost: number,
  model?: string,
  policy: DispatchPolicy = {},
): Pace {
  const liftMonth = policy.forced === true
  const required = requiredScopes(accounts, model)
  const refusal = Option.orElse(fromAccountHolds(accounts, now, required, Option.fromUndefinedOr(policy.renew)), () => worthHold(accounts, now, required, Option.fromUndefinedOr(policy.standings)))
  if (Option.isSome(refusal)) return refusal.value
  const { fresh, gaps, heldUnread } = splitEvidence(accounts, now, required)
  const scoped = Arr.match(required, { onEmpty: () => "", onNonEmpty: (names) => `, and ${names.join(", ")} read as freshly` })
  const needs = `its weekly and 5-hour windows each read in the last ${Math.round(STALE_AFTER_MS / 60_000)} min with a valid reset, or reported there as not on the account${scoped}`
  const lacking = [...new Set(gaps.map(gapText))].join("; ")
  const unavailable = gaps.length > 0 && gaps.every((gap) => gap._tag === "Unreported")
  const evidenceTime = gaps.map((gap) => Match.value(gap).pipe(Match.tagsExhaustive({
    Unread: () => now + UNREAD_RETRY_MS,
    Unreported: ({ refreshAt }) => nextRetryAt(now, [refreshAt]),
  })))
  const of = Option.match(Option.fromUndefinedOr(model), { onNone: () => "", onSome: (id) => ` of ${id}` })
  const unreadHold = Option.map(Arr.head(gaps), (): HeldPace => {
    const reason: string[] = [`no account of the pool has a reading a request${of} of a managed pool goes out on (${needs}): ${lacking}`]
    if (unavailable) reason.push(alternate)
    return {
      ok: false,
      measured: false,
      reason: reason.join(". "),
      reasonCode: Match.value(unavailable).pipe(Match.when(true, () => "model-unreported" as const), Match.orElse(() => "usage-unread" as const)),
      retryAt: nextRetryAt(now, evidenceTime),
      admission: "held",
      eligible: [],
    }
  })
  const waitForLogin = Arr.match(heldUnread, {
    onEmpty: (): ReadonlyArray<HeldPace> => [],
    onNonEmpty: (ends): ReadonlyArray<HeldPace> => [{
      ok: false, measured: true, reasonCode: "account-held", admission: "held", eligible: [],
      reason: "the pool's other logins are held; read their usage after the first hold ends",
      retryAt: nextRetryAt(now, ends),
    }],
  })
  const damaged = unreadableAt(accounts)
  const waitForLoginOrRepair = [
    ...waitForLogin,
    ...Option.toArray(Option.map(Arr.head(damaged), () => unreadablePace(now, damaged))),
  ]
  if (fresh.length === 0 && Option.isSome(unreadHold)) return selectHold(unreadHold.value, waitForLoginOrRepair)
  const alternatives = [...Option.toArray(unreadHold), ...waitForLoginOrRepair]
  const inflight = Option.getOrElse(Option.fromUndefinedOr(policy.inflight), () => NO_INFLIGHT)
  const answer = budgetPace(fresh, now, inflight, model, plans, liftMonth)
  const open = accounts.filter((account) => takesWork(account, now, model, required, liftMonth))
  if (policy.priority === true && Option.isNone(Option.fromUndefinedOr(policy.auxiliary))) {
    const priority = fresh.filter((account) =>
      Option.isNone(Option.fromUndefinedOr(blockedUntil(account, now, model))) &&
      !TRACKED_WINDOWS.some((name) => accountWindow(account, name)._tag === "Reported" &&
        Option.exists(windowOf(account, name), (window) => window.utilization >= 1)))
    if (priority.length > 0) return {
      ok: true, measured: true, admission: "ordinary", eligible: priority.map((account) => account.credentialID),
      reason: "orchestrator priority: provider quota remains; worker weekly pace does not hold this request",
    }
  }
  // The pace may name fewer accounts than are open: past the even line, only those with no week to pace.
  const eligible = open.values().map((a) => a.credentialID).filter((id) =>
    Option.match(Option.fromUndefinedOr(answer.eligible), { onNone: () => true, onSome: (named) => named.includes(id) })).toArray()
  // A push can lift the even line, not the minimum evidence or any hard limit.
  if (policy.liftEvenLine === true && open.length > 0 && ((!answer.ok && answer.soft === true) || answer.ok))
    return { ok: true, measured: true, reason: answer.reason, admission: "ordinary", eligible: open.map((a) => a.credentialID) }

  const retry = (times: ReadonlyArray<number>) => {
    const windows = fresh.flatMap((a) => [
      ...Option.toArray(Option.map(freshWeek(a, now), (week) => week.resetAt)),
      ...Option.toArray(Option.map(Option.fromUndefinedOr(a.hold), (hold) => hold.until)),
      ...spentOwn(a, now, model).map((w) => w.resetAt),
      ...atHoldLines(a, now, liftMonth).map((binding) => binding.resetAt),
    ])
    return nextRetryAt(now, [...times, ...windows, ...evidenceTime])
  }
  const reasonWithGaps = (reason: string) => {
    if (gaps.length === 0) return reason
    return `${reason}; ${gaps.length} ${byCount(gaps.length, "account", "accounts")} more ${byCount(gaps.length, "has", "have")} no reading it may go out on (${needs}): ${lacking}`
  }
  const ordinaryCatchUp = () => Option.toArray(Option.fromUndefinedOr(budgetPace(fresh, now, inflight, model,
    Object.fromEntries(Object.entries(plans).map(([id, plan]) => [id, ordinaryPlan(plan)])), liftMonth).retryAt))
  // A limit the read accounts REPORT is what a person is told: the unread accounts are named in its reason
  // (`reasonWithGaps`) and their next read is in its retry (`evidenceTime`), so an unread login never hides a spent week.
  // A hold of another kind keeps the remedy order, where a read comes first.
  if (!answer.ok) return selectHold(
    { ...answer, reason: reasonWithGaps(answer.reason), retryAt: retry([answer.retryAt, ...ordinaryCatchUp()]), eligible: [] },
    Match.value(REPORTED_LIMITS.includes(answer.reasonCode)).pipe(
      // Another login's hold is a way back only when it ends first: a longer one never puts off the opening of the read accounts.
      Match.when(true, () => waitForLoginOrRepair.filter((held) => held.reasonCode !== "account-held" || held.retryAt < answer.retryAt)),
      Match.orElse(() => alternatives),
    ),
  )
  // An unmeasured pace with no eligible logins holds (`logins-unavailable`); one with open logins whose tracked windows
  // left nothing reported after a fresh usage read admits as unmeasured so UNKNOWN never blocks beyond one bounded read.
  if (!answer.measured) {
    if (eligible.length > 0) return { ...answer, eligible }
    return selectHold({
      ok: false, measured: false, admission: "held", reasonCode: "logins-unavailable", retryAt: nextRetryAt(now, []), eligible: [],
      reason: "the pool lists no logins; add or restore a login before trying again",
    }, alternatives)
  }
  if (answer.admission !== "backed") {
    // What the pace alone left out: open logins it did not name. Each still serves a run whose cache is there.
    const paced = open.flatMap((a) => Option.toArray(Option.liftPredicate(a.credentialID, (id) => !eligible.includes(id))))
    return { ...answer, eligible, ...Arr.match(paced, { onEmpty: () => ({}), onNonEmpty: (ids) => ({ paced: ids }) }) }
  }
  // Only primary work can spend a claim's room. Auxiliary work waits for ordinary room.
  const auxiliary = Option.fromUndefinedOr(policy.auxiliary)
  if (Option.isSome(auxiliary))
    return selectHold({
      ok: false,
      measured: true,
      reason: reasonWithGaps(`the pool is past its spend-evenly line, and a ${auxiliary.value} request does not spend the room a claimed reset gave back`),
      reasonCode: "auxiliary",
      retryAt: retry(ordinaryCatchUp()),
      admission: "held",
      eligible: [],
    }, alternatives)
  const backed = open.filter((a) => Option.exists(roomLeft(a, now, plans[a.credentialID]), (room) => room >= cost - 1e-9))
  if (backed.length > 0) return { ...answer, eligible: backed.map((a) => a.credentialID) }
  const increases = open.flatMap((a) =>
    Option.toArray(roomLeft(a, now, plans[a.credentialID])).flatMap((room) => roomAt(a, now, cost - room, plans[a.credentialID])),
  )
  return selectHold({
    ok: false,
    measured: true,
    soft: true,
    reasonCode: "reset-room",
    reason: reasonWithGaps(`the pool is past its spend-evenly line, and ${Arr.match(increases, {
      onEmpty: () => "no account with room from a claimed reset can take this model now",
      onNonEmpty: () => `no open account's room from a claimed reset holds one more request (${tenth(cost)} of its week)`,
    })}`),
    retryAt: retry([...ordinaryCatchUp(), ...increases]),
    admission: "held",
    eligible: [],
  }, alternatives)
}
