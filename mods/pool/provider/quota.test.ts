// The pool's Quota built over Providers keeps the Quota laws: each pool of the
// laws' world is an integration a provider over that world's readings answers,
// bound through the memory Providers. And over the memory provider itself, a
// pool's usage is the provider's windows.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, Layer, Option, Queue, Result, Stream } from "effect"
import { PoolId } from "../account-pool.ts"
import { quotaLaws, type QuotaWorld } from "../laws.ts"
import { Quota } from "../service.ts"
import { toUsage } from "./adapt.ts"
import { AccountId, ADMITTED, NO_RESETS, type Provider, ProviderId, rolling, UsageUnread, WindowKey } from "./domain.ts"
import * as MemoryProvider from "./memory/provider.ts"
import * as MemoryProviders from "./memory/providers.ts"
import * as ProviderQuota from "./quota.ts"
import { type Folder, PoolProvider } from "./service.ts"

const providerOf = (pool: string): Provider => ({
  id: ProviderId.make(pool),
  name: pool,
  integrations: [pool],
  login: "oauth",
  windows: [WindowKey.make("5h")],
  resets: false,
  admission: { placement: "pool", gated: false },
})

/** A provider whose backend answers the world's readings of one pool, as usages. */
const worldFolder = (world: QuotaWorld, pool: PoolId): Folder => ({
  provider: providerOf(pool),
  layerOf: () =>
    Layer.succeed(PoolProvider, PoolProvider.of({
      provider: providerOf(pool),
      accounts: () => Effect.succeed([]),
      usage: (account) =>
        Option.match(Option.fromUndefinedOr(world.readings.get(pool)?.get(account)), {
          onNone: () => Effect.fail(new UsageUnread({ provider: ProviderId.make(pool), account, cause: "unknown" })),
          onSome: (reading) => Effect.succeed(toUsage(reading)),
        }),
      observed: Option.match(Option.fromUndefinedOr(world.published.get(pool)), {
        onNone: () => Stream.empty,
        onSome: (queue) => Stream.map(Stream.fromQueue(queue), (published) => ({ account: AccountId.make(published.credentialID), usage: toUsage(published.reading) })),
      }),
      limitOf: () => Option.none(),
      claim: () => Effect.succeed(NO_RESETS),
      gate: () => Effect.succeed(ADMITTED),
    })),
})

quotaLaws("Quota over Providers", (world) => {
  const pools = [...new Set([...world.readings.keys(), ...world.published.keys()])]
  return ProviderQuota.layer.pipe(Layer.provide(MemoryProviders.layer(pools.map((pool) => worldFolder(world, pool)))), Layer.orDie)
})

describe("Quota over the memory provider", () => {
  const pool = PoolId.make("memory-pool")
  const account = AccountId.make("acct-1")
  const slot = { held: Option.none<MemoryProvider.World>() }
  const layer = Layer.unwrap(
    Effect.map(MemoryProvider.world(providerOf(pool)), (memory) => {
      slot.held = Option.some(memory)
      memory.accounts.set(account, { provider: memory.provider.id, id: account })
      memory.windows.set(account, [{ span: rolling(300), used: 0.25, resetsAt: 9_000 }])
      const folder: Folder = { provider: memory.provider, layerOf: () => MemoryProvider.layer(memory) }
      return ProviderQuota.layer.pipe(Layer.provide(MemoryProviders.layer([folder])), Layer.orDie)
    }),
  )

  it.effect.layer(layer)("a pool's usage is its provider's windows, and an account it lacks is unread", () =>
    Effect.gen(function* () {
      const quota = yield* Quota
      const read = yield* quota.usage(pool, account)
      expect(Result.map(read, (reading) => reading.windows)).toEqual(Result.succeed([{ name: "5h", utilization: 0.25, resetAt: 9_000 }]))
      expect(Result.isFailure(yield* quota.usage(pool, "acct-none"))).toBe(true)
      expect(yield* quota.reading(PoolId.make("nobody"), account)).toBeUndefined()
    }))

  it.effect.layer(layer)("a pool's published readings are its provider's observed usages", () =>
    Effect.gen(function* () {
      const quota = yield* Quota
      yield* Queue.offer(Option.getOrThrow(slot.held).carried, { account, usage: { at: 5, windows: [{ span: rolling(300), used: 0.5 }] } })
      const taken = yield* quota.readings(pool).pipe(Stream.take(1), Stream.runCollect)
      expect([...taken]).toEqual([{ credentialID: account, reading: { at: 5, windows: [{ name: "5h", utilization: 0.5 }] } }])
    }))
})
