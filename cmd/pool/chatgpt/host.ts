// ChatGPT's host side: its Layer over a pool's logins and quota, and its
// meter for a pool paced on its Codex quota (`@dotfiles/opencode-pool/chatgpt/usage`):
// the usage endpoint Codex CLI's /status reads, and the `x-codex-*` headers and
// `codex.rate_limits` frames on its responses, as the provider measures the
// account across every place it is used. `{ openai: "openai" }` in the pool's
// `paced` option paces OpenAI's agents on it; the `usageURL` option points it
// elsewhere, for tests.
import { Effect, Match, Option, Schema } from "effect"
import { PoolId } from "@dotfiles/opencode-pool/account-pool"
import * as ChatGPT from "@dotfiles/opencode-pool/chatgpt/provider"
import * as Usage from "@dotfiles/opencode-pool/chatgpt/usage"
import type { Credential, Meter, Side } from "../host.ts"

/** A ChatGPT login as its access token and account: another kind of login is none. */
const chatgptLogin = (credential: Credential): Option.Option<Usage.Login> =>
  Match.value(credential).pipe(
    Match.when({ type: "oauth" }, (oauth) =>
      Option.some<Usage.Login>({
        access: oauth.access,
        ...Option.match(decodeAccount(oauth.metadata), { onNone: () => ({}), onSome: (named) => ({ accountID: named.accountID }) }),
      })),
    Match.orElse(() => Option.none<Usage.Login>()),
  )

/** The ChatGPT account a login's metadata names. */
const decodeAccount = Schema.decodeUnknownOption(Schema.Struct({ accountID: Schema.String }))

const meter: Meter = {
  make: ({ credential, host, refused, url, fetch }) =>
    Usage.make({
      login: (credentialID) => Effect.map(credential(credentialID), (found) => Option.getOrUndefined(Option.flatMap(found, chatgptLogin))),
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
