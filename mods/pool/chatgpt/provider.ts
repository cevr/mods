// ChatGPT (Codex) as a pool provider: its data and its limit reader, over the
// pool the host paces for its integration (its logins, and the account's usage
// meter served as a quota RPC, chatgpt/usage.ts), and its observer: what a
// Codex response's `x-codex-*` headers or a `codex.rate_limits` frame says of
// the account, read as the same windows the meter serves. Reset credits are the
// meter's (`usage.ts` reads them with a usage, claims them under the pool's
// request id); the Layer keeps its sign-in mark itself, from the usages it reads.
import { Effect, Layer, Match, Option, Queue, Stream } from "effect"
import type { QuotaReading } from "../quota.ts"
import { retryAfterMs } from "../quota.ts"
import { type Answer, type Account, AccountId, type Limit, type Usage } from "../provider/domain.ts"
import { usageOf, poolLayer } from "../provider/adapt.ts"
import { type Observed, PoolProvider } from "../provider/service.ts"
import type { Logins, Quota } from "../service.ts"
import { PROVIDER as provider } from "./data.ts"
import { fromFrame, fromHeaders } from "./usage.ts"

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

/** The reading an answer carries, from its `x-codex-*` headers or its `codex.rate_limits` frame: none for one that carries none. */
const readingOf = (answer: Answer, now: number): Option.Option<QuotaReading> =>
  Match.valueTags(answer, {
    Http: (http) => Option.fromUndefinedOr(fromHeaders((name) => Option.getOrNull(http.header(name)), now)),
    Line: (line) => Option.fromUndefinedOr(fromFrame(line.text, now)),
  })

/**
 * A provider's Layer with its observer over it: an answer the pool shows it
 * that carries a usage comes out of `observed` for its account; an answer that
 * carries none is nothing. The sign-in mark is kept here, from the usages it
 * asks and the ones it observes: an account is held for a sign-in while its
 * newest usage's limit is a sign-in (or its read was refused as signed out).
 */
const observedLayer = (base: Layer.Layer<PoolProvider, never, Logins | Quota>): Layer.Layer<PoolProvider, never, Logins | Quota> =>
  Layer.provide(
    Layer.effect(
      PoolProvider,
      Effect.gen(function* () {
        const inner = yield* PoolProvider
        const carried = yield* Queue.unbounded<Observed>()
        const held = new Set<AccountId>()
        /** Mark or clear an account from what a usage of it says: held exactly when its limit is a sign-in. */
        const note = (account: AccountId, usage: Usage): void => {
          if (Option.exists(Option.fromUndefinedOr(usage.limit), (limit) => limit.kind === "signin")) held.add(account)
          else held.delete(account)
        }
        const observe = (seen: { readonly answer: Answer; readonly account: Option.Option<AccountId>; readonly now: number }) =>
          Option.match(seen.account, {
            onNone: () => Effect.void,
            onSome: (account) =>
              Option.match(readingOf(seen.answer, seen.now), {
                onNone: () => Effect.void,
                onSome: (reading) => {
                  const usage = usageOf(reading)
                  return Effect.andThen(
                    Effect.sync(() => note(account, usage)),
                    Queue.offer(carried, { account, usage }),
                  )
                },
              }),
          })
        return PoolProvider.of({
          provider: inner.provider,
          accounts: (force) =>
            Effect.map(inner.accounts(force), (listed) =>
              listed.map((account): Account => {
                if (held.has(account.id)) return { ...account, signIn: true }
                return account
              }),
            ),
          usage: (account) =>
            inner.usage(account).pipe(
              Effect.tap((usage) => Effect.sync(() => note(account, usage))),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (error.cause === "signed-out") held.add(account)
                }),
              ),
            ),
          observed: Stream.tap(Stream.merge(inner.observed, Stream.fromQueue(carried)), (seen) => Effect.sync(() => note(seen.account, seen.usage))),
          limitOf: inner.limitOf,
          claim: inner.claim,
          gate: inner.gate,
          observe,
        })
      }),
    ),
    base,
  )

/** The provider over the pool of its integration (`layerOf` names another pool than its own). */
export const layer = observedLayer(poolLayer({ provider, limitOf }))
export const layerOf = (pool: Parameters<typeof poolLayer>[1]) => observedLayer(poolLayer({ provider, limitOf }, pool))
