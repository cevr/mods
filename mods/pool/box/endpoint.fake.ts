// A scripted pool path for the endpoint laws: one counter shared by local and box requests, a hold that can be set,
// and an upstream whose chunks arrive one by one and that records an abort. No network, no account.
import { Effect, Match, Option, Stream } from "effect"
import type { PoolPath, SessionID, StartedSessions } from "../box-endpoint.ts"

export interface FakePool extends PoolPath {
  /** Requests the pool admitted and sent upstream, local and box alike: the one counter, with the provider each went to. */
  readonly sent: Array<{ readonly session: SessionID; readonly path: string; readonly provider: string }>
  /** Requests whose upstream saw its signal abort. */
  readonly aborted: Array<SessionID>
  /** Chunks the upstream has emitted so far, per session. */
  readonly emitted: Map<SessionID, number>
  /** Hold every account until the given end (ms since epoch); none opens the pool. */
  hold: Option.Option<number>
}

/** A chat completions stream. */
export const CHUNKS = ["data: {\"choices\":[{\"delta\":{\"content\":\"o\"}}]}\n\n", "data: {\"choices\":[{\"delta\":{\"content\":\"k\"}}]}\n\n", "data: [DONE]\n\n"]

/** A messages stream: its server-sent events. */
export const MESSAGE_CHUNKS = [
  "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_law\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"model\":\"law-model\",\"usage\":{\"input_tokens\":3,\"output_tokens\":0}}}\n\n",
  "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\n",
  "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
]

/** A Responses stream: its server-sent events. */
export const RESPONSE_CHUNKS = [
  "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_law\",\"status\":\"in_progress\"}}\n\n",
  "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_law\",\"delta\":\"ok\"}\n\n",
  "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_law\",\"status\":\"completed\",\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n",
]

/** The chunks the fake upstream streams for a request on `path`, in that wire's own format. */
export const chunksOf = (path: string): ReadonlyArray<string> =>
  Match.value(path).pipe(
    Match.when((each) => each.endsWith("/messages"), () => MESSAGE_CHUNKS),
    Match.when((each) => each.endsWith("/responses"), () => RESPONSE_CHUNKS),
    Match.orElse(() => CHUNKS),
  )

export const fakePool = (): FakePool => {
  const pool: FakePool = {
    sent: [],
    aborted: [],
    emitted: new Map(),
    hold: Option.none(),
    send: (request) =>
      Effect.sync(() => {
        if (Option.isSome(pool.hold)) return { kind: "held" as const, until: pool.hold.value }
        const provider = Option.getOrElse(Option.fromUndefinedOr(request.providerID), () => "")
        pool.sent.push({ session: request.session, path: request.path, provider })
        request.signal.addEventListener("abort", () => pool.aborted.push(request.session), { once: true })
        const chunks = Stream.fromIterable(chunksOf(request.path)).pipe(
          Stream.tap(() => Effect.sync(() => pool.emitted.set(request.session, Option.getOrElse(Option.fromUndefinedOr(pool.emitted.get(request.session)), () => 0) + 1))),
          Stream.map((text) => new TextEncoder().encode(text)),
        )
        return { kind: "sent" as const, status: 200, chunks }
      }),
  }
  return pool
}

export const startedSessions = (sessions: ReadonlyArray<SessionID>): StartedSessions => ({
  has: (session) => Effect.succeed(sessions.includes(session)),
})
