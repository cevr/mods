// A box's Messages request, signed at home as a local session's is: by the Anthropic auth plugin's own request and
// response hooks (mods/anthropic-auth/fetch/exchange.ts `pooledRequest`, `onResponse`) on its live exchange, on the
// login the pool's own handoff decision places, as a local request whose proposal was held. The login's token (and
// its refresh), Claude Code's headers, betas, session header, identity and system text, the tool aliases and the cache
// lifetimes all come from that code; nothing of it is copied here.
import { Clock, Effect, Match, Option, Predicate } from "effect"
import { onResponse, pooledRequest, type RequestPreparation } from "@dotfiles/opencode-anthropic-auth/fetch/exchange"
import { HANDOFF_HEADER, HOLD_STORE_RETRY_MS, sentPlacementOf } from "@dotfiles/opencode-pool/handoff"
import { UpstreamFailed } from "@dotfiles/opencode-pool/box-endpoint"
import type { BoxSigner } from "../host.ts"

/** The auth plugin's live preparation at a location (`<workspaceID>:<directory>`), none when it is not loaded there. */
export type Preparations = (location: string) => Option.Option<RequestPreparation>

/**
 * The auth plugin's process-wide share (cmd/anthropic-auth/server.ts `Shared`, under this key): every setup of it in
 * the process registers its live preparation there by location, as its own hooks read it.
 */
const SHARED = Symbol.for("dotfiles-opencode.anthropic-auth.shared.v1")
export const processPreparations: Preparations = (location) =>
  Option.flatMap(
    Option.filter(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, SHARED)?.value), (shared) =>
      Predicate.hasProperty(shared, "preparations") && shared.preparations instanceof Map),
    (shared) => Option.fromUndefinedOr<RequestPreparation>(shared.preparations.get(location)),
  )

const failedWith = (cause: unknown) => new UpstreamFailed({ reason: Match.value(cause).pipe(
  Match.when(Predicate.hasProperty("message"), (error) => String(error.message)),
  Match.orElse(String),
) })

/** The signer over the auth plugin's preparations: the process's in OpenCode, a test's own in the world. */
export const boxSigner = (preparations: Preparations): BoxSigner => ({
  send: (input) => Effect.gen(function* () {
    const auth = Option.flatMap(input.location, preparations)
    if (Option.isNone(auth)) return yield* new UpstreamFailed({ reason: "the Anthropic auth plugin is not loaded here" })
    // No login proposed: the auth plugin asks the pool to place it.
    const headers = new Headers(input.request.headers)
    headers.set(HANDOFF_HEADER, "1")
    // A box's request has no Step of its home session's: the hook keeps a hold on the event (its `refuse`), never on a Step.
    const event: Parameters<typeof pooledRequest>[1] & { readonly step: { readonly id: string } } = {
      kind: "primary", sessionID: input.sessionID, agent: "box", model: input.model, step: { id: `box:${input.sessionID}` },
      request: new Request(input.request, { headers }),
    }
    const preparation: RequestPreparation = { exchange: auth.value.exchange, confirm: input.decide }
    yield* pooledRequest(preparation.exchange, event, () => Option.some(preparation)).pipe(Effect.mapError(failedWith))
    const now = yield* Clock.currentTimeMillis
    const refused = Option.fromUndefinedOr(event.refuse)
    if (Option.isSome(refused)) return { kind: "held" as const, until: Option.getOrElse(Option.fromUndefinedOr(refused.value.until), () => now + HOLD_STORE_RETRY_MS) }
    const signed = event.request
    if (Option.isNone(sentPlacementOf(signed))) return yield* new UpstreamFailed({ reason: "the pool has no Claude login to send it on" })
    // A login refused while it waited sends nowhere (a data: URL, as the host's fetch answers it): its response hook answers 429.
    const response = yield* Match.value(new URL(signed.url).protocol).pipe(
      Match.when("data:", () => Effect.succeed(new Response(""))),
      Match.orElse(() => Effect.flatMap(Effect.promise(() => signed.clone().arrayBuffer()), (body) => input.send(signed, new Uint8Array(body), input.request.signal))),
    )
    const answered = { sessionID: input.sessionID, kind: "primary" as const, agent: "box", model: input.model, request: signed, response }
    yield* onResponse(preparation.exchange)(answered).pipe(Effect.mapError(failedWith))
    yield* input.read(answered)
    return { kind: "answered" as const, response: answered.response }
  }),
})
