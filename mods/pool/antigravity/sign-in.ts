// Antigravity's sign-in source: the managed profile's sign-in is unreadable or expired.
import { Effect, Option } from "effect"
import { source, type SignInSource } from "../sign-in-page.ts"
import { PROVIDER } from "./data.ts"
import { decodeAntigravityReport } from "./report.ts"

const SPEC = { kind: "antigravity", label: "Antigravity sign-in", signIn: "bun cmd/pool/antigravity/read.ts --profile-env" } as const
const SIGN_IN_WHY = new Set(["SignInExpired", "NoSignIn", "NotReadableHere", "KeychainRefused", "NotHeld", "NotSignedIn"])

export const SIGN_IN_SOURCE: SignInSource = {
  spec: SPEC,
  detect: (host) =>
    Effect.map(host.report(PROVIDER.id), (raw) => {
      const report = Option.flatMap(raw, (value) => decodeAntigravityReport(value))
      return Option.match(report, {
        onNone: () => [],
        onSome: (found) => {
          const why = found.failure?.why._tag
          return !found.readableSignIn || (why !== undefined && SIGN_IN_WHY.has(why)) ? [source(SPEC, "managed-profile")] : []
        },
      })
    }),
}
