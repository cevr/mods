// The pool endpoint's owed laws (mods/box/BoxEndpoint.tla states them as invariants): each runs now, fails with
// "not implemented: <Law>" because box-endpoint.ts's layer is a stub, and is green in the gate as an expected
// failure (bun's test.failing). When a law starts passing the test turns red: remove .failing then.
import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Option, Stream } from "effect"
import { BoxEndpoint, type BoxEndpointService, type EndpointRequest, layer, NotImplemented } from "./box-endpoint.ts"
import { CHUNKS, fakePool, type FakePool, startedSessions } from "./box-endpoint.fake.ts"

const owed = (law: string, description: string, body: () => Effect.Effect<void, unknown>) =>
  test.failing(`${law}: ${description}`, () =>
    Effect.runPromiseExit(body()).then((exit) =>
      Exit.match(exit, {
        onSuccess: () => undefined,
        onFailure: (cause) => {
          const error = Cause.squash(cause)
          if (error instanceof NotImplemented) throw new Error(`not implemented: ${law} (${error.what})`)
          // Any other failure is not the owed law: return so bun reports the expected failure that did not happen.
          return undefined
        },
      }),
    ),
  )

const BODY = new TextEncoder().encode(JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, messages: [{ role: "user", content: "say ok" }] }))

const request = (homePort: number, authorization: string | undefined, signal: AbortSignal = new AbortController().signal): EndpointRequest => ({
  homePort,
  authorization,
  path: "/chat/completions",
  body: BODY,
  signal,
})

const withEndpoint = (pool: FakePool, body: (endpoint: BoxEndpointService) => Effect.Effect<void, unknown>) =>
  Effect.provide(Effect.gen(function* () { return yield* body(yield* BoxEndpoint) }), layer(pool, startedSessions(["ses_a", "ses_b"])))

describe("pool endpoint laws", () => {
  owed("RefusedWithoutToken", "no token or a wrong one answers 401 and forwards nothing", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        const none = yield* endpoint.serve(request(grant.homePort, undefined))
        expect(none).toMatchObject({ kind: "refused", status: 401, reason: "no-token" })
        const wrong = yield* endpoint.serve(request(grant.homePort, `Bearer bxt_${"0".repeat(48)}`))
        expect(wrong).toMatchObject({ kind: "refused", status: 401, reason: "wrong-token" })
        const raw = yield* endpoint.serve(request(grant.homePort, grant.token))
        expect(raw).toMatchObject({ kind: "refused", status: 401 })
        expect(pool.sent).toEqual([])
      }),
    )
  })

  owed("UnknownSessionRefused", "a session this home did not start gets no grant, and a port no grant owns answers 401", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        const refused = yield* Effect.flip(endpoint.mint("ses_elsewhere"))
        expect(refused._tag).toBe("SessionNotStarted")
        const stray = yield* endpoint.serve(request(grant.homePort + 1, `Bearer ${grant.token}`))
        expect(stray).toMatchObject({ kind: "refused", status: 401, reason: "unknown-session" })
        expect(pool.sent).toEqual([])
      }),
    )
  })

  owed("TokenBindsToBox", "a token answers only on its own box's forward, and never after the box is removed or home restarts", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const a = yield* endpoint.mint("ses_a")
        const b = yield* endpoint.mint("ses_b")
        expect(a.token).not.toBe(b.token)
        expect(a.homePort).not.toBe(b.homePort)
        expect(yield* endpoint.serve(request(b.homePort, `Bearer ${a.token}`))).toMatchObject({ kind: "refused", reason: "wrong-token" })
        expect(yield* endpoint.serve(request(a.homePort, `Bearer ${a.token}`))).toMatchObject({ kind: "stream", status: 200 })
        yield* endpoint.revoke("ses_a")
        expect(yield* endpoint.serve(request(a.homePort, `Bearer ${a.token}`))).toMatchObject({ kind: "refused", status: 401 })
        yield* endpoint.restart()
        expect(yield* endpoint.serve(request(b.homePort, `Bearer ${b.token}`))).toMatchObject({ kind: "refused", status: 401 })
        expect(pool.sent.map((each) => each.session)).toEqual(["ses_a"])
      }),
    )
  })

  owed("PoolCountsBoxSpend", "a box request takes the pool path a local one takes: one counter; a held pool answers 429 with the hold's end", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        yield* pool.send({ session: "ses_local", path: "/chat/completions", body: BODY, signal: new AbortController().signal })
        const answer = yield* endpoint.serve(request(grant.homePort, `Bearer ${grant.token}`))
        expect(answer.kind).toBe("stream")
        expect(pool.sent.map((each) => each.session)).toEqual(["ses_local", "ses_a"])
        const until = Date.now() + 90_000
        pool.hold = until
        const held = yield* endpoint.serve(request(grant.homePort, `Bearer ${grant.token}`)).pipe(Effect.timeout("1 second"))
        expect(held).toMatchObject({ kind: "held", status: 429, until })
        if (held.kind === "held") expect(held.retryAfterMs).toBeGreaterThan(80_000)
        expect(pool.sent).toHaveLength(2)
      }),
    )
  })

  owed("StreamsPassThrough", "chunks reach the box as the upstream emits them; the box's abort cancels the upstream", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const grant = yield* endpoint.mint("ses_a")
        const client = new AbortController()
        const answer = yield* endpoint.serve(request(grant.homePort, `Bearer ${grant.token}`, client.signal))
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
