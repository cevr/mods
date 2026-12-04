// ChatGPT (Codex) as a pool provider: its data and its limit reader, over the
// pool the host paces for its integration (its logins, and the account's usage
// meter served as a quota RPC, chatgpt/usage.ts). Reset credits are the
// meter's (`usage.ts` reads them with a usage, claims them under the pool's
// request id); the Layer keeps its sign-in mark via `provider/sign-in.ts`.
import { Effect, Layer, Option } from "effect"
import { retryAfterMs } from "../quota.ts"
import { AccountId, type Answer, type Limit } from "../provider/domain.ts"
import { poolLayer } from "../provider/adapt.ts"
import { PoolProvider } from "../provider/service.ts"
import { marking } from "../provider/sign-in.ts"
import type { StoredMessage } from "../provider/worth.ts"
import { PROVIDER as provider } from "./data.ts"
import { fromHeaders } from "./usage.ts"

export { provider }

/**
 * What a ChatGPT answer says of a limit: a 401 is the login's sign-in; a 429 is
 * the account's usage limit when its `x-codex-*` headers read it reached (until
 * the reset they name, else its `retry-after`), else a rate limit for its
 * `retry-after`.
 */
export const limitOf = (answer: Answer, now: number): Option.Option<Limit> => {
  if (answer._tag !== "Http") return Option.none()
  if (answer.status === 401) return Option.some({ kind: "unauthorized", scope: "account" })
  if (answer.status !== 429) return Option.none()
  const refusal = Option.flatMap(
    Option.fromUndefinedOr(fromHeaders((name) => Option.getOrNull(answer.header(name)), now)),
    (reading) => Option.fromUndefinedOr(reading.refusal),
  )
  const wait = Option.map(retryAfterMs(answer.header("retry-after"), now), (ms) => now + ms)
  const until = Option.orElse(Option.flatMap(refusal, (found) => Option.fromUndefinedOr(found.until)), () => wait)
  return Option.some({
    kind: Option.match(refusal, { onNone: () => "rate-limit" as const, onSome: () => "usage-limit" as const }),
    scope: "account",
    ...Option.match(until, { onNone: () => ({}), onSome: (at) => ({ until: at }) }),
  })
}

/**
 * Which login a stored ChatGPT message went out on: the integration's active
 * login recorded on the message, else none (nobody's spend, never guessed).
 */
export const accountOf = (message: StoredMessage): Option.Option<AccountId> =>
  Option.flatMap(message.login, (login) => Option.map(Option.liftPredicate(login, (text) => text !== ""), AccountId.make))

/** `inner` with the shared sign-in mark laid outermost over its service. */
const marked = <E, R>(inner: Layer.Layer<PoolProvider, E, R>): Layer.Layer<PoolProvider, E, R> =>
  Layer.provide(Layer.effect(PoolProvider, Effect.flatMap(PoolProvider, marking)), inner)

/** `inner` with `accountOf` attached for backfill attribution. */
const withAccountOf = <E, R>(inner: Layer.Layer<PoolProvider, E, R>): Layer.Layer<PoolProvider, E, R> =>
  Layer.provide(Layer.effect(PoolProvider, Effect.map(PoolProvider, (service) => PoolProvider.of({ ...service, accountOf }))), inner)

/** The provider over the pool of its integration (`layerOf` names another pool than its own). */
export const layer = marked(withAccountOf(poolLayer({ provider, limitOf })))
export const layerOf = (pool: Parameters<typeof poolLayer>[1]) => marked(withAccountOf(poolLayer({ provider, limitOf }, pool)))
