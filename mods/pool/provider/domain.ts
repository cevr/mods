// A pool provider as data: who it is, how its accounts sign in, what its usage
// windows are, what a limit answer is, whether it gives resets and what a launch
// needs of it. One provider is one folder holding one Layer of PoolProvider
// (service.ts) that answers in these shapes; pacing, holds, status, alerts, push
// and the usage record read these and never a provider's own answer. Nothing
// here names a provider (core-law.ts holds that for the whole pool).
import { Array as Arr, Data, Match, Option, Result, Schema } from "effect"
import { ClaimAnswer, QuotaResets, QuotaStatus, RefusalKind, RefusalScope, SCOPE_REPORT_SAMPLES, UnreadCause } from "../quota.ts"

/** A provider's own id: its folder's name and the first key of every usage record. */
export const ProviderId = Schema.NonEmptyString.pipe(Schema.brand("ProviderId"))
export type ProviderId = typeof ProviderId.Type

/** One signed-in account of a provider on this host: the host's credential id, never a token or a key. */
export const AccountId = Schema.NonEmptyString.pipe(Schema.brand("AccountId"))
export type AccountId = typeof AccountId.Type

/** How an account signs in: an OAuth sign-in, an API key, or the provider's own app holding the sign-in. */
export const LoginMethod = Schema.Literals(["oauth", "key", "app"])
export type LoginMethod = typeof LoginMethod.Type

/** Who chooses the account a request goes out on: the pool (it places each request), or the provider's client (the pool only paces and holds). */
export const Placement = Schema.Literals(["pool", "client"])
export type Placement = typeof Placement.Type

/** A window's length: a rolling span in minutes, the calendar month, or a quota whose length the provider does not state. */
export const Span = Schema.TaggedUnion({
  Rolling: { minutes: Schema.Int.check(Schema.isGreaterThan(0)) },
  Month: {},
  Unstated: {},
})
export type Span = typeof Span.Type

export const rolling = (minutes: number): Span => Span.cases.Rolling.make({ minutes })
export const MONTH: Span = Span.cases.Month.make({})
export const UNSTATED: Span = Span.cases.Unstated.make({})

/**
 * A window's key in every record and store: the span's name (`5h`, `7d`, `1mo`,
 * `quota`, else `<minutes>m`), then `:<model>` for a window that limits one
 * model alone. It is the name the pool's readings already hold a window under.
 */
export const WindowKey = Schema.NonEmptyString.pipe(Schema.brand("WindowKey"))
export type WindowKey = typeof WindowKey.Type

const FIVE_HOURS = 300
const WEEK = 10_080

const spanName = (span: Span): string =>
  Match.valueTags(span, {
    Rolling: ({ minutes }) =>
      Match.value(minutes).pipe(Match.when(FIVE_HOURS, () => "5h"), Match.when(WEEK, () => "7d"), Match.orElse((other) => `${other}m`)),
    Month: () => "1mo",
    Unstated: () => "quota",
  })

/** The key of the window `span` of the whole account, or of `model` alone. */
export const keyOf = (span: Span, model: Option.Option<string> = Option.none()): WindowKey =>
  WindowKey.make(Option.match(model, { onNone: () => spanName(span), onSome: (name) => `${spanName(span)}:${name}` }))

const minutesOf = (name: string): Option.Option<number> =>
  Option.filter(
    Option.map(Option.fromNullishOr(/^([1-9]\d*)m$/.exec(name)), (found) => Number(found[1])),
    (minutes) => Number.isSafeInteger(minutes),
  )

const spanOfName = (name: string): Option.Option<Span> =>
  Match.value(name).pipe(
    Match.when("5h", () => Option.some(rolling(FIVE_HOURS))),
    Match.when("7d", () => Option.some(rolling(WEEK))),
    Match.when("1mo", () => Option.some(MONTH)),
    Match.when("quota", () => Option.some(UNSTATED)),
    Match.orElse((other) => Option.map(minutesOf(other), rolling)),
  )

/** The span and the model a key names: none for a key no span has. `keyOf` of the answer is the key. */
export const windowOfKey = (key: string): Option.Option<{ readonly span: Span; readonly model: Option.Option<string> }> => {
  const cut = key.indexOf(":")
  const [name, model] = Option.match(Option.liftPredicate(cut, (at) => at >= 0), {
    onNone: () => [key, Option.none<string>()] as const,
    onSome: (at) => [key.slice(0, at), Option.liftPredicate(key.slice(at + 1), (rest) => rest !== "")] as const,
  })
  return Option.filter(
    Option.map(spanOfName(name), (span) => ({ span, model })),
    (found) => keyOf(found.span, found.model) === key,
  )
}

/** One usage window of an account at one reading. */
export const Window = Schema.Struct({
  span: Span,
  /** The model (or the provider's quota group) this window alone limits; absent for a window of the whole account. */
  model: Schema.optionalKey(Schema.NonEmptyString),
  /** The share used, 0 for none and 1 for all of it. */
  used: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * When the window empties (epoch ms), when the provider says. Never before the
   * provider's own reset: a reader may round it later, by less than RESET_SLACK_MS.
   */
  resetsAt: Schema.optionalKey(Schema.Finite),
  /** For a model's window: its whole allowance as a share of the account's weekly window (0 to 1). */
  ofWeekly: Schema.optionalKey(Schema.Finite),
  /** For a model's window: the share of the account's weekly window its use took (0 to 1). */
  weeklyUsed: Schema.optionalKey(Schema.Finite),
  /** When this window was read, when older than the usage that holds it (a window carried from an older reading). */
  at: Schema.optionalKey(Schema.Finite),
})
export type Window = typeof Window.Type

/**
 * How much later than the provider's own time a reader may put a reset or a
 * limit's end (a reader that rounds up to the next second and a little): the
 * pool then asks a moment late, never early.
 */
export const RESET_SLACK_MS = 2_000

/** Whether `read` is a reset a reader may give for the provider's `own`: not before it, and later by less than the slack. */
export const resetHolds = (read: number, own: number): boolean => read >= own && read - own < RESET_SLACK_MS

/** The key a window is kept under. */
export const windowKey = (window: Window): WindowKey => keyOf(window.span, Option.fromUndefinedOr(window.model))

/** Why an account (or one model on it) cannot take a request now, and until when (epoch ms) when the provider says. */
export const Limit = Schema.Struct({
  kind: RefusalKind,
  scope: RefusalScope,
  /** The model the limit is on, for a limit of scope `model`. */
  model: Schema.optionalKey(Schema.NonEmptyString),
  /** When it ends (epoch ms): as a window's reset, never before the provider's own time and later by less than RESET_SLACK_MS. */
  until: Schema.optionalKey(Schema.Finite),
})
export type Limit = typeof Limit.Type

/** The provider's usage endpoint as the pool has seen it answer for an account: its latest answer's time, and how many distinct answers confirmed it (capped). */
export const Evidence = Schema.Struct({ at: Schema.Finite, samples: Schema.Literals([1, SCOPE_REPORT_SAMPLES]) })
export type Evidence = typeof Evidence.Type

/**
 * One account's usage as its provider answered it at `at`: every window it
 * reported, as a list. With `status`, `evidence` and `absentAt` it holds
 * everything a reading of the pool holds, so one converts to the other and back
 * with nothing lost.
 */
export const Usage = Schema.Struct({
  at: Schema.Finite,
  /** The provider's own word on the account in this answer, when it gave one. */
  status: Schema.optionalKey(QuotaStatus),
  /** What its usage endpoint has answered so far, for a usage that came from it or was carried on from one. */
  evidence: Schema.optionalKey(Evidence),
  windows: Schema.Array(Window),
  /** The provider's declared windows it said the account has none of. */
  absent: Schema.optionalKey(Schema.Array(WindowKey)),
  /** When an absence was read, by its key, for each one not read at `at` (an absence carried from an older usage, as a window's `at`). */
  absentAt: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  /** The answer's fields that hold a window in a shape the provider's reader does not know, by the provider's names. */
  unrecognised: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The limit the account is under now, when the answer shows one. */
  limit: Schema.optionalKey(Limit),
  /** The account's rate-limit resets, for a provider that gives them and an answer that read them. */
  resets: Schema.optionalKey(QuotaResets),
})
export type Usage = typeof Usage.Type

/** A usage's absences, each with the time it was read: its own when carried, else the usage's. */
export const absences = (usage: Usage): ReadonlyArray<{ readonly window: WindowKey; readonly at: number }> =>
  Option.getOrElse(Option.fromUndefinedOr(usage.absent), (): ReadonlyArray<WindowKey> => []).map((window) => ({
    window,
    at: Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(usage.absentAt), (times) => Option.fromUndefinedOr(times[window])), () => usage.at),
  }))

/** A usage the provider could not be read for: the cause, and when to ask again when it said. Never a usage of nothing. */
export class UsageUnread extends Schema.TaggedError<UsageUnread>()("UsageUnread", {
  provider: ProviderId,
  account: AccountId,
  cause: UnreadCause,
  retryAt: Schema.optionalKey(Schema.Finite),
}) {}

/** The provider's accounts could not be listed. */
export class AccountsUnavailable extends Schema.TaggedError<AccountsUnavailable>()("AccountsUnavailable", {
  provider: ProviderId,
  message: Schema.String,
}) {}

/** One signed-in account as the pool lists it. */
export const Account = Schema.Struct({
  provider: ProviderId,
  id: AccountId,
  /** As a person tells it from the others (an email, a label): never a secret. */
  label: Schema.optionalKey(Schema.String),
  /** The account must sign in again before it can be read or used. */
  signIn: Schema.optionalKey(Schema.Literal(true)),
})
export type Account = typeof Account.Type

/**
 * What a provider answered a request with, as its limit reader takes it: an
 * HTTP response (status, headers by name, the body's text) or a line its own
 * client printed. `model` is the model the request asked for.
 */
export type Answer = Data.TaggedEnum<{
  Http: { readonly status: number; readonly header: (name: string) => Option.Option<string>; readonly body: Option.Option<string>; readonly model: Option.Option<string> }
  Line: { readonly text: string; readonly model: Option.Option<string> }
}>
export const Answer = Data.taggedEnum<Answer>()

/**
 * A launch asking the provider's own gate: the model, the account when one is
 * chosen, and how many of the provider's launches the caller counts running,
 * when it counts. A provider that counts its own (the fleet's busy set, as its
 * hosts report it) reads its own and may ignore `running`.
 */
export const LaunchAsk = Schema.Struct({
  model: Schema.NonEmptyString,
  account: Schema.optionalKey(AccountId),
  running: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  now: Schema.Finite,
})
export type LaunchAsk = typeof LaunchAsk.Type

/**
 * The gate's answer: start, or hold until a finite time after the ask and say
 * why. The time is the provider's promise: a Layer over a gate that can name a
 * time at or before the ask moves it just past the ask, never drops the hold.
 */
export const LaunchAnswer = Schema.TaggedUnion({
  Admitted: {},
  Held: { retryAt: Schema.Finite, cause: Schema.NonEmptyString },
})
export type LaunchAnswer = typeof LaunchAnswer.Type
export const ADMITTED: LaunchAnswer = LaunchAnswer.cases.Admitted.make({})

/** What a launch needs of a provider before it starts. */
export const Admission = Schema.Struct({
  placement: Placement,
  /** The provider has a word of its own on a launch beyond its windows (a cap on running agents, a model's quota group): the pool asks `gate`. */
  gated: Schema.Boolean,
})
export type Admission = typeof Admission.Type

/** A provider, as data. */
export const Provider = Schema.Struct({
  id: ProviderId,
  /** As its renew line and the status name it to a person. */
  name: Schema.NonEmptyString,
  /**
   * Its default integrations: the host integrations whose logins are its accounts
   * when the host's configuration binds none to it. The configuration may bind
   * any integration id to any provider (`Bindings`); `bind` says whose each is.
   */
  integrations: Schema.NonEmptyArray(Schema.NonEmptyString),
  login: LoginMethod,
  /** The windows the pool tracks on every account of it: one missing from a usage reads unknown, never unlimited. */
  windows: Schema.Array(WindowKey),
  /** Whether it gives rate-limit resets an account can claim. */
  resets: Schema.Boolean,
  admission: Admission,
})
export type Provider = typeof Provider.Type

/** The integrations the host's configuration gives a provider, by integration id: each wins over every provider's default. */
export type Bindings = Readonly<Record<string, ProviderId>>

/** Why the providers of a host cannot be told apart: an id two of them have, an integration two of them default to with no binding to settle it, or a binding to a provider that is not there. */
export class ProvidersClash extends Schema.TaggedError<ProvidersClash>()("ProvidersClash", {
  ids: Schema.Array(Schema.String),
  integrations: Schema.Array(Schema.String),
  unknown: Schema.Array(Schema.String),
}) {}

/**
 * Whose each integration is: the provider the configuration binds it to, else
 * the one provider that defaults to it. In the order of the bindings, then of
 * the providers and their defaults.
 */
export const bind = (providers: ReadonlyArray<Provider>, bindings: Bindings): Result.Result<ReadonlyArray<readonly [integration: string, provider: ProviderId]>, ProvidersClash> => {
  const ids = providers.map((provider) => provider.id)
  const bound = Object.entries(bindings)
  const defaults = providers.flatMap((provider) => provider.integrations.filter((integration) => !Object.hasOwn(bindings, integration)).map((integration) => [integration, provider.id] as const))
  const names = defaults.map(([integration]) => integration)
  const clash = {
    ids: Arr.dedupe(ids.filter((id, index) => ids.indexOf(id) !== index)),
    integrations: Arr.dedupe(names.filter((name, index) => names.indexOf(name) !== index)),
    unknown: bound.filter(([, id]) => !ids.includes(id)).map(([integration]) => integration),
  }
  return Option.match(Option.liftPredicate(clash, (found) => found.ids.length + found.integrations.length + found.unknown.length > 0), {
    onNone: () => Result.succeed([...bound, ...defaults]),
    onSome: (found) => Result.fail(new ProvidersClash(found)),
  })
}

/** The answer of a reset claim, in the pool's one vocabulary. */
export { ClaimAnswer }

/** What a claim of a provider with no resets answers. */
export const NO_RESETS: ClaimAnswer = { outcome: "no-credit", message: "the provider gives no resets" }

/** One kept usage reading: one window of one account of one provider at one time. */
export const UsageRecord = Schema.Struct({
  provider: ProviderId,
  account: AccountId,
  window: WindowKey,
  reading: Schema.Struct({ used: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)), resetsAt: Schema.optionalKey(Schema.Finite) }),
  at: Schema.Finite,
})
export type UsageRecord = typeof UsageRecord.Type

/**
 * How far back a window's kept usage reaches from its newest record: the longest
 * span a tracked window has (a month) and a few days, so a whole window's
 * history is always there and the store stops growing.
 */
export const USAGE_RETAIN_MS = 35 * 24 * 3_600_000

/** What a usage record is kept under: a second record of the same key and time replaces nothing. */
export const UsageKey = Schema.Struct({ provider: ProviderId, account: AccountId, window: WindowKey })
export type UsageKey = typeof UsageKey.Type

/** The records one usage of an account is kept as: one per window, at the window's own time when it was carried. */
export const recordsOf = (provider: ProviderId, account: AccountId, usage: Usage): ReadonlyArray<UsageRecord> =>
  usage.windows.map((window) => ({
    provider,
    account,
    window: windowKey(window),
    reading: { used: window.used, ...Option.match(Option.fromUndefinedOr(window.resetsAt), { onNone: () => ({}), onSome: (resetsAt) => ({ resetsAt }) }) },
    at: Option.getOrElse(Option.fromUndefinedOr(window.at), () => usage.at),
  }))

/** The limited windows of a usage: each at or past its whole allowance. */
export const spent = (usage: Usage): ReadonlyArray<Window> => usage.windows.filter((window) => window.used >= 1)
