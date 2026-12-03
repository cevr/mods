// The pool's Quota (service.ts) over the providers of the host: a pool is an
// integration, its logins the accounts of the provider bound to it, its readings
// that provider's usages as readings (adapt.ts). An integration nobody answers
// has no reading, an unread usage, no published readings and claims nothing.
import { Clock, Effect, Layer, Option, Result, Stream } from "effect"
import type { PoolId } from "../account-pool.ts"
import { type ClaimAnswer, type UsageRead, UsageUnread as Unread } from "../quota.ts"
import { Quota } from "../service.ts"
import { toReading } from "./adapt.ts"
import { AccountId } from "./domain.ts"
import { type PoolProvider, Providers } from "./service.ts"

const accountOf = (credentialID: string): Option.Option<AccountId> => Option.map(Option.liftPredicate(credentialID, (id) => id !== ""), AccountId.make)

const UNANSWERED: ClaimAnswer = { outcome: "failed", message: "no provider answers this integration" }

/** `Quota` over `Providers`: each pool read through the provider of its integration. */
export const layer = Layer.effect(
  Quota,
  Effect.gen(function* () {
    const providers = yield* Providers
    const served = (pool: PoolId, credentialID: string): Option.Option<{ readonly provider: PoolProvider["Service"]; readonly account: AccountId }> =>
      Option.flatMap(providers.ofIntegration(pool), (provider) => Option.map(accountOf(credentialID), (account) => ({ provider, account })))

    const usage = (pool: PoolId, credentialID: string): Effect.Effect<UsageRead> =>
      Option.match(served(pool, credentialID), {
        onNone: () => Effect.succeed(Result.fail(Unread.make({ cause: "unknown" }))),
        onSome: ({ provider, account }) =>
          provider.usage(account).pipe(
            Effect.map((answer): UsageRead => Result.succeed(toReading(answer))),
            Effect.catchTag("UsageUnread", (unread) =>
              Effect.map(Clock.currentTimeMillis, (now): UsageRead =>
                Result.fail(Unread.make({
                  cause: unread.cause,
                  ...Option.match(Option.fromUndefinedOr(unread.retryAt), { onNone: () => ({}), onSome: (at) => ({ retryAfterMs: Math.max(at - now, 0) }) }),
                })),
              ),
            ),
          ),
      })

    return Quota.of({
      reading: (pool, credentialID) =>
        Effect.map(usage(pool, credentialID), Result.getOrUndefined),
      usage,
      readings: (pool) =>
        Option.match(providers.ofIntegration(pool), {
          onNone: () => Stream.empty,
          onSome: (provider) => Stream.map(provider.observed, (observed) => ({ credentialID: observed.account, reading: toReading(observed.usage) })),
        }),
      claim: (pool, input) =>
        Option.match(served(pool, input.credentialID), {
          onNone: () => Effect.succeed(UNANSWERED),
          onSome: ({ provider, account }) => provider.claim({ account, creditID: input.creditID, requestID: input.requestID }),
        }),
    })
  }),
)
