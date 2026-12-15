// Worth over the two stores: the kept usage and the kept tokens in, worth.ts's
// pure answers out. The same Layer serves every provider and every store; it
// reads the providers' data only (the catalog's list). What it reads and
// learns of a provider it keeps for as long as neither store's revision of that
// provider moves: a call over unchanged stores reads no record and fits
// nothing, and a write is seen at the next call. One computation runs for a
// revision at a time; a caller that comes while it runs waits for it. Learning
// lets other work run between two fits, so a long one never holds the host.
import { Array as Arr, Deferred, Effect, Exit, Layer, Match, Option, type Scope, Semaphore } from "effect"
import { type AccountId, countedBy, type Provider, type ProviderId, type UsageKey, USAGE_RETAIN_MS, type UsageRecord, type WindowKey, UNSTATED, windowOfKey } from "./domain.ts"
import { SpendStore, UsageStore, UsageStoreUnavailable, Worth } from "./service.ts"
import { type Blind, type FitProbe, intervalsOf, type Learned, learning, NO_PROBE, priorOf, ratesOf, type Spend, type Step, standing, startOf, type Trimming, widthOf } from "./worth.ts"

const NOTHING: Learned = { rates: [], unseen: [] }

/** What was computed for one slot (a provider's spends, an account's latest readings, a window's rates) at one key (the stores' revisions it was read at). */
interface Held<A> {
  readonly key: string
  readonly answer: Deferred.Deferred<A, UsageStoreUnavailable>
}

/**
 * Each slot's last computation, kept while its key holds: a caller with the
 * same key takes its answer, or waits for it while it runs; another key starts
 * a new one in its place. The computation runs in the Layer's scope, so a
 * caller that is interrupted leaves it to the others; one that fails is not
 * kept.
 */
const sharedIn = (scope: Scope.Scope) => <A>() => {
  const held = new Map<string, Held<A>>()
  return (slot: string, key: string, compute: Effect.Effect<A, UsageStoreUnavailable>): Effect.Effect<A, UsageStoreUnavailable> =>
    Effect.suspend(() =>
      Option.match(Option.filter(Option.fromUndefinedOr(held.get(slot)), (each) => each.key === key), {
        onSome: (each) => Deferred.await(each.answer),
        onNone: () => {
          const answer = Deferred.makeUnsafe<A, UsageStoreUnavailable>()
          held.set(slot, { key, answer })
          const forget = (exit: Exit.Exit<A, UsageStoreUnavailable>) =>
            Effect.sync(() => Option.match(Option.liftPredicate(exit, Exit.isFailure), { onNone: () => {}, onSome: () => void Option.map(Option.filter(Option.fromUndefinedOr(held.get(slot)), (each) => each.answer === answer), () => held.delete(slot)) }))
          return Effect.andThen(Effect.forkIn(Effect.onExit(compute, (exit) => Effect.andThen(forget(exit), Deferred.done(answer, exit))), scope), Deferred.await(answer))
        },
      }),
    )
}

/** Fit by fit, letting other work run before each: `learning`'s steps, to the rates they learn. */
const stepping = (step: (state: Trimming) => Step, state: Trimming): Effect.Effect<Learned> =>
  Effect.flatMap(Effect.yieldNow, () => Match.valueTags(step(state), { Learned: ({ learned }) => Effect.succeed(learned), Again: ({ trimming }) => stepping(step, trimming) }))

/**
 * `blind` gives the spans in which another host sent on a provider's accounts
 * without telling its tokens by kind (from the sums its report carries when
 * the spends are not in it); none on a host that hears no such peer. `probe`
 * counts the fits, for the laws.
 */
export const layer = (providers: ReadonlyArray<Provider>, blind: (provider: ProviderId) => Effect.Effect<ReadonlyArray<Blind>> = () => Effect.succeed([]), probe: FitProbe = NO_PROBE) =>
  Layer.effect(
    Worth,
    Effect.gen(function* () {
      const usage = yield* UsageStore
      const kept = yield* SpendStore
      const shared = sharedIn(yield* Effect.scope)
      const spendsHeld = shared<ReadonlyArray<Spend>>()
      const latestHeld = shared<ReadonlyArray<UsageRecord>>()
      const learnedHeld = shared<Learned>()
      // One window learns at a time: a fiber's yield lets the host run before its next fit, not another window's fit in the same turn.
      const learner = yield* Semaphore.make(1)
      const dataOf = (id: ProviderId) => Arr.findFirst(providers, (provider) => provider.id === id)
      /** Both stores' revisions of a provider: the key everything read or learned of it is kept under. */
      const revisionOf = (provider: ProviderId) => Effect.map(Effect.all([kept.revision(provider), usage.revision(provider)]), ([spent, used]) => `${spent}\u0000${used}`)
      /** Every kept spend of a provider, oldest first, read once a revision. */
      const spendsOf = (provider: ProviderId, revision: string) => spendsHeld(provider, revision, kept.since(provider, 0))
      /** An account's newest record of each window, read once a revision. */
      const latestOf = (provider: ProviderId, account: AccountId, revision: string) => latestHeld(`${provider}\u0000${account}`, revision, usage.latest(provider, account))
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
            (account) =>
              Effect.flatMap(usage.history({ provider, account, window }, since), (readings) =>
                Effect.andThen(Effect.yieldNow, Effect.sync(() => intervalsOf(readings, Option.getOrElse(Option.fromUndefinedOr(byAccount[account]), () => [])))),
              ),
            { concurrency: 8 },
          )
          const { start, step } = learning(rows.flat(), (family) => priorOf(providers, family), blindSpans, probe)
          return yield* stepping(step, start)
        })
      /** A window's rates at a revision and the blind spans now: learned once for them. */
      const learnedAt = (provider: ProviderId, window: WindowKey, revision: string, blindSpans: ReadonlyArray<Blind>) =>
        learnedHeld(`${provider}\u0000${window}`, `${revision}\u0000${blindSpans.map((span) => `${span.account} ${span.from} ${span.to}`).join(",")}`, Effect.flatMap(spendsOf(provider, revision), (allSpends) => Semaphore.withPermit(learner, learnedFrom(provider, window, allSpends, blindSpans))))
      const learned = (provider: ProviderId, window: WindowKey) =>
        Effect.gen(function* () {
          const revision = yield* revisionOf(provider)
          return yield* learnedAt(provider, window, revision, yield* blind(provider))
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
          const revision = yield* revisionOf(key.provider)
          const metered = Option.exists(dataOf(key.provider), (provider) => provider.windows.some((window) => window === key.window))
          const rows = yield* Option.match(Option.liftPredicate(key, () => metered), { onNone: () => Effect.succeed(NOTHING), onSome: (asked) => Effect.flatMap(blind(asked.provider), (spans) => learnedAt(asked.provider, asked.window, revision, spans)) })
          const recent = (yield* spendsOf(key.provider, revision)).filter((spend) => spend.at >= now - USAGE_RETAIN_MS)
          const spends = counted(key.provider, key.window, recent).filter((spend) => spend.account === key.account)
          const last = Arr.findFirst(yield* latestOf(key.provider, key.account, revision), (record) => record.window === key.window)
          return standingFor(key.provider, key.window, metered, rows, spends, last, now, also)
        })
      const standings = (provider: ProviderId, accounts: ReadonlyArray<AccountId>, windows: ReadonlyArray<WindowKey>, now: number) =>
        Effect.gen(function* () {
          if (accounts.length === 0 || windows.length === 0) return {}
          const distinctAccounts = Arr.dedupe(accounts)
          const distinctWindows = Arr.dedupe(windows)
          const info = dataOf(provider)
          const isMetered = (window: WindowKey) => Option.exists(info, (each) => each.windows.some((known) => known === window))
          const revision = yield* revisionOf(provider)
          const [allSpends, blindSpans, latestEntries] = yield* Effect.all([
            spendsOf(provider, revision),
            blind(provider),
            Effect.forEach(distinctAccounts, (account) => Effect.map(latestOf(provider, account, revision), (records) => [account, records] as const), { concurrency: 8 }),
          ])
          const recentSpends = allSpends.filter((spend) => spend.at >= now - USAGE_RETAIN_MS)
          const latestByAccount = new Map(latestEntries)
          const learnedByWindow = new Map(
            yield* Effect.forEach(
              distinctWindows,
              (window) =>
                Option.match(Option.liftPredicate(window, isMetered), {
                  onNone: () => Effect.succeed([window, NOTHING] as const),
                  onSome: (meteredWindow) => Effect.map(learnedAt(provider, meteredWindow, revision, blindSpans), (rows) => [window, rows] as const),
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
