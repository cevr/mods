// The Google AI Ultra plan route's sign-in source: a connection of its host
// integration whose status asks for a sign-in again.
import { Effect, Option } from "effect"
import { source, type SignInSource } from "../sign-in-page.ts"

const SPEC = { kind: "google-plan", label: "Google AI Ultra plan sign-in", signIn: "/connect" } as const
const INTEGRATION = "google-ai-plan"

export const SIGN_IN_SOURCE: SignInSource = {
  spec: SPEC,
  detect: (host) =>
    Effect.map(host.connections(INTEGRATION), (connections) =>
      Option.getOrElse(connections, () => [])
        .filter((connection) => connection.status?.status === "needs_auth")
        .map((connection) => {
          if (connection.type === "credential") {
            const id = Option.getOrElse(Option.fromUndefinedOr(connection.id), () => "")
            return source(SPEC, `credential/${id}`)
          }
          const name = Option.getOrElse(Option.fromUndefinedOr(connection.name), () => "")
          return source(SPEC, `${connection.type}/${name}`)
        }),
    ),
}
