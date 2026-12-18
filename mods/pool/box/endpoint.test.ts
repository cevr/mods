// The pool endpoint's laws (mods/box/BoxEndpoint.tla states them as invariants), over a fake pool path and the
// in-memory listener.
import { describe, expect } from "bun:test"
import { Clock, Effect, Option, Stream } from "effect"
import { it } from "effect-bun-test"
import { BoxEndpoint, type BoxEndpointService, type EndpointRequest, layer } from "../box-endpoint.ts"
import { CHUNKS, fakePool, type FakePool, startedSessions } from "./endpoint.fake.ts"

const BODY = new TextEncoder().encode('{"model":"law-model","stream":true,"messages":[{"role":"user","content":"say ok"}]}')

const request = (homePort: number, authorization: Option.Option<string>, signal: AbortSignal = new AbortController().signal): EndpointRequest => ({
  homePort,
  authorization,
  path: "/chat/completions",
  body: BODY,
  signal,
})

const withEndpoint = (pool: FakePool, body: (endpoint: BoxEndpointService) => Effect.Effect<void, unknown>) =>
  Effect.provide(Effect.gen(function* () { return yield* body(yield* BoxEndpoint) }), layer(pool, startedSessions(["ses_a", "ses_b"])))

describe("pool endpoint laws", () => {
  it.effect("RefusedWithoutToken: no token or a wrong one answers 401 and forwards nothing", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        const none = yield* endpoint.serve(request(grant.homePort, Option.none()))
        expect(none).toMatchObject({ kind: "refused", status: 401, reason: "no-token" })
        const wrong = yield* endpoint.serve(request(grant.homePort, Option.some(`Bearer bxt_${"0".repeat(48)}`)))
        expect(wrong).toMatchObject({ kind: "refused", status: 401, reason: "wrong-token" })
        const raw = yield* endpoint.serve(request(grant.homePort, Option.some(grant.token)))
        expect(raw).toMatchObject({ kind: "refused", status: 401 })
        expect(pool.sent).toEqual([])
      }),
    )
  })

  it.effect("UnknownSessionRefused: a session this home did not start gets no grant, and a port no grant owns answers 401", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        const refused = yield* Effect.flip(endpoint.mint("ses_elsewhere"))
        expect(refused._tag).toBe("SessionNotStarted")
        const stray = yield* endpoint.serve(request(grant.homePort + 1, Option.some(`Bearer ${grant.token}`)))
        expect(stray).toMatchObject({ kind: "refused", status: 401, reason: "unknown-session" })
        expect(pool.sent).toEqual([])
      }),
    )
  })

  it.effect("TokenBindsToBox: a token answers only on its own box's forward, and never after the box is removed or home restarts", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const a = yield* endpoint.mint("ses_a")
        const b = yield* endpoint.mint("ses_b")
        expect(a.token).not.toBe(b.token)
        expect(a.homePort).not.toBe(b.homePort)
        expect(yield* endpoint.serve(request(b.homePort, Option.some(`Bearer ${a.token}`)))).toMatchObject({ kind: "refused", reason: "wrong-token" })
        expect(yield* endpoint.serve(request(a.homePort, Option.some(`Bearer ${a.token}`)))).toMatchObject({ kind: "stream", status: 200 })
        yield* endpoint.revoke("ses_a")
        expect(yield* endpoint.serve(request(a.homePort, Option.some(`Bearer ${a.token}`)))).toMatchObject({ kind: "refused", status: 401 })
        yield* endpoint.restart()
        expect(yield* endpoint.serve(request(b.homePort, Option.some(`Bearer ${b.token}`)))).toMatchObject({ kind: "refused", status: 401 })
        expect(pool.sent.map((each) => each.session)).toEqual(["ses_a"])
      }),
    )
  })

  it.effect("PoolCountsBoxSpend: a box request takes the pool path a local one takes: one counter; a held pool answers 429 with the hold's end", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        yield* pool.send({ session: "ses_local", path: "/chat/completions", body: BODY, signal: new AbortController().signal })
        const answer = yield* endpoint.serve(request(grant.homePort, Option.some(`Bearer ${grant.token}`)))
        expect(answer.kind).toBe("stream")
        expect(pool.sent.map((each) => each.session)).toEqual(["ses_local", "ses_a"])
        const until = (yield* Clock.currentTimeMillis) + 90_000
        pool.hold = Option.some(until)
        const held = yield* endpoint.serve(request(grant.homePort, Option.some(`Bearer ${grant.token}`))).pipe(Effect.timeout("1 second"))
        expect(held).toMatchObject({ kind: "held", status: 429, until })
        if (held.kind === "held") expect(held.retryAfterMs).toBeGreaterThan(80_000)
        expect(pool.sent).toHaveLength(2)
      }),
    )
  })

  it.effect("StreamsPassThrough: chunks reach the box as the upstream emits them; the box's abort cancels the upstream", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        const client = new AbortController()
        const answer = yield* endpoint.serve(request(grant.homePort, Option.some(`Bearer ${grant.token}`), client.signal))
        if (answer.kind !== "stream") return yield* Effect.die(new Error(`expected a stream, got ${answer.kind}`))
        const first = yield* Stream.runHead(answer.chunks)
        expect(Option.map(first, (chunk) => new TextDecoder().decode(chunk))).toEqual(Option.some(CHUNKS[0]))
        expect(pool.emitted.get("ses_a")).toBeLessThan(CHUNKS.length)
        client.abort()
        expect(pool.aborted).toEqual(["ses_a"])
      }),
    )
  })
})
