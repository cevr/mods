// Compact pool quota rows appended to orchestrate `status` and `land` answers:
// Claude, OpenAI, and Antigravity per group (rows only, no prose). Pure.
import { Array as Arr, Match, Option, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"

const AccountRow = Schema.Struct({
  credentialID: Schema.String,
  hold: Schema.optionalKey(Schema.Struct({ kind: Schema.String, until: Schema.Number, cause: Schema.optionalKey(Schema.String), causeOnly: Schema.optionalKey(Schema.Boolean) })),
  /** The account's meter when it cannot be read, in the pool's words (OpenCode Go's). */
  meter: Schema.optionalKey(Schema.String),
  reading: Schema.optionalKey(
    Schema.Struct({
      windows: Schema.Array(
        Schema.Struct({ name: Schema.String, utilization: Schema.Number, resetAt: Schema.optionalKey(Schema.Number) }),
      ),
      absent: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
    }),
  ),
})
type AccountRow = typeof AccountRow.Type

/** A pool's routes no login on this host tracks, by provider id, each with the pool's reason. */
const UntrackedRoutes = Schema.Record(Schema.String, Schema.String)

export const PoolSnapshot = Schema.Record(Schema.String, Schema.Struct({ accounts: Schema.Array(AccountRow), untrackedRoutes: Schema.optionalKey(UntrackedRoutes) }))
export type PoolSnapshot = typeof PoolSnapshot.Type

export const AntigravitySnapshot = Schema.Struct({ lines: Schema.Array(Schema.String) })
export type AntigravitySnapshot = typeof AntigravitySnapshot.Type

export const decodePools = Schema.decodeUnknownOption(PoolSnapshot)
export const decodeAntigravity = Schema.decodeUnknownOption(AntigravitySnapshot)

const WINDOWS = ["5h", "7d"] as const
/** A window shown only when a reading has it: a month no reset moves (OpenCode Go's). */
const MONTH = "1mo"

/** A window's use, and its reset when it names one (as the Antigravity rows say it). */
const used = (window: { readonly name: string; readonly utilization: number; readonly resetAt?: number }) =>
  Option.match(Option.fromUndefinedOr(window.resetAt), {
    onNone: () => `${window.name} ${Math.round(window.utilization * 100)}%/100% used`,
    onSome: (at) => `${window.name} ${Math.round(window.utilization * 100)}%/100% used, reset ${formatNotificationTime(at)}`,
  })

const windowSummary = (account: AccountRow): string =>
  Option.match(Option.fromUndefinedOr(account.reading), {
    onNone: () => "5h unknown · 7d unknown",
    onSome: (reading) => {
      const absent = new Set(Option.getOrElse(Option.fromUndefinedOr(reading.absent), () => []).map((w) => w.name))
      return WINDOWS.map((name) =>
        Option.match(Arr.findFirst(reading.windows, (item) => item.name === name), {
          onSome: used,
          onNone: () =>
            Match.value(absent.has(name)).pipe(
              Match.when(true, () => `${name} none`),
              Match.orElse(() => `${name} unknown`),
            ),
        }),
      ).concat(Option.toArray(Option.map(Arr.findFirst(reading.windows, (item) => item.name === MONTH), used))).join(" · ")
    },
  })

const accountLines = (pools: PoolSnapshot): ReadonlyArray<string> =>
  Object.entries(pools).flatMap(([pool, entry]) =>
    entry.accounts.map((account) => {
      const state = Option.match(Option.fromUndefinedOr(account.hold), {
        onNone: () => "available",
        onSome: (hold) => {
          const shown = Option.match(Option.filter(Option.fromUndefinedOr(hold.cause), () => hold.causeOnly === true), {
            onNone: () => hold.kind,
            onSome: (cause) => cause,
          })
          return `held (${shown}) until ${formatNotificationTime(hold.until)}`
        },
      })
      const meter = Option.match(Option.fromUndefinedOr(account.meter), { onNone: () => "", onSome: (text) => ` · ${text}` })
      return `${pool} / ${account.credentialID} · ${state}${meter} · ${windowSummary(account)}`
    }),
  )

/**
 * What of a pool provider's data says how a login of it is signed in (the pool's provider/domain.ts `Provider`): its id,
 * the integrations its routes go by, and its own sign-in when it has one (the owner's `bun cmd/pool/signin.ts`, its
 * labels under `prefix:` when it names one).
 */
export interface SignInData {
  readonly id: string
  readonly integrations: ReadonlyArray<string>
  readonly signIn?: { readonly prefix?: string }
}

/** The step that signs a login of `route` in on this host: its provider's own sign-in from its data, else the host's. */
const signInStep = (route: string, providers: ReadonlyArray<SignInData>) =>
  Option.match(Option.flatMap(Arr.findFirst(providers, (provider) => provider.id === route || provider.integrations.includes(route)), (provider) => Option.fromUndefinedOr(provider.signIn)), {
    onNone: () => "opencode auth login",
    onSome: (signIn) => `bun cmd/pool/signin.ts ${Option.match(Option.fromUndefinedOr(signIn.prefix), { onNone: () => "", onSome: (prefix) => `${prefix}:` })}<label>`,
  })

/** Why a route is not tracked, in words: the pool's one reason (no login on this host), with its sign-in step, else its reason as given. */
const untrackedWhy = (route: string, reason: string, providers: ReadonlyArray<SignInData>) =>
  Match.value(reason).pipe(
    Match.when("not-tracked-no-pool-login", () => `no key or login is signed in for it on this host, so starts on it run unpaced. To track it, sign in: ${signInStep(route, providers)}`),
    Match.orElse(() => `${reason}, so starts on it run unpaced`),
  )

/** One line per provider a pool paces that no login here tracks. */
const untrackedLines = (pools: PoolSnapshot, providers: ReadonlyArray<SignInData>): ReadonlyArray<string> =>
  Object.values(pools).flatMap((entry) =>
    Object.entries(Option.getOrElse(Option.fromUndefinedOr(entry.untrackedRoutes), () => ({}))).map(([providerID, reason]) => `${providerID} · not tracked: ${untrackedWhy(providerID, reason, providers)}`))

/**
 * Pool quota rows for `orchestrate status` and `orchestrate land`:
 * Claude (`anthropic`), OpenAI (`openai`) and Antigravity per group.
 * Returns empty when neither pools nor Antigravity answered (no prose added).
 */
export const poolStatusRows = (
  pools: Option.Option<PoolSnapshot>,
  antigravity: Option.Option<AntigravitySnapshot>,
  /** The pool's providers (its catalog's `PROVIDERS`), whose data names each one's sign-in step. */
  providers: ReadonlyArray<SignInData> = [],
): ReadonlyArray<string> => {
  const accounts = Option.match(pools, { onNone: () => Arr.empty<string>(), onSome: (snap) => [...accountLines(snap), ...untrackedLines(snap, providers)] })
  const agy = Option.match(antigravity, { onNone: () => Arr.empty<string>(), onSome: (snap) => snap.lines })
  return [...accounts, ...agy]
}
