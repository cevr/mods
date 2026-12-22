// The box endpoint command's line: what it takes and refuses (the server's side is the box endpoint's laws),
// and the home listener a grant's port opens on.
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Option, Scope, Stream } from "effect"
import { it } from "effect-bun-test"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { Args, argsOf } from "./box-endpoint.ts"
import { boxTokenOf, bunListener } from "./box-endpoint/listen.ts"

describe("cmd/pool/box-endpoint.ts", () => {
  test("open, close and list read; a grant names its providers; anything else is a usage error", () => {
    expect(argsOf(["open", "row-1", "--session", "ses_a"])).toEqual(Option.some(Args.cases.Open.make({ box: "row-1", session: "ses_a" })))
    expect(argsOf(["open", "row-1", "--session", "ses_a", "--provider", "opencode-go"])).toEqual(
      Option.some(Args.cases.Open.make({ box: "row-1", session: "ses_a", providers: ["opencode-go"] })),
    )
    expect(argsOf(["open", "row-1", "--session", "ses_a", "--providers", "opencode-go,anthropic"])).toEqual(
      Option.some(Args.cases.Open.make({ box: "row-1", session: "ses_a", providers: ["opencode-go", "anthropic"] })),
    )
    expect(argsOf(["close", "row-1"])).toEqual(Option.some(Args.cases.Close.make({ box: "row-1" })))
    expect(argsOf(["list"])).toEqual(Option.some(Args.cases.List.make({})))
    for (const line of [[], ["open", "row-1"], ["open", "--session", "ses_a"], ["open", "row-1", "--session", "ses_a", "--providers", ","], ["open", "row-1", "--session", "ses_a", "--provider", "a", "--providers", "b"], ["close"], ["close", "a", "b"], ["list", "x"], ["lift"]])
      expect(argsOf(line)).toEqual(Option.none())
  })

  test("the box token rides each wire's own key header: Authorization Bearer, else Anthropic's x-api-key", () => {
    expect(boxTokenOf({ authorization: "Bearer bxt_a" })).toEqual(Option.some("Bearer bxt_a"))
    expect(boxTokenOf({ "x-api-key": "bxt_b" })).toEqual(Option.some("Bearer bxt_b"))
    expect(boxTokenOf({ authorization: "Bearer bxt_a", "x-api-key": "bxt_b" })).toEqual(Option.some("Bearer bxt_a"))
    expect(boxTokenOf({})).toEqual(Option.none())
  })
})

describe("the home listener of a grant (cmd/pool/box-endpoint/listen.ts)", () => {
  const post = (port: number, path: string) =>
    HttpClient.HttpClient.use((client) => client.execute(HttpClientRequest.post(`http://127.0.0.1:${port}${path}`).pipe(HttpClientRequest.bearerToken("bxt_a"), HttpClientRequest.bodyText("ask"))))

  it.live("it answers /v1 alone, as the endpoint does, and its port closes with its scope", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const { port } = yield* bunListener.open((request) =>
        Effect.succeed({
          kind: "stream",
          status: 201,
          chunks: Stream.make(request.path, " ", String(request.homePort), " ", Option.getOrElse(request.authorization, () => "none"), " ", new TextDecoder().decode(request.body)).pipe(Stream.encodeText),
        })).pipe(Scope.provide(scope))
      const answered = yield* post(port, "/v1/messages")
      expect(answered.status).toBe(201)
      expect(yield* answered.text).toBe(`/messages ${port} Bearer bxt_a ask`)
      expect((yield* post(port, "/other")).status).toBe(404)
      yield* Scope.close(scope, Exit.void)
      expect(Exit.isFailure(yield* Effect.exit(post(port, "/v1/messages")))).toBe(true)
    }).pipe(Effect.provide(FetchHttpClient.layer)))

  for (const when of ["before the answer", "in the stream"] as const)
    it.live(`a box that goes away ${when} aborts its upstream request`, () =>
      Effect.scoped(Effect.gen(function* () {
        const asked = yield* Deferred.make<void>()
        const aborted = yield* Deferred.make<void>()
        const { port } = yield* bunListener.open((request) =>
          Effect.gen(function* () {
            request.signal.addEventListener("abort", () => Deferred.doneUnsafe(aborted, Effect.void))
            if (when === "before the answer") {
              yield* Deferred.succeed(asked, void 0)
              return yield* Effect.never
            }
            return { kind: "stream" as const, status: 200, chunks: Stream.concat(Stream.make(new Uint8Array([1])), Stream.never) }
          }))
        const read = post(port, "/v1/messages").pipe(Effect.flatMap((answer) => Stream.runForEach(answer.stream, () => Deferred.succeed(asked, void 0))))
        const box = yield* Effect.forkChild(read)
        yield* Deferred.await(asked)
        yield* Fiber.interrupt(box)
        yield* Deferred.await(aborted)
      })).pipe(Effect.provide(FetchHttpClient.layer)))
})
