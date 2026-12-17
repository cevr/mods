// A scripted pool path for the endpoint laws: one counter shared by local and box requests, a hold that can be set,
// and an upstream whose chunks arrive one by one and that records an abort. No network, no account.
import { Effect, Stream } from "effect"
import type { PoolPath, SessionID, StartedSessions } from "./box-endpoint.ts"

export interface FakePool extends PoolPath {
  /** Requests the pool admitted and sent upstream, local and box alike: the one counter. */
  readonly sent: Array<{ readonly session: SessionID; readonly path: string }>
  /** Requests whose upstream saw its signal abort. */
  readonly aborted: Array<SessionID>
  /** Chunks the upstream has emitted so far, per session. */
  readonly emitted: Map<SessionID, number>
  /** Hold every account until `until` (ms since epoch), or open the pool with undefined. */
  hold: number | undefined
}

export const CHUNKS = ["data: {\"choices\":[{\"delta\":{\"content\":\"o\"}}]}\n\n", "data: {\"choices\":[{\"delta\":{\"content\":\"k\"}}]}\n\n", "data: [DONE]\n\n"]

export const fakePool = (): FakePool => {
  const pool: FakePool = {
    sent: [],
    aborted: [],
    emitted: new Map(),
    hold: undefined,
    send: (request) =>
      Effect.sync(() => {
        if (pool.hold !== undefined) return { kind: "held" as const, until: pool.hold }
        pool.sent.push({ session: request.session, path: request.path })
        request.signal.addEventListener("abort", () => pool.aborted.push(request.session), { once: true })
        const chunks = Stream.fromIterable(CHUNKS).pipe(
          Stream.tap(() => Effect.sync(() => pool.emitted.set(request.session, (pool.emitted.get(request.session) ?? 0) + 1))),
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
