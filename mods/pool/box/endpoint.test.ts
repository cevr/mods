// The pool endpoint's laws (mods/box/BoxEndpoint.tla states them as invariants), over a fake pool path and the
// in-memory listener, for each provider served to boxes: a request in its own wire format, on its own path.
import { describe, expect } from "bun:test"
import { Clock, Effect, Option, Stream } from "effect"
import { it } from "effect-bun-test"
import { BoxEndpoint, type BoxEndpointService, type EndpointRequest, layer } from "../box-endpoint.ts"
import { chunksOf, fakePool, type FakePool, startedSessions } from "./endpoint.fake.ts"

const GO = "opencode-go"
const ANTHROPIC = "anthropic"
const OPENAI = "openai"
const SERVED = [GO, ANTHROPIC, OPENAI]

/** Each provider's request as a stock client sends it: its path below its box base URL (/v1/<provider>) and its body. */
const WIRES = [
  { provider: GO, path: "/chat/completions", body: '{"model":"law-model","stream":true,"messages":[{"role":"user","content":"say ok"}]}' },
  { provider: ANTHROPIC, path: "/messages", body: '{"model":"law-model","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"say ok"}]}' },
  { provider: OPENAI, path: "/responses", body: '{"model":"law-model","stream":true,"store":false,"input":[{"role":"user","content":[{"type":"input_text","text":"say ok"}]}]}' },
] as const

const withEndpoint = (pool: FakePool, body: (endpoint: BoxEndpointService) => Effect.Effect<void, unknown>) =>
  Effect.provide(Effect.gen(function* () { return yield* body(yield* BoxEndpoint) }), layer(pool, startedSessions(["ses_a", "ses_b"]), { providers: SERVED, defaults: [GO] }))

describe("pool endpoint laws", () => {
  for (const wire of WIRES) {
    const request = (homePort: number, authorization: Option.Option<string>, signal: AbortSignal = new AbortController().signal): EndpointRequest => ({
      homePort,
      authorization,
      path: `/${wire.provider}${wire.path}`,
      body: new TextEncoder().encode(wire.body),
      signal,
    })
    const mint = (endpoint: BoxEndpointService, session: string) => endpoint.mint(session, [wire.provider])

    describe(wire.provider, () => {
      it.effect("RefusedWithoutToken: no token or a wrong one answers 401 and forwards nothing", () => {
        const pool = fakePool()
        return withEndpoint(pool, (endpoint) =>
          Effect.gen(function* () {
            const grant = yield* mint(endpoint, "ses_a")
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
            const grant = yield* mint(endpoint, "ses_a")
            const refused = yield* Effect.flip(mint(endpoint, "ses_elsewhere"))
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
            const a = yield* mint(endpoint, "ses_a")
            const b = yield* mint(endpoint, "ses_b")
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

      it.effect("PoolCountsBoxSpend: a box request takes the pool path a local one takes, on its provider: one counter; a held pool answers 429 with the hold's end", () => {
        const pool = fakePool()
        return withEndpoint(pool, (endpoint) =>
          Effect.gen(function* () {
            const grant = yield* mint(endpoint, "ses_a")
            yield* pool.send({ session: "ses_local", path: wire.path, body: new TextEncoder().encode(wire.body), signal: new AbortController().signal, providerID: wire.provider })
            const answer = yield* endpoint.serve(request(grant.homePort, Option.some(`Bearer ${grant.token}`)))
            expect(answer.kind).toBe("stream")
            expect(pool.sent).toEqual([
              { session: "ses_local", path: wire.path, provider: wire.provider },
              { session: "ses_a", path: wire.path, provider: wire.provider },
            ])
            const until = (yield* Clock.currentTimeMillis) + 90_000
            pool.hold = Option.some(until)
            const held = yield* endpoint.serve(request(grant.homePort, Option.some(`Bearer ${grant.token}`))).pipe(Effect.timeout("1 second"))
            expect(held).toMatchObject({ kind: "held", status: 429, until })
            if (held.kind === "held") expect(held.retryAfterMs).toBeGreaterThan(80_000)
            expect(pool.sent).toHaveLength(2)
          }),
        )
      })

      it.effect("StreamsPassThrough: chunks reach the box as the upstream emits them, in its wire format; the box's abort cancels the upstream", () => {
        const pool = fakePool()
        return withEndpoint(pool, (endpoint) =>
          Effect.gen(function* () {
            const grant = yield* mint(endpoint, "ses_a")
            const client = new AbortController()
            const answer = yield* endpoint.serve(request(grant.homePort, Option.some(`Bearer ${grant.token}`), client.signal))
            if (answer.kind !== "stream") return yield* Effect.die(new Error(`expected a stream, got ${answer.kind}`))
            const first = yield* Stream.runHead(answer.chunks)
            expect(Option.map(first, (chunk) => new TextDecoder().decode(chunk))).toEqual(Option.some(chunksOf(wire.path)[0]))
            expect(pool.emitted.get("ses_a")).toBeLessThan(chunksOf(wire.path).length)
            client.abort()
            expect(pool.aborted).toEqual(["ses_a"])
          }),
        )
      })
    })
  }

  it.effect("A grant names its providers: a path that names none reaches the first; a served provider not granted is refused by name, and one not served gets no grant", () => {
    const pool = fakePool()
    return withEndpoint(pool, (endpoint) =>
      Effect.gen(function* () {
        const plain = yield* endpoint.mint("ses_a")
        expect(plain.providers).toEqual([GO])
        const auth = Option.some(`Bearer ${plain.token}`)
        const ask = (path: string): EndpointRequest => ({ homePort: plain.homePort, authorization: auth, path, body: new TextEncoder().encode("{}"), signal: new AbortController().signal })
        expect(yield* endpoint.serve(ask("/chat/completions"))).toMatchObject({ kind: "stream", status: 200 })
        expect(yield* endpoint.serve(ask("/anthropic/messages"))).toMatchObject({ kind: "not-granted", status: 403, provider: ANTHROPIC, granted: [GO] })
        expect(pool.sent).toEqual([{ session: "ses_a", path: "/chat/completions", provider: GO }])
        const both = yield* endpoint.mint("ses_b", [GO, ANTHROPIC])
        expect(both.providers).toEqual([GO, ANTHROPIC])
        const bothAuth = Option.some(`Bearer ${both.token}`)
        for (const path of ["/chat/completions", "/opencode-go/chat/completions", "/anthropic/messages"])
          expect(yield* endpoint.serve({ homePort: both.homePort, authorization: bothAuth, path, body: new TextEncoder().encode("{}"), signal: new AbortController().signal })).toMatchObject({ kind: "stream" })
        expect(pool.sent.slice(1)).toEqual([
          { session: "ses_b", path: "/chat/completions", provider: GO },
          { session: "ses_b", path: "/chat/completions", provider: GO },
          { session: "ses_b", path: "/messages", provider: ANTHROPIC },
        ])
        expect(yield* endpoint.serve({ homePort: both.homePort, authorization: bothAuth, path: "/openai/responses", body: new TextEncoder().encode("{}"), signal: new AbortController().signal })).toMatchObject({ kind: "not-granted", status: 403, provider: OPENAI, granted: [GO, ANTHROPIC] })
        expect(pool.sent).toHaveLength(4)
        const unserved = yield* Effect.flip(endpoint.mint("ses_a", [GO, "law-unserved"]))
        expect(unserved._tag).toBe("ProviderNotServed")
        expect(unserved).toMatchObject({ provider: "law-unserved" })
      }),
    )
  })
})
