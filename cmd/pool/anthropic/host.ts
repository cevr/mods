// Claude's host side: its Layer over a pool's logins and quota, the login
// stores of the `sources` option (`@dotfiles/opencode-pool/anthropic/store/store`),
// whose accounts join its pool as `store:<label>` and whose tokens its auth
// plugin takes from them (`registerCredentialSource`), the reach of a refusal
// its rate-limit headers tell, and its accounts' sign-in (signin.ts).
//
// Only its auth plugin signs and confirms a placement (its data's
// `admission.placement`); the pool's `sources` option,
// `[{ kind: "store", dir: "~/.local/share/opencode-prime/pool-auth" }]`, adds
// the Claude accounts signed in to that login store to its pool; the pool
// refreshes their tokens under the store's lock. `tokenURL` points a source's
// refresh elsewhere, for tests. Its provider is then available without a login
// of OpenCode's own, as a configured provider is (unless the config disables it).
import { Option } from "effect"
import { PoolId } from "@dotfiles/opencode-pool/account-pool"
import * as Anthropic from "@dotfiles/opencode-pool/anthropic/provider"
import { refusal } from "@dotfiles/opencode-pool/anthropic/refusal"
import { StoreSource, type StoreSourceOptions, registerCredentialSource } from "@dotfiles/opencode-pool/anthropic/store/store"
import type { Side, Stores } from "../host.ts"
import { flags, signIn } from "./signin.ts"
import { boxSigner, processPreparations } from "./box.ts"

export { registerCredentialSource, StoreSource, type StoreSourceOptions }

/** What a login store reaches outside the plugin: its files and lock, its process, its fetch. */
export type StoreReach = Pick<StoreSourceOptions, "files" | "process" | "fetch">

/** Its login stores, each read in place: one per directory per process, logging its refreshes through `context`. */
const stores: Stores<StoreSource, StoreReach> = {
  make: ({ dir, tokenURL, context, reach }) =>
    new StoreSource({ dir, context, ...Option.match(tokenURL, { onNone: () => ({}), onSome: (url) => ({ tokenURL: url }) }), ...reach }),
}

export const host = {
  provider: Anthropic.provider,
  layerOf: (integration: string) => Anthropic.layerOf(PoolId.make(integration)),
  signIn: { ...signIn, flags },
  stores,
  refusal,
  // A box's Messages request is signed at home by the auth plugin's own hooks, on a login the pool places
  // (cmd/pool/server.ts boxPath), as a local session's is.
  boxUpstream: "https://api.anthropic.com/v1",
  boxNpm: "@ai-sdk/anthropic",
  boxHeaders: ["anthropic-version", "anthropic-beta"],
  boxKeyHeader: "x-api-key",
  boxSigner: boxSigner(processPreparations),
} satisfies Side<unknown, StoreSource, StoreReach, unknown>
