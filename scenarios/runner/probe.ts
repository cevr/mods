// `bun scenarios/runner/probe.ts <url>` (authorization in PROBE_AUTH): the worst-wait probe in a process of its own.
// It sends a cheap GET the moment the last one answered, never on a timer, until its stdin closes, then prints
// `{"slowestMs":…,"count":…}`. Apart from the runner, whose event loop serves every scenario at once, the answers it
// times are the server's alone (kit.ts `worstWait`).
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Config, Console, Effect, Layer, Ref, Schema, Stdio, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"

const Answer = Schema.fromJsonString(Schema.Struct({ slowestMs: Schema.Number, count: Schema.Number }))

const probe = Effect.gen(function* () {
  const url = yield* Config.String("PROBE_URL")
  const auth = yield* Config.String("PROBE_AUTH")
  const directory = yield* Config.String("PROBE_DIRECTORY")
  const client = yield* HttpClient.HttpClient
  const stdio = yield* Stdio.Stdio
  const slowest = yield* Ref.make(0)
  const count = yield* Ref.make(0)
  const ask = HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders({ authorization: auth, "x-opencode-directory": encodeURIComponent(directory) }))
  const once = Effect.gen(function* () {
    const from = yield* Clock.currentTimeMillis
    yield* client.execute(ask).pipe(Effect.flatMap((response) => response.text), Effect.ignore)
    const took = (yield* Clock.currentTimeMillis) - from
    yield* Ref.update(slowest, (most) => Math.max(most, took))
    yield* Ref.update(count, (n) => n + 1)
  })
  // Asking stops when stdin ends: the runner closes it once the watched step is over.
  yield* Effect.raceFirst(Stream.runDrain(stdio.stdin), Effect.forever(once).pipe(Effect.andThen(Effect.never)))
  yield* Console.log(Schema.encodeSync(Answer)({ slowestMs: yield* Ref.get(slowest), count: yield* Ref.get(count) }))
})

if (import.meta.main) BunRuntime.runMain(probe.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))))
