// Claude as a pool provider: one Layer answering for its accounts, windows,
// limits and resets over the pool the host runs for its integration (its logins
// and the auth plugin's quota RPC). The Layer keeps the sign-in mark via
// `provider/sign-in.ts`, from the usages it reads; `limit.ts` is the one
// reader of a Claude limit.
import { Effect, Layer, Option } from "effect"
import { PoolId } from "../account-pool.ts"
import { poolLayer } from "../provider/adapt.ts"
import { AccountId } from "../provider/domain.ts"
import { PoolProvider } from "../provider/service.ts"
import { marking } from "../provider/sign-in.ts"
import type { StoredMessage } from "../provider/worth.ts"
import { Logins, Quota } from "../service.ts"
import { PROVIDER as provider } from "./data.ts"
import { limitOf } from "./limit.ts"

export { provider }
export { limitOf } from "./limit.ts"

const accountOf = (message: StoredMessage): Option.Option<AccountId> =>
  Option.flatMap(message.login, (login) => Option.map(Option.liftPredicate(login, (text) => text !== ""), AccountId.make))

/** The provider over `pool`: the pool's own accounts and readings, and the shared sign-in mark. */
const layerOver = (pool: PoolId): Layer.Layer<PoolProvider, never, Logins | Quota> =>
  Layer.provide(
    Layer.effect(
      PoolProvider,
      Effect.map(Effect.flatMap(PoolProvider, marking), (under) => PoolProvider.of({ ...under, accountOf })),
    ),
    poolLayer({ provider, limitOf }, pool),
  )

/** Its Layer over the pool of the first integration it answers. */
export const layer = layerOver(PoolId.make(provider.integrations[0]))
export const layerOf = layerOver
