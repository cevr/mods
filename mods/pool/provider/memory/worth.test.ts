import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { it } from "effect-bun-test"
import { AccountId } from "../domain.ts"
import { PRICED, worldOf, WORTH_PROVIDER, WORTH_WINDOW, worthLaws } from "../laws.ts"
import { SpendStore, UsageStore, Worth } from "../service.ts"
import * as WorthLayer from "../worth-layer.ts"
import * as MemorySpends from "./spend-store.ts"
import * as MemoryUsage from "./usage-store.ts"

const stores = () => Layer.merge(MemoryUsage.layer(MemoryUsage.empty()), MemorySpends.layer(MemorySpends.empty()))

it.effect("an account a peer sent on without telling its tokens by kind has every such interval marked and learns nothing from it", () =>
    Effect.provide(
      Effect.gen(function* () {
        const world = worldOf({ seed: 11, periods: 3, truth: PRICED, whole: true })
        yield* UsageStore.use((usage) => usage.record(world.readings))
        yield* SpendStore.use((spends) => spends.record(world.spends))
        const learned = yield* Worth.use((worth) => worth.learned(WORTH_PROVIDER.id, WORTH_WINDOW))
        expect([learned.unseen.length, learned.rates]).toEqual([24, []])
      }),
      Layer.provideMerge(WorthLayer.layer([WORTH_PROVIDER], () => Effect.succeed([{ account: AccountId.make("law-account-a"), from: 0, to: Number.MAX_SAFE_INTEGER }])), stores()),
    ))

worthLaws("Worth over the memory stores", (providers) => {
  return Layer.provideMerge(WorthLayer.layer(providers), stores())
})
