// The box endpoint's home listener: one loopback HTTP port per grant (mods/pool/box-endpoint.ts Listener), answering
// in the provider's wire format: the upstream's status, content type and chunks as they arrive; 401, 429 and 502 in
// the provider's error shape. Bun's server, as the mail and digest listeners are: the plugin host has no Effect one.
import { DateTime, Effect, Option, Schema, Stream } from "effect"
import { type EndpointAnswer, type EndpointRequest, type Listener, UpstreamFailed } from "@dotfiles/opencode-pool/box-endpoint"

/** The request headers a provider reads that pass through: never Authorization (the box's token stays here). */
export const PASSED_HEADERS = ["accept", "x-opencode-session", "x-opencode-request", "x-opencode-project"] as const

const ErrorBody = Schema.Struct({ error: Schema.Struct({ type: Schema.String, message: Schema.String }) })
const encodeError = Schema.encodeSync(Schema.fromJsonString(ErrorBody))

const errorResponse = (status: number, type: string, message: string, headers: Record<string, string> = {}) =>
  new Response(encodeError({ error: { type, message } }), { status, headers: { "content-type": "application/json", ...headers } })

/** An answer as an HTTP response. */
export const responseOf = (answer: EndpointAnswer): Response => {
  switch (answer.kind) {
    case "stream":
      return new Response(Stream.toReadableStream(answer.chunks), { status: answer.status, headers: { ...answer.headers } })
    case "refused":
      return errorResponse(401, "unauthorized", answer.reason)
    case "held":
      return errorResponse(429, "rate_limit_error", `the home pool is held until ${DateTime.formatIso(DateTime.makeUnsafe(answer.until))}`, {
        "retry-after": String(Math.max(1, Math.ceil(answer.retryAfterMs / 1000))),
      })
    case "failed":
      return errorResponse(502, "upstream_error", answer.reason)
  }
}

const requestOf = (incoming: Request, homePort: number) =>
  Effect.map(Effect.promise(() => incoming.arrayBuffer()), (buffer): EndpointRequest => {
    const url = new URL(incoming.url)
    return {
      homePort,
      authorization: Option.fromNullishOr(incoming.headers.get("authorization")),
      path: `${url.pathname.slice("/v1".length)}${url.search}`,
      body: new Uint8Array(buffer),
      signal: incoming.signal,
      headers: Object.fromEntries(PASSED_HEADERS.flatMap((name) => Option.toArray(Option.map(Option.fromNullishOr(incoming.headers.get(name)), (value) => [name, value] as const)))),
    }
  })

/** A Bun listener on 127.0.0.1, a free port per grant; each request is answered on the opening fiber's services. */
export const bunListener: Listener = {
  open: (serve) => Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    let port = 0
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      fetch: (incoming) => Effect.runPromiseWith(context)(Option.match(Option.liftPredicate(incoming, (each) => new URL(each.url).pathname.startsWith("/v1/")), {
        onNone: () => Effect.succeed(errorResponse(404, "not_found", "only /v1/ is served")),
        onSome: (served) => Effect.map(Effect.flatMap(requestOf(served, port), serve), responseOf),
      })),
    })
    port = Option.getOrElse(Option.fromNullishOr(server.port), () => 0)
    return { port, close: Effect.sync(() => void server.stop(true)) }
  }),
}

/** A box's signed request, sent upstream on the platform's fetch; the box's abort is the request's own signal. */
export const sendUpstream = (request: Request): Effect.Effect<Response, UpstreamFailed> =>
  Effect.tryPromise({ try: () => fetch(request), catch: (cause) => new UpstreamFailed({ reason: String(cause) }) })
