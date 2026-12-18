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
import { byStatus, presentRefusal } from "@dotfiles/opencode-pool/provider/refusal"
import type { Credential, Meter, Side } from "../host.ts"
import { boxPrepare } from "./box.ts"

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

/**
 * Writes the chosen ChatGPT login onto an outgoing HTTP request, in place: its access token as the bearer and its
 * account as `chatgpt-account-id` (the headers the host's own active login would carry). The pool's placement
 * (`Pool.place`) picks the login, as it does for every provider it signs. A WebSocket's auth is bound at its
 * handshake, which the pool signs the same way for each exchange (cmd/pool/server.ts, `handshakeCarrier`).
 */
const sign = (request: Request, credential: Credential): boolean =>
  Option.match(chatgptLogin(credential), {
    onNone: () => false,
    onSome: (login) => {
      request.headers.set("authorization", `Bearer ${login.access}`)
      Option.match(Option.fromUndefinedOr(login.accountID), {
        onNone: () => {},
        onSome: (account) => request.headers.set("chatgpt-account-id", account),
      })
      return true
    },
  })

export const host = {
  provider: ChatGPT.provider,
  layerOf: (integration: string) => ChatGPT.layerOf(PoolId.make(integration)),
  meter,
  sign,
  // A 429 holds the request's model alone, any other refusal the login, as before the seam.
  refusal: presentRefusal(byStatus),
  // A box's Responses request (its stock @ai-sdk/openai) is prepared at home as a local one is (box.ts), then placed and
  // signed by `sign` above on a login the pool chooses (cmd/pool/server.ts boxPath).
  boxUpstream: "https://chatgpt.com/backend-api/codex",
  boxNpm: "@ai-sdk/openai",
  boxPrepare,
} satisfies Side<unknown, never, never, unknown>