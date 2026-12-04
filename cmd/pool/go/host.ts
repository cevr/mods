// OpenCode Go's host side: its Layer over a pool's logins and quota, and its
// meter for a pool paced on its key's own limits (`@dotfiles/opencode-pool/go/usage`):
// its usage endpoint's `rolling`, `weekly` and `monthly` meters as the `5h`,
// `7d` and `1mo` windows. `{ "opencode-go": "opencode-go" }` in the pool's
// `paced` option paces its agents; its logins are the integration's API keys,
// and it holds no resets. The `usageURLs` option points one pool's read elsewhere, for tests.
import { Array as Arr, Effect, Match, Option } from "effect"
import { Integration, type Plugin } from "@opencode/plugin/effect"
import { PoolId } from "@dotfiles/opencode-pool/account-pool"
import * as Go from "@dotfiles/opencode-pool/go/provider"
import * as Usage from "@dotfiles/opencode-pool/go/usage"
import type { Meter, Side } from "../host.ts"

/** An OpenCode Go key of the pool's integration; another kind of login, or one the integration does not list, is none. */
const goLogin = (ctx: Plugin.Context, pool: PoolId) => (credentialID: string) =>
  ctx.integration.get({ integrationID: Integration.ID.make(pool) }).pipe(
    Effect.map((integration) => Arr.findFirst(integration.data.connections, (found) => found.type === "credential" && found.id === credentialID)),
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeedNone,
      onSome: (connection) => ctx.integration.connection.resolve(connection).pipe(Effect.map(Option.fromNullishOr)),
    })),
    Effect.map(Option.flatMap((credential) =>
      Match.value(credential).pipe(Match.when({ type: "key" }, (key) => Option.some<Usage.Login>({ key: key.key })), Match.orElse(() => Option.none<Usage.Login>())))),
  )

const meter: Meter = {
  make: ({ plugin, pool, host, refused, url, fetch }) =>
    Usage.make({
      login: goLogin(plugin, pool),
      host,
      refused,
      ...Option.match(url, { onNone: () => ({}), onSome: (to) => ({ url: to }) }),
      ...Option.match(fetch, { onNone: () => ({}), onSome: (send) => ({ client: Usage.clientOf(send) }) }),
    }),
  refusedKey: "codex-refused/",
  takesUsageURL: false,
}

export const host = {
  provider: Go.provider,
  layerOf: (integration: string) => Go.layerOf(PoolId.make(integration)),
  meter,
} satisfies Side<unknown, never, never, unknown>
