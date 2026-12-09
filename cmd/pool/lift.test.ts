import { describe, expect, it } from "effect-bun-test"
import { Effect, FileSystem, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Args, argsOf, run } from "./lift.ts"

const REGISTRATION = "/scratch/state/opencode/service.json"
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** The server: registered at REGISTRATION (or not), each ask's url recorded, every answer `{ output }`. */
const server = (output: Schema.Json, registered = true) => {
  const asked: Array<string> = []
  // Unregistered: the no-op file system, whose every read fails.
  const files = FileSystem.layerNoop(Option.match(Option.liftPredicate(registered, (yes) => yes), {
    onNone: () => ({}),
    onSome: () => ({ readFileString: () => Effect.succeed(encode({ url: "http://127.0.0.1:9", password: "scratch" })) }),
  }))
  const client = HttpClient.make((request) => Effect.sync(() => {
    asked.push(request.url)
    return HttpClientResponse.fromWeb(request, new Response(encode({ output })))
  }))
  return { asked, layer: Layer.mergeAll(files, Layer.succeed(HttpClient.HttpClient, client)) }
}

const lifting = server({ lifted: [{ pool: "go", account: "every login", model: "m", kind: "region", until: 0, learned: 0 }], refused: [] })
const refusing = server({ lifted: [], refused: [{ pool: "anthropic", account: "acct:0123456789ab", reason: "it is a sign-in hold" }] })
const listing = server({ holds: [] })
const unregistered = server({ holds: [] }, false)

describe("bun cmd/pool/lift.ts", () => {
  it.effect("reads --list, a login's lift, a model's on a login, and a model's on every login; nothing else", () => Effect.sync(() => {
    expect(argsOf(["--list"])).toEqual(Option.some(Args.cases.List.make({})))
    expect(argsOf(["anthropic", "acct:0123456789ab"])).toEqual(Option.some(Args.cases.Lift.make({ pool: "anthropic", account: "acct:0123456789ab" })))
    expect(argsOf(["anthropic", "acct:0123456789ab", "m"])).toEqual(Option.some(Args.cases.Lift.make({ pool: "anthropic", account: "acct:0123456789ab", model: "m" })))
    expect(argsOf(["anthropic", "--model", "m"])).toEqual(Option.some(Args.cases.Lift.make({ pool: "anthropic", model: "m" })))
    for (const line of [[], ["anthropic"], ["anthropic", "someone@example.com"], ["anthropic", "--model"], ["--list", "x"], ["anthropic", "acct:x", "m", "n"], ["anthropic", "acct:x", "--m"]])
      expect(argsOf(line)).toEqual(Option.none())
  }))

  it.effect("a lift asks the running server's pool hand and says what it lifted, and that the login is not trusted", () =>
    run(Args.cases.Lift.make({ pool: "anthropic", model: "m" }), REGISTRATION).pipe(
      Effect.map((said) => {
        expect(lifting.asked).toEqual(["http://127.0.0.1:9/api/rpc/dotfiles-opencode.pool-hand/lift"])
        expect(said.code).toBe(0)
        expect(said.lines.map((text) => [text.startsWith("lifted: go every login m region (unavailable from this host on every login, learned 1970-01-01T00:00:00.000Z)"), text.endsWith("not trusted: the next refusal or reading holds it again")])).toEqual([[true, true]])
      }),
      Effect.provide(lifting.layer),
    ))

  it.effect("a hold not lifted is said with why, exit 1", () =>
    run(Args.cases.Lift.make({ pool: "anthropic", account: "acct:0123456789ab" }), REGISTRATION).pipe(
      Effect.map((said) => expect(said).toEqual({ lines: ["not lifted: anthropic acct:0123456789ab: it is a sign-in hold"], code: 1 })),
      Effect.provide(refusing.layer),
    ))

  it.effect("--list with no hold says so", () =>
    run(Args.cases.List.make({}), REGISTRATION).pipe(
      Effect.map((said) => expect(said).toEqual({ lines: ["no holds"], code: 0 })),
      Effect.provide(listing.layer),
    ))

  it.effect("no registered server: nothing is asked, exit 1", () =>
    run(Args.cases.List.make({}), REGISTRATION).pipe(
      Effect.map((said) => expect([said.code, unregistered.asked]).toEqual([1, []])),
      Effect.provide(unregistered.layer),
    ))
})
