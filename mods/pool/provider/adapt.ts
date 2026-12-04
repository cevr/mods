// The seam between today's readings and the provider domain: a QuotaReading
// (what a provider's reader, an auth plugin's quota RPC and the pool's ledger
// hold) as a Usage and back, and a PoolProvider over a pool the host already
// runs (its Logins and its Quota, keyed by the integration). Nothing here names
// a provider: each provider's folder gives its data and its limit reader.
import { Clock, Effect, Layer, Match, Option, Result, Stream } from "effect"
import { PoolId } from "../account-pool.ts"
import type { AbsentWindow, QuotaReading, QuotaRefusal, QuotaWindow } from "../quota.ts"
import { Logins, Quota } from "../service.ts"
import {
  absences,
  type Account,
  AccountId,
  AccountsUnavailable,
  ADMITTED,
  type Answer,
  type Limit,
  NO_RESETS,
  type Provider,
  spent,
  type Usage,
  UsageUnread,
  type Window,
  WindowKey,
  windowKey,
  windowOfKey,
} from "./domain.ts"
import { PoolProvider } from "./service.ts"

/** A reading's fields a Usage has no place for: none, so a reading converts to a Usage and back with nothing lost. */
export const OUTSIDE_USAGE = [] as const

/** A reading's window as a usage window: none for a window whose name is no key a span has. */
export const windowOf = (window: QuotaWindow): Option.Option<Window> =>
  Option.map(windowOfKey(window.name), (found) => ({
    span: found.span,
    ...Option.match(found.model, { onNone: () => ({}), onSome: (model) => ({ model }) }),
    used: window.utilization,
    ...Option.match(Option.fromUndefinedOr(window.resetAt), { onNone: () => ({}), onSome: (resetsAt) => ({ resetsAt }) }),
    ...Option.match(Option.fromUndefinedOr(window.ofWeekly), { onNone: () => ({}), onSome: (ofWeekly) => ({ ofWeekly }) }),
    ...Option.match(Option.fromUndefinedOr(window.weeklyUsed), { onNone: () => ({}), onSome: (weeklyUsed) => ({ weeklyUsed }) }),
    ...Option.match(Option.fromUndefinedOr(window.at), { onNone: () => ({}), onSome: (at) => ({ at }) }),
  }))

/** A usage window as a reading's window, under its key. */
export const quotaWindowOf = (window: Window): QuotaWindow => ({
  name: windowKey(window),
  utilization: window.used,
  ...Option.match(Option.fromUndefinedOr(window.resetsAt), { onNone: () => ({}), onSome: (resetAt) => ({ resetAt }) }),
  ...Option.match(Option.fromUndefinedOr(window.ofWeekly), { onNone: () => ({}), onSome: (ofWeekly) => ({ ofWeekly }) }),
  ...Option.match(Option.fromUndefinedOr(window.weeklyUsed), { onNone: () => ({}), onSome: (weeklyUsed) => ({ weeklyUsed }) }),
  ...Option.match(Option.fromUndefinedOr(window.at), { onNone: () => ({}), onSome: (at) => ({ at }) }),
})

const keyOfName = (name: string): Option.Option<WindowKey> => Option.map(windowOfKey(name), () => WindowKey.make(name))

/** A reading's refusal is the whole account's limit. */
const limitOfRefusal = (refusal: QuotaRefusal): Limit => ({
  kind: refusal.kind,
  scope: "account",
  ...Option.match(Option.fromUndefinedOr(refusal.until), { onNone: () => ({}), onSome: (until) => ({ until }) }),
})

const refusalOfLimit = (limit: Limit): QuotaRefusal => ({
  kind: limit.kind,
  ...Option.match(Option.fromUndefinedOr(limit.until), { onNone: () => ({}), onSome: (until) => ({ until }) }),
})

/** A reading's absences whose name is a key, each with its own time. */
const keyedAbsences = (absent: ReadonlyArray<AbsentWindow>): ReadonlyArray<{ readonly key: WindowKey; readonly at: number }> =>
  absent.flatMap((each) => Option.toArray(Option.map(keyOfName(each.name), (key) => ({ key, at: each.at }))))

/**
 * A reading as a Usage: its status and usage evidence, every window whose name is
 * a key, the windows it says the account has none of (each not read at the
 * reading's time with its own), the fields it could not read, its refusal as the
 * account's limit, and its resets. A window or absence whose name is no key is left out.
 */
export const toUsage = (reading: QuotaReading): Usage => ({
  at: reading.at,
  ...Option.match(Option.fromUndefinedOr(reading.status), { onNone: () => ({}), onSome: (status) => ({ status }) }),
  ...Option.match(Option.fromUndefinedOr(reading.usage), { onNone: () => ({}), onSome: (evidence) => ({ evidence }) }),
  windows: reading.windows.flatMap((window) => Option.toArray(windowOf(window))),
  ...Option.match(Option.fromUndefinedOr(reading.absent), {
    onNone: () => ({}),
    onSome: (absent) => {
      const keyed = keyedAbsences(absent)
      const older = keyed.filter((each) => each.at !== reading.at)
      return {
        absent: keyed.map((each) => each.key),
        ...Option.match(Option.liftPredicate(older, (carried) => carried.length > 0), {
          onNone: () => ({}),
          onSome: (carried) => ({ absentAt: Object.fromEntries(carried.map((each) => [each.key, each.at])) }),
        }),
      }
    },
  }),
  ...Option.match(Option.fromUndefinedOr(reading.unrecognised), { onNone: () => ({}), onSome: (unrecognised) => ({ unrecognised }) }),
  ...Option.match(Option.fromUndefinedOr(reading.refusal), { onNone: () => ({}), onSome: (refusal) => ({ limit: limitOfRefusal(refusal) }) }),
  ...Option.match(Option.fromUndefinedOr(reading.resets), { onNone: () => ({}), onSome: (resets) => ({ resets }) }),
})

/** A Usage as a reading: `toUsage`'s inverse, every absence at its own time; a limit of the whole account is its refusal (a model's limit is no reading's). */
export const toReading = (usage: Usage): QuotaReading => ({
  at: usage.at,
  ...Option.match(Option.fromUndefinedOr(usage.status), { onNone: () => ({}), onSome: (status) => ({ status }) }),
  ...Option.match(Option.fromUndefinedOr(usage.evidence), { onNone: () => ({}), onSome: (evidence) => ({ usage: evidence }) }),
  ...Option.match(Option.fromUndefinedOr(usage.absent), {
    onNone: () => ({}),
    onSome: () => ({ absent: absences(usage).map(({ window, at }): AbsentWindow => ({ name: window, at })) }),
  }),
  ...Option.match(Option.fromUndefinedOr(usage.unrecognised), { onNone: () => ({}), onSome: (unrecognised) => ({ unrecognised }) }),
  windows: usage.windows.map(quotaWindowOf),
  ...Option.match(Option.filter(Option.fromUndefinedOr(usage.limit), (limit) => limit.scope === "account"), { onNone: () => ({}), onSome: (limit) => ({ refusal: refusalOfLimit(limit) }) }),
  ...Option.match(Option.fromUndefinedOr(usage.resets), { onNone: () => ({}), onSome: (resets) => ({ resets }) }),
})

/**
 * The limit a usage's spent windows are when its provider named none: until the
 * last of their resets, on the model when every spent window is one model's.
 */
export const spentLimit = (usage: Usage): Option.Option<Limit> =>
  Option.map(Option.liftPredicate(spent(usage), (all) => all.length > 0), (all) => {
    const ends = all.flatMap((window) => Option.toArray(Option.fromUndefinedOr(window.resetsAt)))
    const models = all.flatMap((window) => Option.toArray(Option.fromUndefinedOr(window.model)))
    return {
      kind: "usage-limit" as const,
      ...Option.match(Option.liftPredicate(models, (named) => named.length === all.length && new Set(named).size === 1), {
        onNone: () => ({ scope: "account" as const }),
        onSome: (named) => ({ scope: "model" as const, model: named[0] }),
      }),
      ...Option.match(Option.liftPredicate(ends, (known) => known.length > 0), { onNone: () => ({}), onSome: (known) => ({ until: Math.max(...known) }) }),
    }
  })

/** A usage with its limit: the provider's own, else its spent windows'. */
export const withLimit = (usage: Usage): Usage =>
  Option.match(Option.orElse(Option.fromUndefinedOr(usage.limit), () => spentLimit(usage)), { onNone: () => usage, onSome: (limit) => ({ ...usage, limit }) })

/** A reading's usage, as the pool reads a provider: `toUsage` with its limit. */
export const usageOf = (reading: QuotaReading): Usage => withLimit(toUsage(reading))

const accountOf = (id: string): Option.Option<AccountId> => Option.map(Option.liftPredicate(id, (text) => text !== ""), AccountId.make)

/** What a provider's folder gives a pool's Layer: its data and how it reads a limit off its answers. */
export interface PoolSide {
  readonly provider: Provider
  readonly limitOf: (answer: Answer, now: number) => Option.Option<Limit>
}

/**
 * A provider over the pool the host runs for its integration (the first of its
 * integrations unless `pool` names another): its accounts are the pool's logins,
 * its usage the pool's quota reads, its observed usages the readings the quota
 * publishes, its claims the quota's. A provider with no resets claims none, and
 * one placed by its client is never gated here.
 */
export const poolLayer = (side: PoolSide, pool: PoolId = PoolId.make(side.provider.integrations[0])) =>
  Layer.effect(
    PoolProvider,
    Effect.gen(function* () {
      const logins = yield* Logins
      const quota = yield* Quota
      const { provider } = side
      const labelled = (account: AccountId): Effect.Effect<Account> =>
        Effect.map(logins.label(pool, account), (label) => ({
          provider: provider.id,
          id: account,
          ...Option.match(Option.liftPredicate(label, (named) => named !== "" && named !== account), { onNone: () => ({}), onSome: (named) => ({ label: named }) }),
        }))
      return PoolProvider.of({
        provider,
        accounts: (force) =>
          logins.list(pool, force).pipe(
            Effect.mapError((error) => new AccountsUnavailable({ provider: provider.id, message: error.message })),
            Effect.flatMap((ids) => Effect.forEach([...new Set(ids)].flatMap((id) => Option.toArray(accountOf(id))), labelled)),
          ),
        usage: (account) =>
          Effect.gen(function* () {
            const read = yield* quota.usage(pool, account)
            const now = yield* Clock.currentTimeMillis
            return yield* Result.match(read, {
              onSuccess: (reading) => Effect.succeed(usageOf(reading)),
              onFailure: (unread) =>
                Effect.fail(
                  new UsageUnread({
                    provider: provider.id,
                    account,
                    cause: unread.cause,
                    ...Option.match(Option.fromUndefinedOr(unread.retryAfterMs), { onNone: () => ({}), onSome: (wait) => ({ retryAt: now + wait }) }),
                  }),
                ),
            })
          }),
        // Opened only when read: a provider's service touches no pool's quota until something follows it.
        observed: Stream.flatMap(Stream.suspend(() => quota.readings(pool)), (published) =>
          Stream.fromIterable(Option.toArray(Option.map(accountOf(published.credentialID), (account) => ({ account, usage: usageOf(published.reading) })))),
        ),
        limitOf: side.limitOf,
        claim: (input) =>
          Match.value(provider.resets).pipe(
            Match.when(true, () => quota.claim(pool, { credentialID: input.account, creditID: input.creditID, requestID: input.requestID })),
            Match.orElse(() => Effect.succeed(NO_RESETS)),
          ),
        gate: () => Effect.succeed(ADMITTED),
      })
    }),
  )
