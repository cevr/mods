// A pool provider as data: who it is, how its accounts sign in, what its usage
// windows are, what a limit answer is, whether it gives resets and what a launch
// needs of it. One provider is one folder holding one Layer of PoolProvider
// (service.ts) that answers in these shapes; pacing, holds, status, alerts, push
// and the usage record read these and never a provider's own answer. Nothing
// here names a provider (core-law.ts holds that for the whole pool).
import { AGREEMENT_UNAVAILABLE, FLEET_UNAVAILABLE } from "@dotfiles/decider/hold-reason"
import { Array as Arr, Data, Match, Option, Order, Result, Schema } from "effect"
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
 * HTTP response (status, headers by name, the body's text) or a line: one its
 * own client printed, or one frame of a response's stream. `model` is the model the request asked for.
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
  /**
   * How many starts one of its accounts admits at once while what one start is
   * worth is not known (no rate learned yet) and the account stands under its
   * pace line; none said: one at a time. The owner's word for a provider
   * (Dec 25: base sixteen), for the whole time no
   * rate gives a start a worth, the minutes between usage reads included: a
   * window held then for want of a rate, or for a range too wide to pace by,
   * still admits this many while its floor is under the line. It is no cap:
   * it bounds nothing once a start's worth is known, and a window never read,
   * stale, or at its line admits none. worth.ts `widthOf` is its one reader
   * (core-law.ts `--caps`).
   */
  unrated: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
})
export type Admission = typeof Admission.Type

// ── What a provider's resets are ──

/**
 * A reset's kind as it is stored: in a reading's credits, a push's approved
 * kinds and every reset and claim record. The core knows it as a name alone;
 * which names there are and what a person reads for each is the provider's
 * data (`ResetPolicy.kinds`). A name once stored is never renamed.
 */
export const ResetKind = Schema.NonEmptyString
export type ResetKind = typeof ResetKind.Type

/** The name a provider's resets are stored under, in every reset and claim record and the claim lease. A name once stored is never renamed. */
export const ResetKey = Schema.NonEmptyString
export type ResetKey = typeof ResetKey.Type

/** One kind of reset a provider gives. */
export const ResetKindData = Schema.Struct({
  kind: ResetKind,
  /** As the owner reads it. */
  label: Schema.NonEmptyString,
  /** As a claim's notice names it, when that is not the label. */
  notice: Schema.optionalKey(Schema.NonEmptyString),
  /** The one window whose end a claim of this kind serves, for a kind that is one window's. A kind with none serves the time the account is spent until when a claim empties all, else the weekly window's end. */
  period: Schema.optionalKey(WindowKey),
})
export type ResetKindData = typeof ResetKindData.Type

/** How a credit's kind is told. */
export const KindRule = Schema.TaggedUnion({
  /** Every credit is of the one kind, whatever it names. */
  One: { kind: ResetKind },
  /**
   * A credit is of the kind it names. One that names none is told by what a
   * claim does: `givesBack` when it gives back to the weekly window, else
   * `alone.kind` when it clears the window the provider names `alone.name` and
   * no other, `others` when it clears other windows and not that one, else `both`.
   */
  Named: { givesBack: ResetKind, alone: Schema.Struct({ name: Schema.NonEmptyString, kind: ResetKind }), others: ResetKind, both: ResetKind },
})
export type KindRule = typeof KindRule.Type

/**
 * What a provider's resets are and what a claim of one does: all of it data,
 * so the pool's reset work reads this and never a provider's name.
 */
export const ResetPolicy = Schema.Struct({
  key: ResetKey,
  kinds: Schema.NonEmptyArray(ResetKindData),
  kind: KindRule,
  /**
   * What a claim empties: `all`, every window of the whole account (it then
   * serves the time the account is spent until); or `named`, the windows the
   * credit names (one that names none is judged by the hold it was claimed for).
   */
  clears: Schema.Literals(["all", "named"]),
  /** The provider's own names of its windows, as a credit's `clears` spells them, by the key the pool keeps each under. A name not here is its own key. */
  names: Schema.Record(Schema.String, WindowKey),
  /** Whether a claim keeps the weekly window's deadline or restarts the week. Only resets that keep it can be planned ahead as capacity. */
  deadline: Schema.Literals(["kept", "restarted"]),
})
export type ResetPolicy = typeof ResetPolicy.Type

// ── What a provider's models are ──

/** The kinds of token a request is counted in, as a provider's API prices them: in the order of a price row. */
export const TokenKind = Schema.Literals(["input", "cacheWrite", "cacheRead", "output"])
export type TokenKind = typeof TokenKind.Type
export const TOKEN_KINDS: ReadonlyArray<TokenKind> = ["input", "cacheWrite", "cacheRead", "output"]

const TokenCount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
/** Tokens by kind. `output` counts reasoning too. A kind a provider does not report is 0, never guessed. */
export const Tokens = Schema.Struct({ input: TokenCount, cacheWrite: TokenCount, cacheRead: TokenCount, output: TokenCount })
export type Tokens = typeof Tokens.Type

/** A model's rates, $ per million tokens: input, cache write (shortest lifetime), cache read, output. */
const Rate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
export const Price = Schema.Tuple([Rate, Rate, Rate, Rate])
export type Price = typeof Price.Type

/** How a provider's model ids name their family, and what its models cost. */
export const Models = Schema.Struct({
  /**
   * A pattern over a model id (lower case, its integration prefix cut) whose
   * first group is the family, written with a capital when `capital`. An id it
   * does not match is not this provider's to name.
   */
  family: Schema.Struct({ pattern: Schema.NonEmptyString, capital: Schema.Boolean }),
  /** A price row by model id. A model with no row weighs as a row of its family, else of the family that one extends. */
  prices: Schema.Record(Schema.String, Price),
  /**
   * The token kinds its usage reports, when not all four. A kind it cannot see
   * is counted 0 and has no rate of its own: what the provider bills for it is
   * inside the kinds it does report, and is learned there.
   */
  kinds: Schema.optionalKey(Schema.NonEmptyArray(TokenKind)),
  /**
   * Its quota groups: for a window whose `model` is a group of several models
   * and no family's name, a pattern over a family's name (any case) that says
   * which families' spends the window counts. A family is how a model weighs;
   * a group is what a meter limits; a provider whose meters are by group says
   * here how the two meet. A window whose model no group names counts the
   * family of that very name, as it always did.
   */
  groups: Schema.optionalKey(Schema.Record(Schema.String, Schema.NonEmptyString)),
  /**
   * Its declared allowance per account and window, in millions of input-equivalent
   * tokens (each kind weighed by its price over the input price): the rate
   * before any row was learned, and the whole of it for a window the provider
   * gives no meter for (one not in `windows`), which is then paced by tokens alone.
   */
  allowance: Schema.optionalKey(Schema.Array(Schema.Struct({ window: WindowKey, mtok: Schema.Finite.check(Schema.isGreaterThan(0)) }))),
  /**
   * For a provider whose one meter draws its models of a family down at their
   * own prices: how many of the family's tokens one token of a model counts as,
   * by model id (any effort suffix after it, `-high`, is the same model). A
   * model with no weight counts 1, as every model of a provider without these does.
   */
  weights: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite.check(Schema.isGreaterThan(0)))),
})
export type Models = typeof Models.Type

/** A provider, as data. */
/** A prompt-cache lifetime a request can name. */
export const CacheLifetime = Schema.Literals(["5m", "1h"])
export type CacheLifetime = typeof CacheLifetime.Type

/** The roles a cache lifetime is kept for: the orchestration roles, and the session that starts them. */
export const LifetimeRole = Schema.Literals(["main", "implementor", "verifier", "worker"])
export type LifetimeRole = typeof LifetimeRole.Type

/**
 * The lifetime a role's session earns once its prompt has grown to `atTokens`: written at the session's next write
 * that is paid anyway (its first, or one after its cache expired), never over a warm prefix (mods/pool/accounts.ts
 * `requestCache`). Re-tuned from the daily riff's per-band prices (mods/pool/lifetimes.test.ts).
 */
export const GrownLifetime = Schema.Struct({
  lifetime: CacheLifetime,
  atTokens: Schema.Int.check(Schema.isGreaterThan(0)),
  roles: Schema.NonEmptyArray(LifetimeRole),
})
export type GrownLifetime = typeof GrownLifetime.Type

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
  /** What those resets are: there exactly when `resets` is true (`flaws`). */
  reset: Schema.optionalKey(ResetPolicy),
  /** Its models' families and prices, for a provider whose use the pool weighs. */
  models: Schema.optionalKey(Models),
  /**
   * Its hosts tell each other its accounts' usage (`PeerReports`): its record
   * travels in the fleet report under a field of its id, and the status
   * answers its lines under a method of its id. So its id is on the wire.
   */
  reports: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The owner's sign-in command signs its accounts in: under a label that
   * carries its `prefix` (`<prefix>:<label>`), or a bare label for the one
   * provider with none. The owner types it, so it never changes.
   */
  signIn: Schema.optionalKey(Schema.Struct({ prefix: Schema.optionalKey(Schema.NonEmptyString) })),
  admission: Admission,
  /**
   * The prompt-cache lifetimes a request to it may name (mods/pool/lifetimes.ts), and the one an orchestration role's
   * requests name by default. None for a provider that caches on its own rules: a request cannot choose.
   */
  cache: Schema.optionalKey(Schema.Struct({ lifetimes: Schema.NonEmptyArray(CacheLifetime), role: CacheLifetime, grown: Schema.optionalKey(GrownLifetime) })),
  /**
   * How long it keeps a prompt cache by its own rule, one no request chooses (ms): the pool keeps a session on its
   * login that long, whatever lifetime the session's agent keeps on a provider that lets it choose. Absent: the pool's
   * own `cacheLifeMs`, and an agent's lifetime where the request names one.
   */
  cacheLifeMs: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
})
export type Provider = typeof Provider.Type

/** The reset policy stored under `key`, among `providers`. */
export const policyOf = (providers: ReadonlyArray<Provider>, key: string): Option.Option<ResetPolicy> =>
  Arr.findFirst(providers, (provider) => Option.filter(Option.fromUndefinedOr(provider.reset), (policy) => policy.key === key))

/** A credit's kind by its provider's rule. */
export const kindOf = (policy: ResetPolicy, credit: { readonly kind?: string; readonly clears?: ReadonlyArray<string>; readonly givesBack?: boolean }): ResetKind =>
  Match.valueTags(policy.kind, {
    One: ({ kind }) => kind,
    Named: (rule) =>
      Option.getOrElse(Option.fromUndefinedOr(credit.kind), () => {
        const clears = Option.getOrElse(Option.fromUndefinedOr(credit.clears), (): ReadonlyArray<string> => [])
        const alone = clears.includes(rule.alone.name)
        const others = clears.some((name) => name !== rule.alone.name)
        return Match.value({ gives: credit.givesBack === true, alone, others }).pipe(
          Match.when({ gives: true }, () => rule.givesBack),
          Match.when({ alone: true, others: false }, () => rule.alone.kind),
          Match.when({ alone: false, others: true }, () => rule.others),
          Match.orElse(() => rule.both),
        )
      }),
  })

/** The data of a kind of reset, among `providers`: kinds are told apart by name alone, whoever gives them. */
export const kindData = (providers: ReadonlyArray<Provider>, kind: string): Option.Option<ResetKindData> =>
  Arr.findFirst(resetKinds(providers), (each) => each.kind === kind)

/** Every kind of reset the providers give, in their order and each one's own: the order a person is told them in. */
export const resetKinds = (providers: ReadonlyArray<Provider>): ReadonlyArray<ResetKindData> =>
  providers.flatMap((provider) => Option.match(Option.fromUndefinedOr(provider.reset), { onNone: (): ReadonlyArray<ResetKindData> => [], onSome: (policy) => policy.kinds }))

/** A kind as the owner reads it, or as a claim's notice names it: the kind's own name for one no provider declares. */
export const kindLabel = (providers: ReadonlyArray<Provider>, kind: string, where: "label" | "notice" = "label"): string =>
  Option.match(kindData(providers, kind), {
    onNone: () => kind,
    onSome: (data) => Match.value(where).pipe(Match.when("notice", () => Option.getOrElse(Option.fromUndefinedOr(data.notice), () => data.label)), Match.orElse(() => data.label)),
  })

/** The window keys a credit's `clears` names, by its provider's names. */
export const clearedBy = (policy: ResetPolicy, clears: ReadonlyArray<string>): ReadonlyArray<string> =>
  clears.map((name) => Option.getOrElse(Option.fromUndefinedOr(policy.names[name]), () => name))

/** A model id as the tables hold it: its integration prefix cut. */
export const modelId = (model: string): string => model.replace(/^[\w-]+\//, "")

const patternOf = Option.liftThrowable((pattern: string) => new RegExp(pattern))

const groupPattern = Option.liftThrowable((pattern: string) => new RegExp(pattern, "i"))

/**
 * Whether a window of `provider` counts a spend of a family: every family for
 * a window of the whole account; for a window on one model, the families its
 * provider's data puts in that group (`Models.groups`), else the family of the
 * window's own name, spelled as it is. The one rule of which spends a window
 * counts: nothing else compares a family with a window.
 */
export const countedBy = (provider: Option.Option<Provider>, window: string): ((family: string) => boolean) =>
  Option.match(Option.flatMap(windowOfKey(window), (found) => found.model), {
    onNone: () => () => true,
    onSome: (model) =>
      Option.match(Option.flatMap(provider, (data) => Option.flatMap(Option.fromUndefinedOr(data.models), (models) => Option.flatMap(Option.fromUndefinedOr(models.groups), (groups) => Option.fromUndefinedOr(groups[model])))), {
        onNone: () => (family: string) => family === model,
        onSome: (pattern) => (family: string) => Option.exists(groupPattern(pattern), (found) => found.test(family)),
      }),
  })

const familyIn = (models: Models, id: string): Option.Option<string> =>
  Option.map(
    Option.flatMap(patternOf(models.family.pattern), (pattern) => Option.flatMap(Option.fromNullishOr(pattern.exec(id)), (found) => Option.fromUndefinedOr(found[1]))),
    (name) => Option.match(Option.liftPredicate(name, () => models.family.capital), { onNone: () => name, onSome: (lower) => lower.charAt(0).toUpperCase() + lower.slice(1) }),
  )

const modelsOf = (providers: ReadonlyArray<Provider>): ReadonlyArray<Models> => providers.flatMap((provider) => Option.toArray(Option.fromUndefinedOr(provider.models)))

/** A model's family as the tally names it: by the first provider whose pattern its id matches, else its id. */
export const familyOf = (providers: ReadonlyArray<Provider>, model: string): string => {
  const id = modelId(model).toLowerCase()
  return Option.getOrElse(Arr.findFirst(modelsOf(providers), (models) => familyIn(models, id)), () => id)
}

/** Every price row, in the providers' order and each one's own. */
export const pricesOf = (providers: ReadonlyArray<Provider>): ReadonlyArray<readonly [model: string, price: Price]> =>
  modelsOf(providers).flatMap((models) => Object.entries(models.prices))

/** A model's price row: its own, else the first row of its family, else of the family that one extends (cut at its last `-`). */
export const priceOf = (providers: ReadonlyArray<Provider>, model: string): Option.Option<Price> => {
  const rows = pricesOf(providers)
  const ofFamily = (family: string): Option.Option<Price> =>
    Option.orElse(Option.map(Arr.findFirst(rows, ([id]) => familyOf(providers, id) === family), ([, row]) => row), () =>
      Option.flatMap(Option.liftPredicate(family.lastIndexOf("-"), (cut) => cut > 0), (cut) => ofFamily(family.slice(0, cut))),
    )
  return Option.orElse(Option.map(Arr.findFirst(rows, ([id]) => id === modelId(model)), ([, row]) => row), () => ofFamily(familyOf(providers, model)))
}

/** A provider's declared windows that limit one model alone. */
export const modelWindows = (provider: Provider): ReadonlyArray<WindowKey> =>
  provider.windows.filter((key) => Option.exists(windowOfKey(key), (found) => Option.isSome(found.model)))

/**
 * The model windows the pool asks of every account it places a request on,
 * before any is read: those of the providers whose requests the pool places. A
 * provider whose own client places them is not read per model by the pool.
 */
export const declaredModelWindows = (providers: ReadonlyArray<Provider>): ReadonlyArray<WindowKey> =>
  Arr.dedupe(providers.filter((provider) => provider.admission.placement === "pool").flatMap(modelWindows))

/**
 * What a reporting provider puts on the wire under its id: the status method
 * that passes its own question and answer through (service.ts `PeerReport`),
 * and the fleet report's field that holds its record. Its data module spells both keys as its id, once, and the catalog
 * joins them into the status contract and the report.
 */
export const REPORT_METHOD = { input: { type: "object" }, output: { type: "object" } } as const
export const ReportField = Schema.optionalKey(Schema.Json)

/**
 * Whose a label of the owner's sign-in command is, and the label as that
 * provider knows it: the provider whose prefix it carries, else the one whose
 * labels are bare (a label with a prefix nobody has is a bare label, whole).
 */
export const signInFor = (providers: ReadonlyArray<Provider>, label: string): Option.Option<{ readonly provider: ProviderId; readonly label: string }> => {
  const signing = providers.flatMap((provider) => Option.toArray(Option.map(Option.fromUndefinedOr(provider.signIn), (signIn) => ({ id: provider.id, prefix: Option.fromUndefinedOr(signIn.prefix) }))))
  const carried = Arr.findFirst(signing, (each) => Option.flatMap(each.prefix, (prefix) => Option.map(Option.liftPredicate(label, (whole) => whole.startsWith(`${prefix}:`)), (whole) => ({ provider: each.id, label: whole.slice(prefix.length + 1) }))))
  return Option.orElse(carried, () => Option.map(Arr.findFirst(signing, (each) => Option.isNone(each.prefix)), (bare) => ({ provider: bare.id, label })))
}

/** The ids of the providers whose hosts report to each other: each a field of the fleet report and a method of the status. */
export const reportKeys = (providers: ReadonlyArray<Provider>): ReadonlyArray<ProviderId> =>
  providers.flatMap((provider) => Option.toArray(Option.liftPredicate(provider.id, () => provider.reports === true)))

const doubled = (names: ReadonlyArray<string>): ReadonlyArray<string> => Arr.dedupe(names.filter((name, index) => names.indexOf(name) !== index))

/**
 * What is wrong with providers' data, in words; nothing when it is sound.
 * Sign-ins: one provider at most takes bare labels, and no two a prefix.
 * Resets: a policy exactly where `resets` is true; no two providers store
 * resets under one key or give a kind of one name (a kind is read by its name
 * alone); a rule gives only declared kinds; a kind's period and every named
 * window is a window key. Models: a family pattern is a pattern with a group;
 * a quota group is the model of one of the provider's windows and its pattern
 * is a pattern; a provider's own price rows are named by its own pattern, not
 * by an earlier provider's; and every family its price rows name is counted by
 * one of its windows (else its spends would move no window it paces by).
 */
export const flaws = (providers: ReadonlyArray<Provider>): ReadonlyArray<string> => {
  const policies = providers.flatMap((provider) => Option.toArray(Option.fromUndefinedOr(provider.reset)))
  const isKey = (key: string) => Option.isSome(windowOfKey(key))
  const ruled = (policy: ResetPolicy): ReadonlyArray<string> =>
    Match.valueTags(policy.kind, { One: ({ kind }) => [kind], Named: (rule) => [rule.givesBack, rule.alone.kind, rule.others, rule.both] })
  const prefixes = providers.flatMap((provider) => Option.toArray(Option.map(Option.fromUndefinedOr(provider.signIn), (signIn) => Option.getOrElse(Option.fromUndefinedOr(signIn.prefix), () => ""))))
  return [
    ...doubled(prefixes).map((prefix) => Option.match(Option.liftPredicate(prefix, (each) => each !== ""), { onNone: () => "two providers sign in bare labels", onSome: (each) => `two providers sign in under ${each}:` })),
    ...providers.flatMap((provider) => Option.toArray(Option.liftPredicate(`${provider.id}: resets and its reset policy disagree`, () => provider.resets !== Option.isSome(Option.fromUndefinedOr(provider.reset))))),
    ...doubled(policies.map((policy) => policy.key)).map((key) => `two providers store resets under ${key}`),
    ...doubled(policies.flatMap((policy) => policy.kinds.map((each) => each.kind))).map((kind) => `the reset kind ${kind} is declared twice`),
    ...policies.flatMap((policy) => ruled(policy).flatMap((kind) => Option.toArray(Option.liftPredicate(`${policy.key}: its rule gives the undeclared kind ${kind}`, () => !policy.kinds.some((each) => each.kind === kind))))),
    ...policies.flatMap((policy) =>
      [...policy.kinds.flatMap((each) => Option.toArray(Option.fromUndefinedOr(each.period))), ...Object.values(policy.names)].flatMap((key) => Option.toArray(Option.liftPredicate(`${policy.key}: ${key} is no window key`, () => !isKey(key)))),
    ),
    ...providers.flatMap((provider) =>
      Option.toArray(Option.fromUndefinedOr(provider.models)).flatMap((models) =>
        Option.toArray(Option.liftPredicate(`${provider.id}: its family pattern is no pattern with a group`, () => !Option.exists(patternOf(`${models.family.pattern}|`), (pattern) => Option.exists(Option.fromNullishOr(pattern.exec("")), (found) => found.length > 1)))),
      ),
    ),
    ...providers.flatMap((provider) =>
      Option.toArray(Option.fromUndefinedOr(provider.models)).flatMap((models) => {
        const groups = Object.entries(Option.getOrElse(Option.fromUndefinedOr(models.groups), () => ({})))
        const ids = Object.keys(models.prices)
        const families = Arr.dedupe(ids.map((id) => familyOf(providers, id)))
        return [
          ...groups.flatMap(([group]) => Option.toArray(Option.liftPredicate(`${provider.id}: its quota group ${group} is the model of none of its windows`, () => !provider.windows.some((key) => Option.exists(windowOfKey(key), (found) => Option.contains(found.model, group)))))),
          ...groups.flatMap(([group, pattern]) => Option.toArray(Option.liftPredicate(`${provider.id}: the pattern of its quota group ${group} is no pattern`, () => Option.isNone(groupPattern(pattern))))),
          ...ids.flatMap((id) => Option.toArray(Option.liftPredicate(`${provider.id}: its price row ${id} is named by another provider's pattern`, () => familyOf(providers, id) !== Option.getOrElse(familyIn(models, modelId(id).toLowerCase()), () => modelId(id).toLowerCase())))),
          ...families.flatMap((family) => Option.toArray(Option.liftPredicate(`${provider.id}: none of its windows counts its family ${family}`, () => !provider.windows.some((key) => countedBy(Option.some(provider), key)(family))))),
        ]
      }),
    ),
  ]
}

/**
 * What the host's configuration holds beyond the bindings: nothing of it is a
 * provider's to say, and none of it is written in the core.
 */
export const Defaults = Schema.Struct({
  /** The integration a stored hold that names none was made on (holds once named none). */
  integration: Schema.NonEmptyString,
  /** The pools of `to` take the held work of the pools of `from` while every account of `from` is spent. */
  spill: Schema.Array(Schema.Struct({ from: ProviderId, to: ProviderId })),
})
export type Defaults = typeof Defaults.Type

/** The reset keys whose pools' held work the pools of `key` take while every account of theirs is spent. */
export const spillsFrom = (providers: ReadonlyArray<Provider>, defaults: Defaults, key: string): ReadonlyArray<ResetKey> => {
  const keyOfId = (id: ProviderId) => Option.flatMap(Arr.findFirst(providers, (provider) => provider.id === id), (provider) => Option.map(Option.fromUndefinedOr(provider.reset), (policy) => policy.key))
  return defaults.spill.filter(({ to }) => Option.contains(keyOfId(to), key)).flatMap(({ from }) => Option.toArray(keyOfId(from)))
}

/** What is wrong with a host's defaults, in words: an integration nobody answers, or work spilled from or to a provider that is not there, gives no resets, or is itself. */
export const defaultsFlaws = (providers: ReadonlyArray<Provider>, bound: ReadonlyArray<readonly [integration: string, provider: ProviderId]>, defaults: Defaults): ReadonlyArray<string> => {
  const resets = (id: ProviderId) => providers.some((provider) => provider.id === id && provider.resets)
  return [
    ...Option.toArray(Option.liftPredicate(`the default integration ${defaults.integration} is nobody's`, () => !bound.some(([integration]) => integration === defaults.integration))),
    ...defaults.spill.flatMap(({ from, to }) => [from, to].flatMap((id) => Option.toArray(Option.liftPredicate(`work spills by ${id}, which gives no resets here`, () => !resets(id))))),
    ...defaults.spill.flatMap(({ from, to }) => Option.toArray(Option.liftPredicate(`${from} spills to itself`, () => from === to))),
  ]
}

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

// ── Launch agreement across peers ──

/** The negotiated launch admission protocol version every peer's report must advertise. */
export const LAUNCH_PROTOCOL = 1 as const

/** How far a peer's clock may differ from this host's before launch agreement holds on skew (ms). */
export const PEER_SKEW_MS = 60_000

/**
 * How long a peer a launch found silent (no answer to its lease ask or report) is remembered without being asked
 * again: a burst of starts pays that silence's wait once, and a start soon after none. Any answer forgets it at once.
 */
export const SILENT_PEER_MS = 30_000

/** The reason code of a start held by a peer that answered and refused the launch lease. */
export const FLEET_BUSY = "fleet-busy" as const

export { AGREEMENT_UNAVAILABLE, FLEET_UNAVAILABLE }

/** What a refusing peer's hold reason starts with; each refusing peer and its reason follow. */
export const AGREEMENT_HELD = "launch agreement held: "

/** What a skipped silent peer's note starts with, shared by the launch answer, the log, and `pool_available`. */
export const AGREEMENT_SKIPPED = "launch agreement skipped "

/**
 * Whether a provider's starts go through the pool's fleet launch agreement (`reserveLaunch` lease round):
 * every provider not gated by its own start gate (`!provider.admission.gated`) gets the launch agreement
 * unconditionally by being a `Provider`. A gated provider (`admission.gated: true`) decides starts through its own
 * `PoolProvider.gate` instead of the launch lease round.
 */
export const agreesOnLaunch = (provider: Provider): boolean => !provider.admission.gated

/** One provider's primary integration and a representative model, for launch-agreement worlds and laws. */
export interface LaunchTarget {
  readonly provider: Provider
  readonly providerID: string
  readonly model: string
}

/** A representative model id declared by `provider`, or `"law-model"` when it declares none. */
export const sampleModelOf = (provider: Provider): string =>
  Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(provider.models), (models) => Arr.head(Object.keys(models.prices))),
    () => "law-model",
  )

/** Every provider in `providers` whose starts go through the pool's launch agreement, as its primary integration and a model. */
export const launchTargetsOf = (providers: ReadonlyArray<Provider>): ReadonlyArray<LaunchTarget> =>
  providers.flatMap((provider) =>
    Option.toArray(Option.map(Option.liftPredicate(provider, agreesOnLaunch), (paced) => ({
      provider: paced,
      providerID: paced.integrations[0],
      model: sampleModelOf(paced),
    }))),
  )

/** Why an answering peer's reply cannot be used for launch agreement. */
export const UnusableCause = Schema.Literals(["legacy", "skewed", "incompatible"])
export type UnusableCause = typeof UnusableCause.Type

/**
 * How one peer stands for a launch:
 * - `Agrees`: answered and agrees (protocol `LAUNCH_PROTOCOL`, clock within `PEER_SKEW_MS`, granted the lease).
 * - `Refuses`: answered and refused the lease (`fleet-busy`).
 * - `Unusable`: answered, so not silent, but cannot be used — legacy, clock-skewed, or incompatible (`fleet-unavailable`).
 * - `Silent`: gave no answer (ssh cannot connect, no server listens, or no answer in time) — passed after one wait,
 *   remembered for `SILENT_PEER_MS`, and named as skipped.
 */
export const PeerStanding = Schema.TaggedUnion({
  Agrees: {},
  Refuses: { reason: Schema.String },
  Unusable: { cause: UnusableCause, why: Schema.String },
  Silent: { why: Schema.String },
})
export type PeerStanding = typeof PeerStanding.Type

/** One skipped silent peer, named by host and why it gave no answer. */
export const SkippedPeer = Schema.Struct({ peer: Schema.String, why: Schema.String })
export type SkippedPeer = typeof SkippedPeer.Type

/**
 * What the peers' standings do to a start:
 * - `Proceed`: runs on the answering peers and this host's own reservation, naming each skipped silent peer.
 * - `Held`: holds with `fleet-busy` (a refusing peer) or `fleet-unavailable` (an unusable peer).
 * A silent peer never holds a start; an answering peer that refuses or cannot be used always does.
 */
export const LaunchAgreement = Schema.TaggedUnion({
  Proceed: { skipped: Schema.Array(SkippedPeer) },
  Held: { reasonCode: Schema.Literals([FLEET_BUSY, FLEET_UNAVAILABLE]), reason: Schema.String },
})
export type LaunchAgreement = typeof LaunchAgreement.Type

/** How a peer's received report stands for launch agreement: agrees, legacy, or clock-skewed. */
export const reportStanding = (
  report: { readonly launchProtocol?: number; readonly at: number },
  receivedAt: number,
): PeerStanding => {
  if (report.launchProtocol !== LAUNCH_PROTOCOL)
    return PeerStanding.cases.Unusable.make({ cause: "legacy", why: "has not installed negotiated launch admission" })
  if (Math.abs(report.at - receivedAt) > PEER_SKEW_MS)
    return PeerStanding.cases.Unusable.make({ cause: "skewed", why: "clock is outside the launch agreement's tolerance" })
  return PeerStanding.cases.Agrees.make({})
}

/** How an unreachable peer stands: `answered: true` is incompatible (holds); absent is silent (passes). */
export const unreachableStanding = (error: { readonly message: string; readonly answered?: true }): PeerStanding =>
  Match.value(error.answered === true).pipe(
    Match.when(true, () => PeerStanding.cases.Unusable.make({ cause: "incompatible", why: error.message })),
    Match.orElse(() => PeerStanding.cases.Silent.make({ why: error.message })),
  )

/** How skipped silent peers are named in the admitted launch answer, the log, and `pool_available`. */
export const skippedPeersText = (skipped: ReadonlyArray<SkippedPeer>): Option.Option<string> =>
  Option.map(
    Option.liftPredicate(skipped, Arr.isReadonlyArrayNonEmpty),
    (some) => `${AGREEMENT_SKIPPED}${some.map(({ peer, why }) => `${peer}: ${why}`).join("; ")}`,
  )

/**
 * The launch-agreement rule over the peers' standings:
 * 1. Any peer that answered and refused holds (`fleet-busy`).
 * 2. Any peer that answered with an unusable reply (legacy, clock-skewed, incompatible) holds (`fleet-unavailable`).
 * 3. Otherwise the start proceeds, naming every silent peer as skipped.
 */
export const agreeOn = (
  peers: ReadonlyArray<{ readonly peer: string; readonly standing: PeerStanding }>,
): LaunchAgreement => {
  const refused = peers.flatMap(({ peer, standing }) =>
    PeerStanding.match(standing, {
      Agrees: () => [],
      Refuses: ({ reason }) => [`${peer}: ${reason}`],
      Unusable: () => [],
      Silent: () => [],
    }),
  )
  if (Arr.isReadonlyArrayNonEmpty(refused))
    return LaunchAgreement.cases.Held.make({ reasonCode: FLEET_BUSY, reason: `${AGREEMENT_HELD}${refused.join("; ")}` })
  const unusable = peers.flatMap(({ peer, standing }) =>
    PeerStanding.match(standing, {
      Agrees: () => [],
      Refuses: () => [],
      Unusable: ({ why }) => [Option.match(Option.liftPredicate(why, (text) => text.length > 0), { onNone: () => peer, onSome: (text) => `${peer}: ${text}` })],
      Silent: () => [],
    }),
  )
  if (Arr.isReadonlyArrayNonEmpty(unusable))
    return LaunchAgreement.cases.Held.make({ reasonCode: FLEET_UNAVAILABLE, reason: `${AGREEMENT_UNAVAILABLE}${unusable.join("; ")}` })
  const skipped = peers.flatMap(({ peer, standing }) =>
    PeerStanding.match(standing, {
      Agrees: () => [],
      Refuses: () => [],
      Unusable: () => [],
      Silent: ({ why }) => [{ peer, why }],
    }),
  )
  return LaunchAgreement.cases.Proceed.make({ skipped })
}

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

// ── The tokens of a request, as the pool keeps them ──

/**
 * The tokens of one request the pool saw: kept in the SpendStore under its
 * `id` (the stored message's), so the same request recorded twice, by two
 * hosts or by a backfill after the live tally, is one.
 */
export const Spend = Schema.Struct({
  id: Schema.NonEmptyString,
  provider: ProviderId,
  account: AccountId,
  /** The model's family, as `familyOf` names it. */
  family: Schema.NonEmptyString,
  /** When the request ended (epoch ms). */
  at: Schema.Finite,
  tokens: Tokens,
})
export type Spend = typeof Spend.Type

/** The token kinds a provider's usage reports: all four unless its data names fewer. */
export const kindsOf = (provider: Provider): ReadonlyArray<TokenKind> =>
  Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(provider.models), (models) => Option.fromUndefinedOr(models.kinds)), () => TOKEN_KINDS)

/** A request's tokens as the provider reports them: a kind it does not report is 0, whatever was counted. The live tally and a backfill both keep these, so no row tells which made it. */
export const reported = (provider: Provider, tokens: Tokens): Tokens => {
  const seen = (kind: TokenKind) => Option.getOrElse(Option.liftPredicate(tokens[kind], () => kindsOf(provider).includes(kind)), () => 0)
  return { input: seen("input"), cacheWrite: seen("cacheWrite"), cacheRead: seen("cacheRead"), output: seen("output") }
}

/** A model's weight in its family (`Models.weights`): its own id's, else the longest id it extends with `-`; else 1. */
export const weightOf = (provider: Provider, model: string): number => {
  const id = modelId(model).toLowerCase()
  const weights = Object.entries(Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(provider.models), (models) => Option.fromUndefinedOr(models.weights)), () => ({})))
  const found = weights.filter(([key]) => id === key || id.startsWith(`${key}-`))
  return Option.getOrElse(Option.map(Arr.head(Arr.sort(found, Order.mapInput(Order.Number, ([key]: readonly [string, number]) => -key.length))), ([, weight]) => weight), () => 1)
}

/** A request's tokens as the pool counts them: as the provider reports them (`reported`), each in its family's units (`weightOf`). */
export const counted = (provider: Provider, model: string, tokens: Tokens): Tokens => {
  const kept = reported(provider, tokens)
  const weight = weightOf(provider, model)
  return { input: kept.input * weight, cacheWrite: kept.cacheWrite * weight, cacheRead: kept.cacheRead * weight, output: kept.output * weight }
}

// ── The sign-in mark ──

/**
 * What one read of a login's usage says of its sign-in: a reading the provider
 * refused for a sign-in; no reading because the login is signed out; a reading
 * that says neither; no reading for another reason.
 */
export type Said = "signin" | "signed-out" | "ordinary" | "unreadable"

/** A login's sign-in mark: whether it needs a sign-in, and when that was last said (a time that only grows). */
export interface SignInMark {
  readonly needed: boolean
  readonly at: number
}

/** A login nothing was said of yet. */
export const UNMARKED: SignInMark = { needed: false, at: Number.NEGATIVE_INFINITY }

/**
 * The one rule of the mark, for the pool and for every Layer that keeps one.
 * Said at `at`: a sign-in refusal or a signed-out login marks; an ordinary
 * reading clears; a reading that could not be read for another reason changes
 * nothing; and whatever was read BEFORE the mark was last said changes nothing
 * (what a client still holds from before a sign-out is not news of it).
 * A mark it leaves as it was is the same object.
 */
export const signInStep = (mark: SignInMark, said: Said, at: number): SignInMark =>
  Option.match(Option.liftPredicate(said, (each) => each !== "unreadable" && at >= mark.at), {
    onNone: () => mark,
    onSome: (each) => ({ needed: each !== "ordinary", at }),
  })

/** What a reading says of the sign-in, by the kind of its refusal, if it has one. */
export const saidOf = (refusal: Option.Option<(typeof RefusalKind)["Type"]>): Said =>
  Option.match(Option.filter(refusal, (kind) => kind === "signin"), { onNone: () => "ordinary", onSome: () => "signin" })

/** What a usage that could not be read says of it, by its cause. */
export const saidOfUnread = (cause: (typeof UnreadCause)["Type"]): Said =>
  Option.match(Option.liftPredicate(cause, (each) => each === "signed-out"), { onNone: () => "unreadable", onSome: () => "signed-out" })
