// OpenCode Go as a pool provider: its data and its limit reader, over the pool
// the host paces for its integration (its API keys, and the key's three meters
// served as a quota RPC, go/usage.ts). It gives no resets, and its own client
// places its requests. The Layer keeps the sign-in mark via `provider/sign-in.ts`,
// from the usages it reads (service.ts `PoolProvider.accounts`); the pool marks nothing.
import { Effect, Layer, Option, Schema } from "effect"
import { retryAfterMs } from "../quota.ts"
import { poolLayer } from "../provider/adapt.ts"
import { AccountId, type Answer, type Limit } from "../provider/domain.ts"
import { PoolProvider } from "../provider/service.ts"
import { marking } from "../provider/sign-in.ts"
import type { StoredMessage } from "../provider/worth.ts"
import { PROVIDER as provider } from "./data.ts"

export { provider }

/** What an OpenCode Go answer says of a limit: a 401 is the key's; past a meter's limit it answers 429, until its `retry-after`. */
export const limitOf = (answer: Answer, now: number): Option.Option<Limit> => {
  if (answer._tag !== "Http") return Option.none()
  if (answer.status === 401) return Option.some({ kind: "unauthorized", scope: "account" })
  if (answer.status !== 429) return Option.none()
  return Option.some({
    kind: "usage-limit",
    scope: "account",
    ...Option.match(retryAfterMs(answer.header("retry-after"), now), { onNone: () => ({}), onSome: (ms) => ({ until: now + ms }) }),
  })
}

const decodeAccountId = Schema.decodeUnknownOption(AccountId)

/** Which OpenCode Go account a stored session message went out on: none when it records none. */
export const accountOf = (message: StoredMessage): Option.Option<AccountId> =>
  Option.flatMap(message.login, decodeAccountId)

const withAccountOf = <E, R>(inner: Layer.Layer<PoolProvider, E, R>): Layer.Layer<PoolProvider, E, R> =>
  Layer.provide(Layer.effect(PoolProvider, Effect.map(PoolProvider, (service) => PoolProvider.of({ ...service, accountOf }))), inner)

/** `inner` with the shared sign-in mark laid outermost over its service. */
const marked = <E, R>(inner: Layer.Layer<PoolProvider, E, R>): Layer.Layer<PoolProvider, E, R> =>
  Layer.provide(Layer.effect(PoolProvider, Effect.flatMap(PoolProvider, marking)), inner)

/** The provider over the pool of its integration, the sign-in mark and backfill attribution kept in its Layer. */
export const layer = marked(withAccountOf(poolLayer({ provider, limitOf })))
export const layerOf = (pool: Parameters<typeof poolLayer>[1]) => marked(withAccountOf(poolLayer({ provider, limitOf }, pool)))
