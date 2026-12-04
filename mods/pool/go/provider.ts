// OpenCode Go as a pool provider: its data and its limit reader, over the pool
// the host paces for its integration (its API keys, and the key's three meters
// served as a quota RPC, go/usage.ts). It gives no resets, and its own client
// places its requests. The Layer keeps the sign-in mark itself, from the usages
// it reads (service.ts `PoolProvider.accounts`); the pool marks nothing.
import { Effect, Layer, Option, Ref, Stream } from "effect"
import { retryAfterMs } from "../quota.ts"
import { poolLayer } from "../provider/adapt.ts"
import { type AccountId, type Answer, type Limit, type Usage } from "../provider/domain.ts"
import { PoolProvider } from "../provider/service.ts"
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

/** Whether a usage of an account says its login must be renewed. */
const needsSignIn = (usage: Usage): boolean => Option.exists(Option.fromUndefinedOr(usage.limit), (limit) => limit.kind === "signin")

/**
 * A provider whose Layer keeps the sign-in mark itself: an account whose usage,
 * asked or observed, says its login must be renewed is listed with `signIn`
 * from then on, until a usage of it says otherwise. Nothing else of the inner
 * Layer changes.
 */
const marking = <E, R>(inner: Layer.Layer<PoolProvider, E, R>): Layer.Layer<PoolProvider, E, R> =>
  Layer.effect(
    PoolProvider,
    Effect.gen(function* () {
      const provider = yield* PoolProvider
      const marked = yield* Ref.make(new Set<AccountId>())
      const note = (account: AccountId, needs: boolean) =>
        Ref.update(marked, (held) => {
          const next = new Set(held)
          if (needs) next.add(account)
          else next.delete(account)
          return next
        })
      return PoolProvider.of({
        ...provider,
        accounts: (force) =>
          Effect.flatMap(Ref.get(marked), (held) =>
            Effect.map(provider.accounts(force), (all) =>
              all.map((account) =>
                Option.match(Option.liftPredicate(account, (each) => held.has(each.id)), {
                  onNone: () => account,
                  onSome: (needing): typeof account => ({ ...needing, signIn: true }),
                }),
              ),
            ),
          ),
        usage: (account) =>
          provider.usage(account).pipe(
            Effect.tap((usage) => note(account, needsSignIn(usage))),
            Effect.tapError((unread) =>
              Option.match(Option.liftPredicate(unread.cause, (cause) => cause === "signed-out"), { onNone: () => Effect.void, onSome: () => note(account, true) }),
            ),
          ),
        observed: Stream.tap(provider.observed, (seen) => note(seen.account, needsSignIn(seen.usage))),
      })
    }),
  ).pipe(Layer.provide(inner))

/** The provider over the pool of its integration, the sign-in mark kept in its Layer. */
export const layer = marking(poolLayer({ provider, limitOf }))
export const layerOf = (pool: Parameters<typeof poolLayer>[1]) => marking(poolLayer({ provider, limitOf }, pool))
