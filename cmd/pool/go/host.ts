// OpenCode Go's host side: its Layer over a pool's logins and quota, and its
// meter for a pool paced on its key's own limits (`@dotfiles/opencode-pool/go/usage`):
// its usage endpoint's `rolling`, `weekly` and `monthly` meters as the `5h`,
// `7d` and `1mo` windows. `{ "opencode-go": "opencode-go" }` in the pool's
// `paced` option paces its agents; its logins are the integration's API keys,
// and it holds no resets. The `usageURLs` option points one pool's read elsewhere, for tests.
import { Effect, Match, Option } from "effect"
import { PoolId } from "@dotfiles/opencode-pool/account-pool"
import * as Go from "@dotfiles/opencode-pool/go/provider"
import * as Usage from "@dotfiles/opencode-pool/go/usage"
import { refusal } from "@dotfiles/opencode-pool/go/refusal"
import type { Credential, Meter, Side } from "../host.ts"

/** An OpenCode Go key; another kind of login is none. */
const goLogin = (credential: Credential): Option.Option<Usage.Login> =>
  Match.value(credential).pipe(Match.when({ type: "key" }, (key) => Option.some<Usage.Login>({ key: key.key })), Match.orElse(() => Option.none<Usage.Login>()))

const meter: Meter = {
  make: ({ credential, host, refused, url, fetch }) =>
    Usage.make({
      login: (credentialID) => Effect.map(credential(credentialID), Option.flatMap(goLogin)),
      host,
      refused,
      ...Option.match(url, { onNone: () => ({}), onSome: (to) => ({ url: to }) }),
      ...Option.match(fetch, { onNone: () => ({}), onSome: (send) => ({ client: Usage.clientOf(send) }) }),
      // Every copy of the plugin in the process reads the meter through one record; a simulated world's network is its own.
      meters: Option.match(fetch, { onNone: Usage.processMeters, onSome: () => Usage.ownMeters() }),
    }),
  refusedKey: "codex-refused/",
  takesUsageURL: false,
  unreadableText: Usage.unreadableText,
}

/** Writes the chosen OpenCode Go API key onto an outgoing HTTP request's auth header, in place. */
const sign = (request: Request, credential: Credential): boolean => {
  if (credential.type !== "key") return false
  if (request.headers.has("x-api-key")) {
    request.headers.set("x-api-key", credential.key)
    return true
  }
  if (request.headers.has("x-goog-api-key")) {
    request.headers.set("x-goog-api-key", credential.key)
    return true
  }
  request.headers.set("authorization", `Bearer ${credential.key}`)
  return true
}

export const host = {
  provider: Go.provider,
  layerOf: (integration: string) => Go.layerOf(PoolId.make(integration)),
  meter,
  sign,
  refusal,
  boxUpstream: "https://opencode.ai/zen/go/v1",
  boxNpm: "@ai-sdk/openai-compatible",
  boxDefault: true,
} satisfies Side<unknown, never, never, unknown>
