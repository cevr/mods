// Claude as a pool provider: one Layer answering for its accounts, windows,
// limits, resets and outside stores over the pool the host runs for its
// integration (its logins and the auth plugin's quota RPC). The Layer keeps
// the sign-in mark itself, from the usages it reads; `limit.ts` is the one
// reader of a Claude limit.
import { Effect, Layer, Option, Stream } from "effect"
import { PoolId } from "../account-pool.ts"
import { poolLayer } from "../provider/adapt.ts"
import { type Account, type AccountId, AccountsUnavailable, ADMITTED, type Usage } from "../provider/domain.ts"
import { PoolProvider } from "../provider/service.ts"
import { Logins, Quota } from "../service.ts"
import { PROVIDER as provider } from "./data.ts"
import { limitOf } from "./limit.ts"

export { provider }
export { limitOf } from "./limit.ts"

/** The provider over the pool of `pool`: what it reads, and the sign-in marks its usages say, each until a usage says otherwise. */
const over = (under: PoolProvider["Service"], logins: Logins["Service"], pool: PoolId): PoolProvider["Service"] => {
  /** The accounts a usage (asked or observed) said must sign in, until one says otherwise. */
  const marked = new Map<AccountId, true>()
  const note = (account: AccountId, needed: boolean): void => {
    if (needed) marked.set(account, true)
    else marked.delete(account)
  }
  /** What a usage says of its account's sign-in: its limit refuses the login. */
  const says = (usage: Usage): boolean => Option.exists(Option.fromUndefinedOr(usage.limit), (limit) => limit.kind === "signin")
  const listed = (accounts: ReadonlyArray<Account>): ReadonlyArray<Account> =>
    accounts.map((account) =>
      Option.match(Option.fromUndefinedOr(marked.get(account.id)), { onNone: () => account, onSome: () => ({ ...account, signIn: true as const }) }),
    )
  return PoolProvider.of({
    provider,
    accounts: (force) => Effect.map(under.accounts(force), listed),
    usage: (account) =>
      under.usage(account).pipe(
        Effect.tap((usage) => Effect.sync(() => note(account, says(usage)))),
        Effect.tapError((unread) =>
          Effect.sync(() => {
            if (unread.cause === "signed-out") note(account, true)
          }),
        ),
      ),
    observed: under.observed.pipe(Stream.tap((seen) => Effect.sync(() => note(seen.account, says(seen.usage))))),
    limitOf,
    claim: under.claim,
    gate: () => Effect.succeed(ADMITTED),
    stores: {
      sources: Effect.suspend(() => Effect.mapError(logins.sources(pool), (unavailable) => new AccountsUnavailable({ provider: provider.id, message: unavailable.message }))),
      refreshes: Effect.suspend(() => logins.refreshes(pool)),
    },
  })
}

/** The provider over `pool`: the pool's own accounts and readings, and its logins' outside stores. */
const layerOver = (pool: PoolId): Layer.Layer<PoolProvider, never, Logins | Quota> =>
  Layer.provide(
    Layer.effect(
      PoolProvider,
      Effect.gen(function* () {
        const under = yield* PoolProvider
        const logins = yield* Logins
        return over(under, logins, pool)
      }),
    ),
    poolLayer({ provider, limitOf }, pool),
  )

/** Its Layer over the pool of the first integration it answers. */
export const layer = layerOver(PoolId.make(provider.integrations[0]))
export const layerOf = layerOver
