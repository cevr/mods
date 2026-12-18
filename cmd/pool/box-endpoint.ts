/**
 * `bun cmd/pool/box-endpoint.ts`: give an instabox box the home pool, on the running server (the one its
 * `service.json` registers, as cmd/pool/lift.ts reaches it), over the pool's hand protocol (`POOL_HAND`). The box then
 * makes ordinary provider requests to http://127.0.0.1:<boxPort>/v1 inside it (each other granted provider below it at
 * /v1/<provider>), each in its provider's own wire format, answered by this host's pool: every account, paced,
 * counted, held; its only credential is a token file only this grant answers to.
 *
 *   bun cmd/pool/box-endpoint.ts open <box> --session <id> [--providers <id>,<id>...]   (default: the providers whose side says so)
 *   bun cmd/pool/box-endpoint.ts close <box>
 *   bun cmd/pool/box-endpoint.ts list
 *
 * Prints the server's answer as JSON: the ports, the token file and provider config in the box, the provider id to pass
 * to `opencode run` for each granted provider, and the run line. `--provider <id>` grants one. Never a token. Exit 0 when the server did it, 1 when it refused or could not be
 * reached, 2 on a usage error. Runs on any home host (Linux too): the server does the work.
 */
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, Effect, FileSystem, Layer, Match, Option, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { POOL_HAND } from "@dotfiles/opencode-pool/status"
import { serviceFile } from "./lift.ts"

export const USAGE = "usage: bun cmd/pool/box-endpoint.ts open <box> --session <id> [--providers <id>,<id>... | --provider <id>] | close <box> | list"

export const Args = Schema.TaggedUnion({
  Open: { box: Schema.String, session: Schema.String, providers: Schema.optionalKey(Schema.Array(Schema.String)) },
  Close: { box: Schema.String },
  List: {},
})
export type Args = typeof Args.Type

const flagValue = (line: ReadonlyArray<string>, name: string): Option.Option<string> =>
  Option.flatMap(Arr.findFirstIndex(line, (each) => each === name), (index) => Arr.get(line, index + 1))

/** The command line read, or none when it is not one the command takes. */
export const argsOf = (line: ReadonlyArray<string>): Option.Option<Args> => {
  const verb = Arr.get(line, 0)
  const box = Option.filter(Arr.get(line, 1), (text) => !text.startsWith("-"))
  return Match.value(Option.getOrElse(verb, () => "")).pipe(
    Match.when("list", () => Option.liftPredicate(Args.cases.List.make({}), () => line.length === 1)),
    Match.when("close", () => Option.map(Option.filter(box, () => line.length === 2), (name) => Args.cases.Close.make({ box: name }))),
    Match.when("open", () => {
      const session = flagValue(line, "--session")
      const one = Option.map(flagValue(line, "--provider"), (id) => [id])
      const many = Option.map(flagValue(line, "--providers"), (list) => list.split(",").filter((id) => id !== ""))
      const providers = Option.orElse(one, () => many)
      const expected = 4 + 2 * [one, many].filter(Option.isSome).length
      if (Option.isNone(box) || Option.isNone(session) || line.length !== expected || (Option.isSome(one) && Option.isSome(many))) return Option.none()
      if (Option.exists(providers, (list) => list.length === 0)) return Option.none()
      return Option.some(Args.cases.Open.make({ box: box.value, session: session.value, ...Option.match(providers, { onNone: () => ({}), onSome: (list) => ({ providers: list }) }) }))
    }),
    Match.orElse(() => Option.none()),
  )
}

const Answer = Schema.fromJsonString(Schema.Struct({ output: Schema.Struct({ ok: Schema.Boolean }) }))
const Registration = Schema.fromJsonString(Schema.Struct({ url: Schema.String, password: Schema.String }))

export interface Said {
  readonly text: string
  readonly code: number
}

/** The command against the server `registration` names: what it prints (the answer's output as JSON), and its exit code. */
export const run = Effect.fn("boxEndpoint.run")(function* (args: Args, registration: string) {
  const fs = yield* FileSystem.FileSystem
  const client = yield* HttpClient.HttpClient
  const said = (why: string): Said => ({ text: `box-endpoint: ${why}`, code: 1 })
  const found = Option.flatMap(yield* Effect.option(fs.readFileString(registration)), Schema.decodeUnknownOption(Registration))
  if (Option.isNone(found)) return said(`no running server is registered in ${registration}`)
  const [method, input] = Args.match(args, {
    Open: (open) => ["boxOpen", { box: open.box, session: open.session, ...Option.match(Option.fromUndefinedOr(open.providers), { onNone: () => ({}), onSome: (providers) => ({ providers }) }) }] as const,
    Close: (close) => ["boxClose", { box: close.box }] as const,
    List: () => ["boxList", {}] as const,
  })
  const request = HttpClientRequest.post(`/api/rpc/${POOL_HAND.id}/${method}`).pipe(
    HttpClientRequest.prependUrl(found.value.url),
    (made) => HttpClientRequest.basicAuth(made, "opencode", Redacted.make(found.value.password)),
    HttpClientRequest.bodyJsonUnsafe({ input }),
  )
  return yield* client.execute(request).pipe(
    Effect.flatMap((response) => Effect.map(response.text, (body): Said => Option.match(Schema.decodeUnknownOption(Answer)(body), {
      onNone: () => said(`the server answered ${response.status}`),
      onSome: (answer) => ({
        text: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ output: Schema.Unknown })))(body).output),
        code: Match.value(answer.output.ok).pipe(Match.when(true, () => 0), Match.orElse(() => 1)),
      }),
    }))),
    Effect.timeoutOrElse({ duration: "90 seconds", orElse: () => Effect.succeed(said("the server did not answer within 90 s")) }),
    Effect.catch(() => Effect.succeed(said("the server did not answer"))),
  )
})

if (import.meta.main)
  Effect.runFork(
    Effect.gen(function* () {
      const parsed = argsOf(Bun.argv.slice(2))
      if (Option.isNone(parsed)) {
        yield* Console.error(USAGE)
        return yield* Effect.sync(() => void (process.exitCode = 2))
      }
      const answer = yield* run(parsed.value, serviceFile())
      yield* Console.log(answer.text)
      yield* Effect.sync(() => void (process.exitCode = answer.code))
    }).pipe(Effect.provide(Layer.mergeAll(FetchHttpClient.layer, BunServices.layer))),
  )
