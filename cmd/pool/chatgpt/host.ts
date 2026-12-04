// ChatGPT's host side: its Layer over a pool's logins and quota, and its
// meter for a pool paced on its Codex quota (`@dotfiles/opencode-pool/chatgpt/usage`):
// the usage endpoint Codex CLI's /status reads, and the `x-codex-*` headers and
// `codex.rate_limits` frames on its responses, as the provider measures the
// account across every place it is used. `{ openai: "openai" }` in the pool's
// `paced` option paces OpenAI's agents on it; the `usageURL` option points it
// elsewhere, for tests.
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import { Integration, type Plugin } from "@opencode/plugin/effect"
import { PoolId } from "@dotfiles/opencode-pool/account-pool"
import * as ChatGPT from "@dotfiles/opencode-pool/chatgpt/provider"
import * as Usage from "@dotfiles/opencode-pool/chatgpt/usage"
import type { Meter, Side } from "../host.ts"

/**
 * A ChatGPT login of the pool's integration, as its access token and account,
 * refreshed by the host when it is about to expire. Another kind of login, or
 * one the integration does not list, is none.
 */
const chatgptLogin = (ctx: Plugin.Context, pool: PoolId) => (credentialID: string) =>
  ctx.integration.get({ integrationID: Integration.ID.make(pool) }).pipe(
    Effect.map((integration) => Arr.findFirst(integration.data.connections, (found) => found.type === "credential" && found.id === credentialID)),
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeedNone,
      onSome: (connection) => ctx.integration.connection.resolve(connection).pipe(Effect.map(Option.fromNullishOr)),
    })),
    Effect.map(Option.flatMap((credential) =>
      Match.value(credential).pipe(
        Match.when({ type: "oauth" }, (oauth) =>
          Option.some<Usage.Login>({
            access: oauth.access,
            ...Option.match(decodeAccount(oauth.metadata), { onNone: () => ({}), onSome: (named) => ({ accountID: named.accountID }) }),
          })),
        Match.orElse(() => Option.none<Usage.Login>()),
      ))),
    Effect.map(Option.getOrUndefined),
  )

/** The ChatGPT account a login's metadata names. */
const decodeAccount = Schema.decodeUnknownOption(Schema.Struct({ accountID: Schema.String }))

const meter: Meter = {
  make: ({ plugin, pool, host, refused, url, fetch }) =>
    Usage.make({
      login: chatgptLogin(plugin, pool),
      host,
      refused,
      ...Option.match(url, { onNone: () => ({}), onSome: (to) => ({ url: to }) }),
      ...Option.match(fetch, { onNone: () => ({}), onSome: (send) => ({ fetch: send }) }),
    }),
  refusedKey: "codex-refused/",
  takesUsageURL: true,
  fromHeaders: (header, now) => Option.fromUndefinedOr(Usage.fromHeaders((name) => Option.getOrNull(header(name)), now)),
  fromFrame: (frame, now) => Option.fromUndefinedOr(Usage.fromFrame(frame, now)),
}

export const host = {
  provider: ChatGPT.provider,
  layerOf: (integration: string) => ChatGPT.layerOf(PoolId.make(integration)),
  meter,
} satisfies Side<unknown, never, never, unknown>
