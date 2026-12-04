// The pool's Logins built over Providers keeps the Logins laws, each pool of the
// laws' world a memory provider whose accounts are its logins.
import { Effect, Layer, Option } from "effect"
import { loginsLaws } from "../laws.ts"
import { AccountId, type Provider, ProviderId, WindowKey } from "./domain.ts"
import * as ProviderLogins from "./logins.ts"
import * as MemoryProvider from "./memory/provider.ts"
import * as MemoryProviders from "./memory/providers.ts"
import type { Folder } from "./service.ts"

const providerOf = (pool: string): Provider => ({
  id: ProviderId.make(pool),
  name: pool,
  integrations: [pool],
  login: "oauth",
  windows: [WindowKey.make("5h")],
  resets: false,
  admission: { placement: "pool", gated: false },
})

loginsLaws("Logins over Providers", (world) =>
  ProviderLogins.layer.pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.map(
          Effect.forEach([...world.logins.entries()], ([pool, logins]) =>
            Effect.map(MemoryProvider.world(providerOf(pool)), (memory): Folder => {
              for (const login of logins) {
                const id = AccountId.make(login)
                const label = Option.fromUndefinedOr(world.labels.get(login))
                memory.accounts.set(id, { provider: memory.provider.id, id, ...Option.match(label, { onNone: () => ({}), onSome: (named) => ({ label: named }) }) })
              }
              return { provider: memory.provider, layerOf: () => MemoryProvider.layer(memory) }
            }),
          ),
          (folders) => MemoryProviders.layer(folders),
        ),
      ),
    ),
    Layer.orDie,
  ))
