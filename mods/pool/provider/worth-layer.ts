// Worth over the two stores: the kept usage and the kept tokens in, worth.ts's
// pure answers out. The same Layer serves every provider and every store; it
// reads the providers' data only (the catalog's list) and keeps nothing.
import { Array as Arr, Effect, Layer, Option } from "effect"
import { type AccountId, countedBy, type Provider, type ProviderId, type UsageKey, USAGE_RETAIN_MS, type UsageRecord, type WindowKey, UNSTATED, windowOfKey } from "./domain.ts"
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
      const learnedFrom = (provider: ProviderId, window: WindowKey, allSpends: ReadonlyArray<Spend>, blindSpans: ReadonlyArray<Blind>) =>
        Effect.gen(function* () {
          const spends = counted(provider, window, allSpends)
          const byAccount = Arr.groupBy(spends, (spend) => spend.account)
          const accounts = Arr.dedupe(spends.map((spend) => spend.account))
          const since = newest(spends, []) - USAGE_RETAIN_MS
          const rows = yield* Effect.forEach(
            accounts,
            (account) => Effect.map(usage.history({ provider, account, window }, since), (readings) => intervalsOf(readings, Option.getOrElse(Option.fromUndefinedOr(byAccount[account]), () => []))),
            { concurrency: 8 },
          )
          return learn(rows.flat(), (family) => priorOf(providers, family), blindSpans)
        })
      const learned = (provider: ProviderId, window: WindowKey) =>
        Effect.gen(function* () {
          const allSpends = yield* kept.since(provider, 0)
          const blindSpans = yield* blind(provider)
          return yield* learnedFrom(provider, window, allSpends, blindSpans)
        })
      const standingFor = (
        provider: ProviderId,
        window: WindowKey,
        metered: boolean,
        rows: Learned,
        spends: ReadonlyArray<Spend>,
        last: Option.Option<UsageRecord>,
        now: number,
        also: ReadonlyArray<string>,
      ) => {
        const rates = Option.match(dataOf(provider), { onNone: () => rows.rates, onSome: (info) => ratesOf(providers, info, window, rows, [...spends.map((spend) => spend.family), ...also]) })
        return { rates, standing: standing({ span: Option.getOrElse(Option.map(windowOfKey(window), (each) => each.span), () => UNSTATED), metered, last, spends, rates, now }) }
      }
      /** Where the account's window stands, and the rates it stands by with those of the families in `also`. */
      const stands = (key: UsageKey, now: number, also: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const metered = Option.exists(dataOf(key.provider), (provider) => provider.windows.some((window) => window === key.window))
          const rows = yield* Option.match(Option.liftPredicate(key, () => metered), { onNone: () => Effect.succeed(NOTHING), onSome: (asked) => learned(asked.provider, asked.window) })
          const spends = counted(key.provider, key.window, yield* kept.since(key.provider, now - USAGE_RETAIN_MS)).filter((spend) => spend.account === key.account)
          const last = Arr.findFirst(yield* usage.latest(key.provider, key.account), (record) => record.window === key.window)
          return standingFor(key.provider, key.window, metered, rows, spends, last, now, also)
        })
      const standings = (provider: ProviderId, accounts: ReadonlyArray<AccountId>, windows: ReadonlyArray<WindowKey>, now: number) =>
        Effect.gen(function* () {
          if (accounts.length === 0 || windows.length === 0) return {}
          const distinctAccounts = Arr.dedupe(accounts)
          const distinctWindows = Arr.dedupe(windows)
          const info = dataOf(provider)
          const isMetered = (window: WindowKey) => Option.exists(info, (each) => each.windows.some((known) => known === window))
          const [allSpends, blindSpans, latestEntries] = yield* Effect.all([
            kept.since(provider, 0),
            blind(provider),
            Effect.forEach(distinctAccounts, (account) => Effect.map(usage.latest(provider, account), (records) => [account, records] as const), { concurrency: 8 }),
          ])
          const recentSpends = allSpends.filter((spend) => spend.at >= now - USAGE_RETAIN_MS)
          const latestByAccount = new Map(latestEntries)
          const learnedByWindow = new Map(
            yield* Effect.forEach(
              distinctWindows,
              (window) =>
                Option.match(Option.liftPredicate(window, isMetered), {
                  onNone: () => Effect.succeed([window, NOTHING] as const),
                  onSome: (meteredWindow) => Effect.map(learnedFrom(provider, meteredWindow, allSpends, blindSpans), (rows) => [window, rows] as const),
                }),
              { concurrency: 8 },
            ),
          )
          const spendsByWindow = new Map(distinctWindows.map((window) => [window, Arr.groupBy(counted(provider, window, recentSpends), (spend) => spend.account)] as const))
          return Object.fromEntries(
            distinctAccounts.map((account) => {
              const latest = Option.getOrElse(Option.fromUndefinedOr(latestByAccount.get(account)), () => [])
              return [
                account,
                windows.map((window) => {
                  const rows = Option.getOrElse(Option.fromUndefinedOr(learnedByWindow.get(window)), () => NOTHING)
                  const byAccount = spendsByWindow.get(window)
                  const accountSpends = Option.getOrElse(Option.fromUndefinedOr(byAccount?.[account]), () => [])
                  const last = Arr.findFirst(latest, (record) => record.window === window)
                  return { window, standing: standingFor(provider, window, isMetered(window), rows, accountSpends, last, now, []).standing }
                }),
              ] as const
            }),
          )
        })
      return Worth.of({
        learned,
        standing: (key, now) => Effect.map(stands(key, now, []), (found) => found.standing),
        standings,
        width: (key, now, line, start) => Effect.map(stands(key, now, Object.keys(start)), (found) => widthOf(found.standing, line, startOf(found.rates, start), dataOf(key.provider))),
      })
    }),
  )
