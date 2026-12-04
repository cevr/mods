// The pool's Logins (service.ts) over the providers of the host: a pool is an
// integration, its logins the accounts of the provider bound to it, in the
// provider's order, each named by its label. An integration nobody answers has
// no logins to read. A provider lists no outside stores and no refreshes of its
// own here, and a sign-in mark is the provider's own to keep: `markSignIn` asks
// nothing of it.
import { Effect, Layer, Option } from "effect"
import type { PoolId } from "../account-pool.ts"
import { Logins, LoginsUnavailable } from "../service.ts"
import type { Account } from "./domain.ts"
import { Providers } from "./service.ts"

/** `Logins` over `Providers`: each pool's logins the accounts of the provider of its integration. */
export const layer = Layer.effect(
  Logins,
  Effect.gen(function* () {
    const providers = yield* Providers
    const accounts = (pool: PoolId, force: boolean): Effect.Effect<ReadonlyArray<Account>, LoginsUnavailable> =>
      Option.match(providers.ofIntegration(pool), {
        onNone: () => Effect.fail(new LoginsUnavailable({ pool, message: "no provider answers this integration" })),
        onSome: (provider) => Effect.mapError(provider.accounts(force), (unavailable) => new LoginsUnavailable({ pool, message: unavailable.message })),
      })

    return Logins.of({
      list: (pool, force) => Effect.map(accounts(pool, force), (all) => all.map((account) => String(account.id))),
      markSignIn: () => Effect.void,
      sources: () => Effect.succeed([]),
      label: (pool, credentialID) =>
        accounts(pool, false).pipe(
          Effect.map((all) =>
            Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(all.find((account) => account.id === credentialID)), (account) => Option.fromUndefinedOr(account.label)), () => credentialID),
          ),
          Effect.orElseSucceed(() => credentialID),
        ),
      refreshes: () => Effect.succeed([]),
    })
  }),
)
