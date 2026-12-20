// The Anthropic store's sign-in source: a store login whose refresh token the
// token endpoint refused.
import { Effect } from "effect"
import { source, type SignInSource } from "../sign-in-page.ts"

const SPEC = { kind: "anthropic-store", label: "Anthropic store login", signIn: "bun cmd/pool/signin.ts" } as const

export const SIGN_IN_SOURCE: SignInSource = {
  spec: SPEC,
  detect: (host) => Effect.map(host.lostLogins, (lost) => lost.map((login) => source(SPEC, `${login.pool}/${login.credentialID}`))),
}
