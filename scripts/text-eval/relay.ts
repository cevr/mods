// The recorder between OpenCode and the model: it passes every request on to the upstream and its answer back as it
// streams, keeps the first request that offers tools (its system text and its tools, the always-loaded text of the
// session), counts the turns (requests that offer tools) and refuses every turn past the cap, and every request past
// a lent login's lease (lend.ts). It listens at the upstream's own path (`/v1` for `https://api.anthropic.com/v1`),
// so a client that keeps a request's path and moves only its origin (the Anthropic auth plugin's `ANTHROPIC_BASE_URL`)
// reaches the upstream through it unchanged.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Array as Arr, Clock, Context, Effect, FileSystem, Layer, Match, Option, Path, Ref, Schema } from "effect"
import { Headers, HttpBody, HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { LEND_AGAIN } from "./lend.ts"

/** The path the relay's base URL gets: the upstream's own, without its trailing slash (`""` for an upstream at its origin); a request goes on to the upstream's origin with its path as it came. */
export const prefixOf = (upstream: string): string => new URL(upstream).pathname.replace(/\/+$/, "")

const Part = Schema.Struct({ text: Schema.optional(Schema.String) })
const Content = Schema.Union([Schema.String, Schema.Array(Part)])
const Message = Schema.Struct({ role: Schema.optional(Schema.String), content: Schema.optional(Content) })
/** The fields of a model request that carry its system text and its tools: OpenAI's chat and responses, Anthropic's messages. */
const Request = Schema.Struct({
  system: Schema.optional(Content),
  instructions: Schema.optional(Schema.String),
  messages: Schema.optional(Schema.Array(Message)),
  input: Schema.optional(Schema.Union([Schema.String, Schema.Array(Message)])),
  tools: Schema.optional(Schema.Array(Schema.Json)),
})
type Request = typeof Request.Type
/** The request's fields one by one, each message alone: a field or a message of another shape (a tool call's empty content) is left out, never the whole request. */
const Fields = Schema.Struct({
  system: Schema.optional(Schema.Json),
  instructions: Schema.optional(Schema.Json),
  messages: Schema.optional(Schema.Array(Schema.Json)),
  input: Schema.optional(Schema.Json),
  tools: Schema.optional(Schema.Json),
})
const decodeFields = Schema.decodeUnknownOption(Schema.fromJsonString(Fields))
const field = <A>(schema: Schema.Codec<A, unknown>, value: Option.Option<typeof Schema.Json.Type>): Option.Option<A> => Option.flatMap(value, Schema.decodeUnknownOption(schema))
const decodeRequest = (body: string): Option.Option<Request> =>
  Option.map(decodeFields(body), (fields): Request => ({
    system: Option.getOrUndefined(field(Content, Option.fromUndefinedOr(fields.system))),
    instructions: Option.getOrUndefined(field(Schema.String, Option.fromUndefinedOr(fields.instructions))),
    messages: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(fields.messages), (messages) => Arr.getSomes(messages.map((message) => field(Message, Option.some(message)))))),
    input: Option.getOrUndefined(Option.orElse(field(Schema.String, Option.fromUndefinedOr(fields.input)), () => Option.map(field(Schema.Array(Schema.Json), Option.fromUndefinedOr(fields.input)), (messages) => Arr.getSomes(messages.map((message) => field(Message, Option.some(message))))))),
    tools: Option.getOrUndefined(field(Schema.Array(Schema.Json), Option.fromUndefinedOr(fields.tools))),
  }))
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

const contentText = (content: typeof Content.Type): string =>
  Match.value(content).pipe(
    Match.when(Schema.is(Schema.String), (text) => text),
    Match.orElse((parts) => parts.map((part) => Option.getOrElse(Option.fromUndefinedOr(part.text), () => "")).join("\n")),
  )

const systemMessages = (messages: ReadonlyArray<typeof Message.Type>): ReadonlyArray<string> =>
  messages.flatMap((message) => Arr.filter([message], () => message.role === "system" || message.role === "developer")).flatMap((message) => Option.toArray(Option.map(Option.fromUndefinedOr(message.content), contentText)))

/** A request's system text, whatever API shape carries it. */
export const systemText = (request: Request): string =>
  [
    ...Option.toArray(Option.map(Option.fromUndefinedOr(request.system), contentText)),
    ...Option.toArray(Option.fromUndefinedOr(request.instructions)),
    ...systemMessages(Option.getOrElse(Option.fromUndefinedOr(request.messages), () => [])),
    ...Option.match(Option.fromUndefinedOr(request.input), { onNone: () => [], onSome: (input) => Match.value(input).pipe(Match.when(Schema.is(Schema.String), () => []), Match.orElse((messages) => systemMessages(messages))) }),
  ].join("\n")

/** Whether a request offers tools: an agent's turn, not a title or a summary. */
const offersTools = (request: Request): boolean => Option.getOrElse(Option.fromUndefinedOr(request.tools), () => []).length > 0

/** What the relay saw: every request, the turns among them, and whether it refused one past the cap. */
export interface Seen {
  readonly requests: number
  readonly turns: number
  readonly capped: boolean
}

/** The headers a hop passes on: none that names the hop itself or a body the fetch already decoded. */
const HOP = new Set(["host", "connection", "content-length", "content-encoding", "transfer-encoding", "keep-alive", "accept-encoding"])
const passed = (headers: Headers.Headers): Headers.Headers => Headers.fromInput(Object.entries(headers).filter(([name]) => !HOP.has(name.toLowerCase())))

/** One request through the relay. */
const relayed = (upstream: string, dir: string, cap: number, until: Option.Option<number>, seen: Ref.Ref<Seen>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const client = yield* HttpClient.HttpClient
    const at = yield* Clock.currentTimeMillis
    const request = yield* HttpServerRequest.HttpServerRequest
    const body = yield* request.text
    const ended = Option.exists(until, (end) => end <= at)
    const parsed = decodeRequest(body)
    const turn = Option.exists(parsed, offersTools)
    const now = yield* Ref.updateAndGet(seen, (was) => ({ ...was, requests: was.requests + 1, turns: was.turns + Number(turn) }))
    yield* fs.writeFileString(path.join(dir, "requests.jsonl"), `${encodeJson({ n: now.requests, bytes: body.length, turn })}\n`, { flag: "a" })
    const first = turn && now.turns === 1
    yield* Effect.when(
      Effect.all([fs.writeFileString(path.join(dir, "first-request.json"), body), fs.writeFileString(path.join(dir, "system.txt"), Option.getOrElse(Option.map(parsed, systemText), () => ""))], { concurrency: 2 }),
      Effect.succeed(first),
    )
    if (ended) return yield* HttpServerResponse.json({ type: "error", error: { type: "authentication_error", message: LEND_AGAIN } }, { status: 401 })
    if (turn && now.turns > cap) {
      yield* Ref.update(seen, (was) => ({ ...was, capped: true }))
      return yield* HttpServerResponse.json({ error: { type: "invalid_request_error", message: `turn cap reached: ${cap} turns` } }, { status: 400 })
    }
    const target = `${new URL(upstream).origin}${request.url}`
    const contentType = Option.getOrElse(Option.fromUndefinedOr(request.headers["content-type"]), () => "application/json")
    const answer = yield* client.execute(
      Match.value(request.method).pipe(
        Match.when("GET", () => HttpClientRequest.get(target, { headers: passed(request.headers) })),
        Match.orElse(() => HttpClientRequest.post(target, { headers: passed(request.headers), body: HttpBody.text(body, contentType) })),
      ),
    )
    return HttpServerResponse.stream(answer.stream, { status: answer.status, headers: passed(answer.headers) })
  }).pipe(Effect.orDie)

/** The relay on a free loopback port in the caller's scope: its base URL, its origin and what it saw. Past `until` (a lent login's lease) it refuses every request: lend again. */
export const startRelay = Effect.fn("textEval.startRelay")(function* (upstream: string, dir: string, cap: number, until: Option.Option<number>) {
  const seen = yield* Ref.make<Seen>({ requests: 0, turns: 0, capped: false })
  const services = yield* Layer.build(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))
  const client = yield* HttpClient.HttpClient
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* HttpServer.serveEffect(
    relayed(upstream, dir, cap, until, seen).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    ),
  ).pipe(Effect.provideContext(services))
  const port = Number(HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address).split(":").at(-1))
  const origin = `http://127.0.0.1:${port}`
  return { url: `${origin}${prefixOf(upstream)}`, origin, seen: Ref.get(seen) }
})
