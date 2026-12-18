// Fake ssh seams for the endpoint laws: a key is a line of text, a forward routes a box's request on its port to the
// home endpoint's serve while it is held. No process, no network.
import { Effect, Option, Stream } from "effect"
import { type BoxEndpointService, type EndpointAnswer } from "../pool/box-endpoint.ts"
import type { BoxKey, BoxSees, Keys, Seams, Tunnel } from "./endpoint.ts"
import type { BoxName } from "./instabox.ts"

export interface FakeSeams extends Seams {
  /** Keys made and not yet removed, by tag. */
  readonly keysHeld: Set<string>
  /** Forwards held: box -> { boxPort, homePort }. */
  readonly forwards: Map<BoxName, { readonly boxPort: number; readonly homePort: number }>
}

const seen = (answer: EndpointAnswer): Effect.Effect<BoxSees> => {
  switch (answer.kind) {
    case "stream":
      return Stream.runCollect(answer.chunks).pipe(
        Effect.map((chunks): BoxSees => ({ kind: "http", status: answer.status, body: chunks.map((chunk) => new TextDecoder().decode(chunk)).join("") })),
        Effect.orElseSucceed((): BoxSees => ({ kind: "http", status: 502, body: "" })),
      )
    case "held":
      return Effect.succeed({ kind: "http", status: 429, retryAfterMs: answer.retryAfterMs, body: "" })
    case "refused":
      return Effect.succeed({ kind: "http", status: 401, body: answer.reason })
    case "not-granted":
      return Effect.succeed({ kind: "http", status: 403, body: answer.provider })
    case "failed":
      return Effect.succeed({ kind: "http", status: 502, body: answer.reason })
  }
}

export const fakeSeams = (endpoint: BoxEndpointService): FakeSeams => {
  const keysHeld = new Set<string>()
  const forwards = new Map<BoxName, { readonly boxPort: number; readonly homePort: number }>()
  const keys: Keys = {
    make: (tag) => Effect.sync((): BoxKey => {
      keysHeld.add(tag)
      return { publicKey: `ssh-ed25519 AAAAfake ${tag}`, privateKeyPath: `/fake/${tag}`, remove: Effect.sync(() => void keysHeld.delete(tag)) }
    }),
  }
  const tunnel: Tunnel = {
    open: (box, ports) => Effect.sync(() => {
      forwards.set(box, ports)
      return { close: Effect.sync(() => void forwards.delete(box)) }
    }),
    request: (box, boxPort, request) => Effect.gen(function* () {
      const forward = Option.filter(Option.fromUndefinedOr(forwards.get(box)), (held) => held.boxPort === boxPort)
      if (Option.isNone(forward)) return { kind: "connection-refused" } satisfies BoxSees
      const answer = yield* endpoint.serve({
        homePort: forward.value.homePort,
        authorization: Option.map(request.token, (token) => `Bearer ${token}`),
        path: request.path,
        body: new TextEncoder().encode(request.body),
        signal: new AbortController().signal,
      }).pipe(Effect.orDie)
      return yield* seen(answer)
    }),
  }
  return { keys, tunnel, keysHeld, forwards }
}
