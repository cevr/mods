// The client laws' real run: real OpenCode (the fork's embedded host, booted
// by sim-tui/law-server.ts `real`) on a scripted model on a loopback port,
// every law of sim-tui/client-laws.ts run on it over the host's own fetch, and
// each law's outcome written to `<base>/result.json`. tests/client-laws.test.ts
// starts it in a child process whose HOME and XDG dirs are a scratch dir, with
// `SIM_REAL_BASE` and `SIM_REAL_FORK`.
//
// The model answers as the double's scripted one in sim-tui/client-laws.test.ts:
// a prompt containing `stall` streams `Working on it` and holds until the run is
// cut; `spawn` calls the subagent tool once (a background worker on the
// `general` agent, whose brief thinks and holds) and then answers `Started.`;
// `shell` calls the shell tool once, on `printf 'ok\n'`, and then answers `Started.`;
// `in parts` streams a text, a thought, the shell call, a thought and a text, and then
// answers `Started.`; a title request answers a title; anything else answers `Done.`.
// It speaks Anthropic Messages, whose stream names each block, so a message holds
// more than one text and one thought.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import { Array as Arr, Boolean as Bool, Config, Effect, FileSystem, Match, Option, Path, Predicate, Schema, Stream } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { real } from "../../sim-tui/law-server.ts"

const BRIEF = "Worker brief."
/** The command the shell law runs, in the laws' scratch directory. */
const SHELL = "printf 'ok\\n'"
const MODEL = { providerID: "sim", id: "sim-model" }

const Content = Schema.Union([Schema.String, Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }))])
type Content = typeof Content.Type
const MessagesRequest = Schema.Struct({
  model: Schema.optional(Schema.String),
  system: Schema.optional(Content),
  messages: Schema.optional(Schema.Array(Schema.Struct({ role: Schema.String, content: Content }))),
})
type MessagesRequest = typeof MessagesRequest.Type
const Json = Schema.fromJsonString(Schema.Unknown)
const toJson = Schema.encodeSync(Json)
const Outcomes = Schema.fromJsonString(Schema.Struct({ outcomes: Schema.Array(Schema.Struct({ name: Schema.String, failures: Schema.Array(Schema.String) })) }))
const toOutcomes = Schema.encodeSync(Outcomes)

/** A message's text: its string, or its blocks' texts. */
const textOf = (content: Content = ""): string => {
  if (Predicate.isString(content)) return content
  return content.map((block) => block.text ?? "").join("")
}

/** A block of an answer: a text, a thought, or a call. */
type Block =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly thinking: string }
  | { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: { readonly [key: string]: string } }
const say = (text: string): Block => ({ type: "text", text })
const think = (thinking: string): Block => ({ type: "thinking", thinking })
const shell = (id: string): Block => ({ type: "tool_use", id, name: "shell", input: { command: SHELL } })

/** An answer: its blocks, in order, and whether it then holds, never ending. */
interface Answer {
  readonly blocks: ReadonlyArray<Block>
  readonly holds: boolean
}
const whole = (...blocks: ReadonlyArray<Block>): Answer => ({ blocks, holds: false })

/** What the model does for a request: a title, a held stream, a call, a message of many parts, or a short answer. */
const answerOf = (request: MessagesRequest): Answer => {
  const messages = request.messages ?? []
  if (textOf(request.system).includes("You name conversations")) return whole(say("Law session"))
  const last = messages.at(-1)?.content ?? ""
  if (!Predicate.isString(last) && last.some((block) => block.type === "tool_result")) return whole(say("Started."))
  const user = textOf(messages.filter((message) => message.role === "user").at(-1)?.content)
  if (user.includes(BRIEF)) return { blocks: [say("Looking.")], holds: true }
  if (user.includes("stall")) return { blocks: [say("Working on it")], holds: true }
  if (user.includes("spawn")) return whole({ type: "tool_use", id: "call_worker", name: "subagent", input: { agent: "general", description: "Check the parser", prompt: BRIEF } })
  if (user.includes("in parts")) return whole(say("Looking."), think("A first thought."), shell("call_parts"), think("A second thought."), say("Both done."))
  if (user.includes("shell")) return whole(shell("call_shell"))
  return whole(say("Done."))
}

/** A block as the stream opens it, and the piece that fills it. */
const openingOf = (block: Block) =>
  Match.value(block).pipe(
    Match.discriminatorsExhaustive("type")({
      text: ({ text }) => ({ start: { type: "text", text: "" }, delta: { type: "text_delta", text } }),
      thinking: ({ thinking }) => ({ start: { type: "thinking", thinking: "", signature: "law" }, delta: { type: "thinking_delta", thinking } }),
      tool_use: ({ id, name, input }) => ({ start: { type: "tool_use", id, name, input: {} }, delta: { type: "input_json_delta", partial_json: toJson(input) } }),
    }),
  )

/** The answer as Anthropic Messages stream events; a held one's last block stays open. */
const eventsOf = (answer: Answer, model: string, id: string) => {
  const line = <E extends { readonly type: string }>(event: E) => `event: ${event.type}\ndata: ${toJson(event)}\n\n`
  const start = line({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], usage: { input_tokens: 1_000, output_tokens: 0 } } })
  const blocks = answer.blocks.flatMap((block, index) => {
    const { start, delta } = openingOf(block)
    const stop = Arr.filter([line({ type: "content_block_stop", index })], () => !answer.holds)
    return [line({ type: "content_block_start", index, content_block: start }), line({ type: "content_block_delta", index, delta }), ...stop]
  })
  const reason = Bool.match(answer.blocks.some((block) => block.type === "tool_use"), { onTrue: () => "tool_use", onFalse: () => "end_turn" })
  const end = [line({ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 10 } }), line({ type: "message_stop" })]
  return { head: [start, ...blocks], tail: Option.liftPredicate(end, () => !answer.holds) }
}

/** The scripted model: each request answered as the header says; a held one never ends. */
const model = (served: { count: number }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== "POST" || !request.url.split("?")[0]?.endsWith("/messages")) return HttpServerResponse.text("not found", { status: 404 })
    const body = yield* HttpServerRequest.schemaBodyJson(MessagesRequest)
    served.count += 1
    const { head, tail } = eventsOf(answerOf(body), body.model ?? "sim", `law${served.count}`)
    const rest = Option.match(tail, { onNone: () => Stream.never, onSome: (lines) => Stream.fromIterable(lines) })
    return HttpServerResponse.stream(Stream.concat(Stream.fromIterable(head), rest).pipe(Stream.encodeText), {
      contentType: "text/event-stream",
      headers: { "cache-control": "no-cache" },
    })
  }).pipe(Effect.orDie)

const run = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = yield* Config.String("SIM_REAL_BASE")
  const fork = yield* Config.String("SIM_REAL_FORK")
  const directory = path.join(base, "laws")
  const config = path.join(base, "config")
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.makeDirectory(config, { recursive: true })

  yield* HttpServer.serveEffect(model({ count: 0 }))
  const server = yield* HttpServer.HttpServer
  const origin = HttpServer.formatAddress(server.address)
  const content = {
    model: `${MODEL.providerID}/${MODEL.id}`,
    providers: {
      sim: {
        name: "Sim",
        package: "@opencode/ai/providers/anthropic",
        settings: { baseURL: `${origin}/v1`, apiKey: "sim-key" },
        models: { "sim-model": { name: "Sim", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } } },
      },
    },
  }
  const outcomes = yield* Effect.promise(() =>
    // The bundled model catalog only, as tests/compaction-prefix/run.ts says why.
    real({ fork, directory, model: MODEL, create: { events: { persist: true }, models: { fetch: false }, config: { directory: config, project: false, content: toJson(content) } } }),
  )
  yield* fs.writeFileString(path.join(base, "result.json"), toOutcomes({ outcomes }))
})

const Model = BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })

BunRuntime.runMain(run.pipe(Effect.scoped, Effect.provide(Model)))
