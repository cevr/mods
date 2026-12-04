// Worth over the two stores: the kept usage and the kept tokens in, worth.ts's
// pure answers out. The same Layer serves every provider and every store; it
// reads the providers' data only (the catalog's list) and keeps nothing.
import { Array as Arr, Effect, Layer, Option } from "effect"
import { countedBy, type Provider, type ProviderId, type UsageKey, USAGE_RETAIN_MS, type UsageRecord, type WindowKey, UNSTATED, windowOfKey } from "./domain.ts"
import { SpendStore, UsageStore, Worth } from "./service.ts"
import { type Blind, intervalsOf, type Learned, learn, priorOf, ratesOf, type Spend, standing, startOf, widthOf } from "./worth.ts"

const NOTHING: Learned = { rates: [], unseen: [] }

/**
 * `blind` gives the spans in which another host sent on a provider's accounts
 * without telling its tokens by kind (from the sums its report carries when
 * the spends are not in it); none on a host that hears no such peer.
 */
export const layer = (providers: ReadonlyArray<Provider>, blind: (provider: ProviderId) => Effect.Effect<ReadonlyArray<Blind>> = () => Effect.succeed([])) =>
  Layer.effect(
    Worth,
    Effect.gen(function* () {
      const usage = yield* UsageStore
      const kept = yield* SpendStore
      const dataOf = (id: ProviderId) => Arr.findFirst(providers, (provider) => provider.id === id)
      /** The spends a provider's window counts (domain.ts `countedBy`): a window on one model or quota group counts its families' alone. */
      const counted = (provider: ProviderId, window: WindowKey, spends: ReadonlyArray<Spend>) => {
        const counts = countedBy(dataOf(provider), window)
        return spends.filter((spend) => counts(spend.family))
      }
      const newest = (spends: ReadonlyArray<Spend>, readings: ReadonlyArray<UsageRecord>) => Math.max(0, ...spends.map((spend) => spend.at), ...readings.map((reading) => reading.at))
      const learned = (provider: ProviderId, window: WindowKey) =>
        Effect.gen(function* () {
          const spends = counted(provider, window, yield* kept.since(provider, 0))
          const accounts = Arr.dedupe(spends.map((spend) => spend.account))
          const rows = yield* Effect.forEach(accounts, (account) =>
            Effect.map(usage.history({ provider, account, window }, newest(spends, []) - USAGE_RETAIN_MS), (readings) => intervalsOf(readings, spends.filter((spend) => spend.account === account))),
          )
          return learn(rows.flat(), (family) => priorOf(providers, family), yield* blind(provider))
        })
      /** Where the account's window stands, and the rates it stands by with those of the families in `also`. */
      const stands = (key: UsageKey, now: number, also: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const metered = Option.exists(dataOf(key.provider), (provider) => provider.windows.some((window) => window === key.window))
            const rows = yield* Option.match(Option.liftPredicate(key, () => metered), { onNone: () => Effect.succeed(NOTHING), onSome: (asked) => learned(asked.provider, asked.window) })
            const spends = counted(key.provider, key.window, yield* kept.since(key.provider, now - USAGE_RETAIN_MS)).filter((spend) => spend.account === key.account)
            const last = Arr.findFirst(yield* usage.latest(key.provider, key.account), (record) => record.window === key.window)
            const rates = Option.match(dataOf(key.provider), { onNone: () => rows.rates, onSome: (provider) => ratesOf(providers, provider, key.window, rows, [...spends.map((spend) => spend.family), ...also]) })
            return { rates, standing: standing({ span: Option.getOrElse(Option.map(windowOfKey(key.window), (window) => window.span), () => UNSTATED), metered, last, spends, rates, now }) }
          })
      return Worth.of({
        learned,
        standing: (key, now) => Effect.map(stands(key, now, []), (found) => found.standing),
        width: (key, now, line, start) => Effect.map(stands(key, now, Object.keys(start)), (found) => widthOf(found.standing, line, startOf(found.rates, start), dataOf(key.provider))),
      })
    }),
  )
