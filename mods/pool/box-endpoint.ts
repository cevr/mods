// The pool's model endpoint for boxes: a box makes an ordinary provider request (the provider's own wire
// format, streaming included) to http://127.0.0.1:<port>/v1 inside the box; a reverse forward on the home's own ssh connection to that
// box carries it to a home LOOPBACK listener, and this endpoint answers it through the SAME pool path a local
// session's request takes (every account, paced, counted, held). The box's only credential is a BoxToken the home
// mints at box start for that box's session; no account credential ever enters a box.
//
// The law is mods/box/BoxEndpoint.tla and box-endpoint.test.ts. This layer holds the grants and answers requests; the
// composition (cmd/pool) gives it the pool path, a loopback listener and a token source.
import { Clock, Context, Data, Effect, Exit, Layer, Match, Option, Ref, Schema, Scope, Stream } from "effect"
import { SecureRandom } from "effect/crypto"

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
  /**
   * The providers its requests may reach (the pool's provider ids), in order: a request names one by its path
   * (/v1/<provider>/...); a path that names none reaches the first.
   */
  readonly providers: ReadonlyArray<string>
}

/** One request as the endpoint sees it: the forward it came in on, the Authorization header as sent, the body. */
export interface EndpointRequest {
  readonly homePort: number
  readonly authorization: Option.Option<string>
  /** The path below /v1: "/<provider>/messages" names its provider, "/chat/completions" the grant's first. */
  readonly path: string
  readonly body: Uint8Array
  /** The box client's abort: the upstream request shares it. */
  readonly signal: AbortSignal
  /** The request's own headers the provider reads (its session header, accept), passed through; never an Authorization. */
  readonly headers?: Readonly<Record<string, string>>
}

/** Why a request is refused before anything is forwarded. */
export type RefusalReason = "no-token" | "wrong-token" | "unknown-session" | "box-removed"

export type EndpointAnswer =
  /** Admitted by the pool: the upstream status and its chunks, forwarded as they arrive. */
  | { readonly kind: "stream"; readonly status: number; readonly chunks: Stream.Stream<Uint8Array, UpstreamFailed>; readonly headers?: Readonly<Record<string, string>> }
  /** 401: nothing forwarded, nothing counted. */
  | { readonly kind: "refused"; readonly status: 401; readonly reason: RefusalReason }
  /** 429 with Retry-After: the pool holds every account the model may use until `until`; the box's runner retries. */
  | { readonly kind: "held"; readonly status: 429; readonly until: number; readonly retryAfterMs: number }
  /** 403: the request names a provider this endpoint serves that its box's grant does not name; nothing forwarded. */
  | { readonly kind: "not-granted"; readonly status: 403; readonly provider: string; readonly granted: ReadonlyArray<string> }
  /** 502: the upstream could not be reached; nothing was answered. */
  | { readonly kind: "failed"; readonly status: 502; readonly reason: string }

export class NotImplemented extends Data.TaggedError("NotImplemented")<{ readonly what: string }> {}
export class UpstreamFailed extends Data.TaggedError("UpstreamFailed")<{ readonly reason: string }> {}
export class SessionNotStarted extends Data.TaggedError("SessionNotStarted")<{ readonly session: SessionID }> {}
/** A provider the endpoint does not serve to boxes (yet): named, never silently sent elsewhere. */
export class ProviderNotServed extends Data.TaggedError("ProviderNotServed")<{ readonly provider: string; readonly served: ReadonlyArray<string> }> {}
export type EndpointError = NotImplemented | SessionNotStarted | ProviderNotServed

/** The pool's one request path, the same instance a local session's provider request goes through. */
export interface PoolPath {
  readonly send: (request: {
    readonly session: SessionID
    readonly path: string
    readonly body: Uint8Array
    readonly signal: AbortSignal
    readonly providerID?: string
    readonly headers?: Readonly<Record<string, string>>
  }) =>
    Effect.Effect<
      | { readonly kind: "sent"; readonly status: number; readonly chunks: Stream.Stream<Uint8Array, UpstreamFailed>; readonly headers?: Readonly<Record<string, string>> }
      | { readonly kind: "held"; readonly until: number },
      UpstreamFailed
    >
}

/** The sessions this home started boxes for; a session it did not start gets no grant and no answer. */
export interface StartedSessions {
  readonly has: (session: SessionID) => Effect.Effect<boolean>
}

export interface BoxEndpointService {
  /** At box start: a fresh token and a port pair for a session this home started; a session's earlier grant ends. */
  readonly mint: (session: SessionID, providers?: ReadonlyArray<string>) => Effect.Effect<BoxGrant, EndpointError>
  /** At box removal (hand-back, cancel, reap): the token dies and the box's home port closes. */
  readonly revoke: (session: SessionID) => Effect.Effect<void, EndpointError>
  /** Answer one request from a box: refused, held or streamed through the pool path. */
  readonly serve: (request: EndpointRequest) => Effect.Effect<EndpointAnswer, EndpointError>
  /** The home server restarts: every token and forward is gone; boxes reattach with new grants. */
  readonly restart: () => Effect.Effect<void, EndpointError>
  /** The live grants. */
  readonly grants: () => Effect.Effect<ReadonlyArray<BoxGrant>>
}

export class BoxEndpoint extends Context.Service<BoxEndpoint, BoxEndpointService>()("dotfiles-opencode/pool/BoxEndpoint") {}

/**
 * A home loopback listener per grant: it answers each request that arrives on its port with `serve` (homePort its own).
 * It is acquired in the grant's scope and released when that scope closes: ending a grant closes its port.
 */
export interface Listener {
  readonly open: (serve: (request: EndpointRequest) => Effect.Effect<EndpointAnswer>) => Effect.Effect<{ readonly port: number }, never, Scope.Scope>
}

export interface EndpointOptions {
  readonly listener?: Listener
  /** The port the box's forward listens on, inside the box. */
  readonly boxPort?: number
  /** Fresh token bytes (24 random bytes); the composition gives a cryptographic source. */
  readonly randomBytes?: Effect.Effect<Uint8Array>
  /** The providers this endpoint serves; any other is refused by name at mint. */
  readonly providers?: ReadonlyArray<string>
  /** The providers a grant names when its caller names none: the first served when none is given. */
  readonly defaults?: ReadonlyArray<string>
}

/** The provider a grant names when none is given and the options name none: the composition always names its own. */
export const DEFAULT_PROVIDER = "default"
/** A grant check: answered 204 after the token check, before the pool; the forward's opener asks it to know the port is its own. */
export const GRANT_CHECK_PATH = "/.grant"
/** The default port inside the box. */
export const DEFAULT_BOX_PORT = 18080

/** A listener that binds nothing: ports counted from 20000 (the laws drive `serve` with them). */
export const memoryListener = (): Listener => {
  let next = 20_000
  return { open: () => Effect.sync(() => ({ port: next++ })) }
}

const cryptoBytes: Effect.Effect<Uint8Array> = Effect.sync(() => SecureRandom.randomBytesUnsafe(24))

const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

/** Compares in time independent of where the texts differ. */
export const sameText = (a: string, b: string): boolean => {
  let diff = a.length ^ b.length
  for (let index = 0; index < Math.max(a.length, b.length); index++) diff |= (a.charCodeAt(index) | 0) ^ (b.charCodeAt(index) | 0)
  return diff === 0
}

interface Open {
  readonly grant: BoxGrant
  /** The grant's scope: its listener lives in it. */
  readonly scope: Scope.Closeable
}

const refused = (reason: RefusalReason): EndpointAnswer => ({ kind: "refused", status: 401, reason })

/** Where a box's base URL for `provider` points below /v1: its own prefix, which its requests' paths begin with. */
export const providerPrefix = (provider: string): string => `/${provider}`

/**
 * The provider a request goes to and its path below that provider's /v1: a path that begins with a served provider's
 * prefix names it (granted or not); any other path is the grant's first provider's, as it was before grants named more.
 */
export const routeOf = (served: ReadonlyArray<string>, grant: BoxGrant, path: string): { readonly provider: string; readonly path: string } => {
  const named = Option.filter(Option.fromNullishOr(/^\/([^/]+)(\/.*)$/.exec(path)), (match) => served.includes(match[1] ?? ""))
  return Option.match(named, {
    onNone: () => ({ provider: grant.providers[0] ?? DEFAULT_PROVIDER, path }),
    onSome: (match) => ({ provider: match[1] ?? "", path: match[2] ?? "" }),
  })
}

/** The endpoint over the pool's one path. */
export const layer = (pool: PoolPath, started: StartedSessions, options: EndpointOptions = {}): Layer.Layer<BoxEndpoint> =>
  Layer.effect(BoxEndpoint, Effect.gen(function* () {
    const listener = Option.getOrElse(Option.fromUndefinedOr(options.listener), memoryListener)
    const randomBytes = Option.getOrElse(Option.fromUndefinedOr(options.randomBytes), () => cryptoBytes)
    const served = Option.getOrElse(Option.fromUndefinedOr(options.providers), () => [DEFAULT_PROVIDER])
    const defaults = Option.getOrElse(Option.fromUndefinedOr(options.defaults), () => served.slice(0, 1))
    const boxPort = Option.getOrElse(Option.fromUndefinedOr(options.boxPort), () => DEFAULT_BOX_PORT)
    const open = yield* Ref.make(new Map<SessionID, Open>())
    /** Home ports whose grant ended: a request still arriving there is refused as a removed box's. */
    const ended = yield* Ref.make(new Set<number>())

    const end = (session: SessionID) => Effect.gen(function* () {
      const found = Option.fromUndefinedOr((yield* Ref.get(open)).get(session))
      if (Option.isNone(found)) return
      yield* Ref.update(open, (map) => { const next = new Map(map); next.delete(session); return next })
      yield* Ref.update(ended, (ports) => new Set([...ports, found.value.grant.homePort]))
      yield* Scope.close(found.value.scope, Exit.void)
    })

    const serve = (request: EndpointRequest): Effect.Effect<EndpointAnswer> => Effect.gen(function* () {
      const grants = [...(yield* Ref.get(open)).values()]
      const owner = Option.fromUndefinedOr(grants.find((each) => each.grant.homePort === request.homePort))
      if (Option.isNone(owner)) {
        const removed = (yield* Ref.get(ended)).has(request.homePort)
        return refused(Match.value(removed).pipe(Match.when(true, (): RefusalReason => "box-removed"), Match.orElse((): RefusalReason => "unknown-session")))
      }
      if (Option.isNone(request.authorization)) return refused("no-token")
      const grant = owner.value.grant
      if (!sameText(request.authorization.value, `Bearer ${grant.token}`)) return refused("wrong-token")
      if (request.path === GRANT_CHECK_PATH) return { kind: "stream", status: 204, chunks: Stream.empty, headers: {} } satisfies EndpointAnswer
      const route = routeOf(served, grant, request.path)
      if (!grant.providers.includes(route.provider))
        return { kind: "not-granted", status: 403, provider: route.provider, granted: grant.providers } satisfies EndpointAnswer
      const sent = yield* Effect.result(pool.send({
        session: grant.session, path: route.path, body: request.body, signal: request.signal, providerID: route.provider,
        headers: Option.getOrElse(Option.fromUndefinedOr(request.headers), () => ({})),
      }))
      if (sent._tag === "Failure") return { kind: "failed", status: 502, reason: sent.failure.reason } satisfies EndpointAnswer
      const answer = sent.success
      if (answer.kind === "held") {
        const now = yield* Clock.currentTimeMillis
        return { kind: "held", status: 429, until: answer.until, retryAfterMs: Math.max(0, answer.until - now) } satisfies EndpointAnswer
      }
      return { kind: "stream", status: answer.status, chunks: answer.chunks, headers: Option.getOrElse(Option.fromUndefinedOr(answer.headers), () => ({})) } satisfies EndpointAnswer
    })

    return BoxEndpoint.of({
      mint: (session, named) => Effect.gen(function* () {
        const providers = Option.getOrElse(Option.filter(Option.fromUndefinedOr(named), (list) => list.length > 0), () => defaults)
        for (const provider of providers) if (!served.includes(provider)) return yield* new ProviderNotServed({ provider, served })
        if (!(yield* started.has(session))) return yield* new SessionNotStarted({ session })
        yield* end(session)
        const token = Schema.decodeUnknownSync(BoxToken)(`bxt_${hex(yield* randomBytes)}`)
        const scope = yield* Scope.make()
        const listening = yield* listener.open(serve).pipe(Scope.provide(scope))
        const grant: BoxGrant = { session, homePort: listening.port, boxPort, token, providers: [...new Set(providers)] }
        yield* Ref.update(open, (map) => new Map([...map, [session, { grant, scope }]]))
        return grant
      }),
      revoke: (session) => end(session),
      serve,
      restart: () => Effect.gen(function* () {
        for (const session of Array.from((yield* Ref.get(open)).keys())) yield* end(session)
      }),
      grants: () => Effect.map(Ref.get(open), (map) => [...map.values()].map((each) => each.grant)),
    })
  }))
