// OpenCode Go's sign-in source: a login held for a sign-in after its usage was refused.
import { Effect } from "effect"
import { source, type SignInSource } from "../sign-in-page.ts"
import { PROVIDER } from "./data.ts"

const SPEC = { kind: "go", label: "OpenCode Go login", signIn: "opencode auth login" } as const

export const SIGN_IN_SOURCE: SignInSource = {
  spec: SPEC,
  detect: (host) =>
    Effect.map(host.accounts, (accounts) =>
      accounts
        .filter((account) => PROVIDER.integrations.includes(account.pool) && account.hold === "signin")
        .map((account) => source(SPEC, `${account.pool}/${account.credentialID}`)),
    ),
}
