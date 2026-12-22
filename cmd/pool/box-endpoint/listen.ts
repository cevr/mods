// The box endpoint's home listener: one loopback HTTP port per grant (mods/pool/box-endpoint.ts Listener), answering
// in the provider's wire format: the upstream's status, content type and chunks as they arrive; 401, 429 and 502 in
// the provider's error shape. Bun's own server under Effect's web handler, opened in the grant's scope: closing the
// scope closes the port. A client abort interrupts the handler (the web handler's wiring), and that aborts the request's
// signal, which the box's upstream request is raced against.
import { serve as listen, type Server } from "bun"
import { DateTime, Effect, Match, Option, Predicate, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { type EndpointAnswer, type EndpointRequest, type Listener, UpstreamFailed } from "@dotfiles/opencode-pool/box-endpoint"
import { BOX_HEADERS, BOX_KEY_HEADERS } from "./upstreams.ts"

/**
 * The request headers a provider reads that pass through: OpenCode's session headers and those each served provider's
 * wire reads (its side's `boxHeaders`). Never Authorization or a key header (the box's token stays here).
 */
export const PASSED_HEADERS: ReadonlyArray<string> = ["accept", "x-opencode-session", "x-opencode-request", "x-opencode-project", ...BOX_HEADERS]

/**
 * The box token as the endpoint checks it (`Bearer <token>`), from the header the request's wire carries its key in:
 * Authorization, else a served provider's own key header (its side's `boxKeyHeader`).
 */
export const boxTokenOf = (headers: Readonly<Record<string, string>>): Option.Option<string> =>
  Option.orElse(Option.fromUndefinedOr(headers["authorization"]), () =>
    Option.map(Option.fromUndefinedOr(BOX_KEY_HEADERS.map((name) => headers[name]).find(Predicate.isString)), (key) => `Bearer ${key}`))

// Every served wire's error envelope in one: `{ type: "error", error: { type, message } }` reads as `{ error }` too.
const ErrorBody = Schema.Struct({ type: Schema.Literal("error"), error: Schema.Struct({ type: Schema.String, message: Schema.String }) })
const encodeError = Schema.encodeSync(Schema.fromJsonString(ErrorBody))

const errorResponse = (status: number, type: string, message: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(encodeError({ type: "error", error: { type, message } }), { status, headers, contentType: "application/json" })

/** An answer as an HTTP response; a streamed one aborts `signal` when it ends, however it ends. */
export const responseOf = (answer: EndpointAnswer, abort: Effect.Effect<void>): HttpServerResponse.HttpServerResponse => {
  switch (answer.kind) {
    case "stream":
      return HttpServerResponse.stream(answer.chunks.pipe(Stream.ensuring(abort)), { status: answer.status, headers: { ...answer.headers } })
    case "refused":
      return errorResponse(401, "unauthorized", answer.reason)
    case "held":
      return errorResponse(429, "rate_limit_error", `the home pool is held until ${DateTime.formatIso(DateTime.makeUnsafe(answer.until))}`, {
        "retry-after": String(Math.max(1, Math.ceil(answer.retryAfterMs / 1000))),
      })
    case "not-granted":
      return errorResponse(403, "permission_error", `${answer.provider} is not granted to this box (granted: ${answer.granted.join(", ")})`)
    case "failed":
      return errorResponse(502, "upstream_error", answer.reason)
  }
}

const pathOf = (url: string) => Option.getOrElse(Option.map(Option.fromNullishOr(/^[^?#]*/.exec(url)), (match) => match[0]), () => url)

/** One request on a grant's port: `/v1/...` to `serve`, anything else 404. */
const handle = (serve: (request: EndpointRequest) => Effect.Effect<EndpointAnswer>, homePort: () => number) =>
  Effect.gen(function* () {
    const incoming = yield* HttpServerRequest.HttpServerRequest
    if (!pathOf(incoming.url).startsWith("/v1/")) return errorResponse(404, "not_found", "only /v1/ is served")
    const controller = new AbortController()
    const abort = Effect.sync(() => controller.abort())
    const body = yield* incoming.arrayBuffer.pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)))
    const request: EndpointRequest = {
      homePort: homePort(),
      authorization: boxTokenOf(incoming.headers),
      path: incoming.url.slice("/v1".length),
      body: new Uint8Array(body),
      signal: controller.signal,
      headers: Object.fromEntries(PASSED_HEADERS.flatMap((name) => Option.toArray(Option.map(Option.fromUndefinedOr(incoming.headers[name]), (value) => [name, value] as const)))),
    }
    // The web handler runs its effect uninterruptible: only what is marked here ends when the box goes away.
    const answer = yield* serve(request).pipe(Effect.onInterrupt(() => abort), Effect.interruptible)
    return responseOf(answer, abort)
  })

/** The TCP port a server is bound to. */
const portOf = (bound: Server<unknown>) => Option.getOrElse(Option.fromNullishOr(bound.port), () => 0)

/** A listener on 127.0.0.1, a free port per grant, in the grant's scope. */
export const bunListener: Listener = {
  open: (serve) => Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    const answer = (port: number) => HttpEffect.toWebHandlerWith<never, HttpServerRequest.HttpServerRequest>(context)(handle(serve, () => port))
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const bound = listen({
          hostname: "127.0.0.1",
          port: 0,
          idleTimeout: 0,
          fetch: (request, here) => answer(portOf(here))(request),
        })
        return { bound, port: portOf(bound) }
      }),
      ({ bound }) => Effect.promise(() => bound.stop(true)),
    )
    return { port: server.port }
  }),
}

/** Waits for `signal` to abort. */
const aborted = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) return resume(Effect.void)
    const done = () => resume(Effect.void)
    signal.addEventListener("abort", done, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", done))
  })

/**
 * A box's signed request (`request` as the pool signed it, its body `body`), sent upstream on the platform's HTTP
 * client: the box's abort (`signal`) interrupts it, which aborts the upstream request, before or during its body.
 */
export const sendUpstream = (request: Request, body: Uint8Array, signal: AbortSignal): Effect.Effect<Response, UpstreamFailed> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const outgoing = HttpClientRequest.post(request.url).pipe(
      HttpClientRequest.setHeaders(Object.fromEntries(request.headers.entries())),
      HttpClientRequest.bodyUint8Array(body, Option.getOrElse(Option.fromNullishOr(request.headers.get("content-type")), () => "application/json")),
    )
    const answered = yield* Effect.raceFirst(client.execute(outgoing), Effect.andThen(aborted(signal), Effect.fail(new UpstreamFailed({ reason: "the box aborted" }))))
    const chunks = answered.stream.pipe(Stream.interruptWhen(aborted(signal)))
    return new Response(Stream.toReadableStream(chunks), { status: answered.status, headers: answered.headers })
  }).pipe(
    Effect.mapError((cause) => Match.value(cause).pipe(Match.tag("UpstreamFailed", (failed) => failed), Match.orElse((other) => new UpstreamFailed({ reason: String(other) })))),
    Effect.provide(FetchHttpClient.layer),
  )
