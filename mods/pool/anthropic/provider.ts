// Claude as a pool provider: one Layer answering for its accounts, windows,
// limits, resets and outside stores over the pool the host runs for its
// integration (its logins and the auth plugin's quota RPC). The Layer keeps
// the sign-in mark via `provider/sign-in.ts`, from the usages it reads;
// `limit.ts` is the one reader of a Claude limit.
import { Effect, Layer } from "effect"
import { PoolId } from "../account-pool.ts"
import { poolLayer } from "../provider/adapt.ts"
import { AccountsUnavailable } from "../provider/domain.ts"
import { PoolProvider } from "../provider/service.ts"
import { marking } from "../provider/sign-in.ts"
import { Logins, Quota } from "../service.ts"
import { PROVIDER as provider } from "./data.ts"
import { limitOf } from "./limit.ts"

export { provider }
export { limitOf } from "./limit.ts"

/** The provider over `pool`: the pool's own accounts and readings, its logins' outside stores, and the shared sign-in mark. */
const layerOver = (pool: PoolId): Layer.Layer<PoolProvider, never, Logins | Quota> =>
  Layer.provide(
    Layer.effect(
      PoolProvider,
      Effect.gen(function* () {
        const under = yield* PoolProvider
        const logins = yield* Logins
        return yield* marking({
          ...under,
          stores: {
            sources: Effect.suspend(() => Effect.mapError(logins.sources(pool), (unavailable) => new AccountsUnavailable({ provider: provider.id, message: unavailable.message }))),
            refreshes: Effect.suspend(() => logins.refreshes(pool)),
          },
        })
      }),
    ),
    poolLayer({ provider, limitOf }, pool),
  )

/** Its Layer over the pool of the first integration it answers. */
export const layer = layerOver(PoolId.make(provider.integrations[0]))
export const layerOf = layerOver
