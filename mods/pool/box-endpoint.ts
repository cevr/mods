// The pool's model endpoint for boxes: a box makes an ordinary provider request (the provider's own wire
// format, streaming included) to http://127.0.0.1:<port>/v1 inside the box; a reverse forward on the home's own ssh connection to that
// box carries it to a home LOOPBACK listener, and this endpoint answers it through the SAME pool path a local
// session's request takes (every account, paced, counted, held). The box's only credential is a BoxToken the home
// mints at box start for that box's session; no account credential ever enters a box.
//
// Contract only (the law is mods/box/BoxEndpoint.tla and box-endpoint.test.ts): the layer is a stub that fails
// with NotImplemented until the implementing unit lands.
import { Context, Data, Effect, Layer, type Option, Schema, type Stream } from "effect"

/** A home session id, as the home server names it. */
export type SessionID = string

/**
 * A box's bearer token: opaque, minted by the home for ONE box session, live only while that box runs and this home
 * server runs. It is not an account credential: it opens nothing but this home's endpoint, on that box's forward.
 */
export const BoxToken = Schema.String.check(Schema.isPattern(/^bxt_[0-9a-f]{48}$/)).pipe(Schema.brand("BoxToken"))
export type BoxToken = typeof BoxToken.Type

/** What a box is given at start: where its endpoint listens and the token it presents. Nothing else crosses. */
export interface BoxGrant {
  readonly session: SessionID
  /** The home loopback port this box's forward lands on (one per box): a request names its box by the port it came in on. */
  readonly homePort: number
  /** The port inside the box (127.0.0.1) the reverse forward listens on. */
  readonly boxPort: number
  readonly token: BoxToken
}

/** One request as the endpoint sees it: the forward it came in on, the Authorization header as sent, the body. */
export interface EndpointRequest {
  readonly homePort: number
  readonly authorization: Option.Option<string>
  /** The provider path below /v1, e.g. "/chat/completions". */
  readonly path: string
  readonly body: Uint8Array
  /** The box client's abort: the upstream request shares it. */
  readonly signal: AbortSignal
}

/** Why a request is refused before anything is forwarded. */
export type RefusalReason = "no-token" | "wrong-token" | "unknown-session" | "box-removed"

export type EndpointAnswer =
  /** Admitted by the pool: the upstream status and its chunks, forwarded as they arrive. */
  | { readonly kind: "stream"; readonly status: number; readonly chunks: Stream.Stream<Uint8Array, UpstreamFailed> }
  /** 401: nothing forwarded, nothing counted. */
  | { readonly kind: "refused"; readonly status: 401; readonly reason: RefusalReason }
  /** 429 with Retry-After: the pool holds every account the model may use until `until`; the box's runner retries. */
  | { readonly kind: "held"; readonly status: 429; readonly until: number; readonly retryAfterMs: number }

export class NotImplemented extends Data.TaggedError("NotImplemented")<{ readonly what: string }> {}
export class UpstreamFailed extends Data.TaggedError("UpstreamFailed")<{ readonly reason: string }> {}
export class SessionNotStarted extends Data.TaggedError("SessionNotStarted")<{ readonly session: SessionID }> {}
export type EndpointError = NotImplemented | SessionNotStarted

/** The pool's one request path, the same instance a local session's provider request goes through. */
export interface PoolPath {
  readonly send: (request: { readonly session: SessionID; readonly path: string; readonly body: Uint8Array; readonly signal: AbortSignal }) =>
    Effect.Effect<
      | { readonly kind: "sent"; readonly status: number; readonly chunks: Stream.Stream<Uint8Array, UpstreamFailed> }
      | { readonly kind: "held"; readonly until: number },
      UpstreamFailed
    >
}

/** The sessions this home started boxes for; a session it did not start gets no grant and no answer. */
export interface StartedSessions {
  readonly has: (session: SessionID) => Effect.Effect<boolean>
}

export interface BoxEndpointService {
  /** At box start: a fresh token and a port pair for a session this home started. */
  readonly mint: (session: SessionID) => Effect.Effect<BoxGrant, EndpointError>
  /** At box removal (hand-back, cancel, reap): the token dies and the box's home port closes. */
  readonly revoke: (session: SessionID) => Effect.Effect<void, EndpointError>
  /** Answer one request from a box: refused, held or streamed through the pool path. */
  readonly serve: (request: EndpointRequest) => Effect.Effect<EndpointAnswer, EndpointError>
  /** The home server restarts: every token and forward is gone; boxes reattach with new grants. */
  readonly restart: () => Effect.Effect<void, EndpointError>
}

export class BoxEndpoint extends Context.Service<BoxEndpoint, BoxEndpointService>()("dotfiles-opencode/pool/BoxEndpoint") {}

const missing = (what: string): Effect.Effect<never, NotImplemented> => Effect.fail(new NotImplemented({ what }))

/** The endpoint over the pool's one path. Owed by the implementing unit: until then every call names the missing piece. */
export const layer = (_pool: PoolPath, _started: StartedSessions): Layer.Layer<BoxEndpoint> =>
  Layer.succeed(BoxEndpoint, BoxEndpoint.of({
    mint: () => missing("BoxEndpoint.mint"),
    revoke: () => missing("BoxEndpoint.revoke"),
    serve: () => missing("BoxEndpoint.serve"),
    restart: () => missing("BoxEndpoint.restart"),
  }))
