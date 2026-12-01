// A fake `agy acp` for the acp-agent scenario: it speaks ACP on stdio as agy
// does (measured, agy 1.5.21), starts the tool server its `--gemini-dir`'s
// config/mcp_config.json names, and on each prompt asks the client's
// permission for the cell, calls the cell with the prompt's text as its code,
// answers with what the cell said, and reports the turn's usage. A prompt
// holding HANG is never answered, so a stop has a worker to end.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Array as Arr, Deferred, Effect, FileSystem, Match, Option, Path, Queue, Ref, Schema, Stdio, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { decodeLine, encodeLine, type Message } from "../mods/acp-agent/acp.ts"
import { McpConfig, SERVER } from "../mods/acp-agent/home.ts"
import { CONVERSATION_META } from "../mods/acp-agent/spool.ts"

const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(McpConfig))
const PromptParams = Schema.Struct({ sessionId: Schema.String, prompt: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })) })
const decodePrompt = Schema.decodeUnknownOption(PromptParams)
const ToolText = Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) })
const decodeToolText = Schema.decodeUnknownOption(ToolText)
const Selected = Schema.Struct({ outcome: Schema.Struct({ outcome: Schema.String, optionId: Schema.optionalKey(Schema.String) }) })
const decodeSelected = Schema.decodeUnknownOption(Selected)

/** One side of a JSON-RPC line channel: send, ask (and wait for the answer), and settle an answer that came in. */
const channel = Effect.fn("FakeAgy.channel")(function* (out: Queue.Queue<string>) {
  const pending = yield* Ref.make(new Map<string, Deferred.Deferred<Message>>())
  const next = yield* Ref.make(1000)
  const send = (message: Schema.JsonObject) => Queue.offer(out, `${encodeLine({ jsonrpc: "2.0", ...message })}\n`)
  const ask = Effect.fn("FakeAgy.ask")(function* (method: string, params: Schema.Json) {
    const id = yield* Ref.getAndUpdate(next, (n) => n + 1)
    const answer = yield* Deferred.make<Message>()
    yield* Ref.update(pending, (map) => new Map(map).set(String(id), answer))
    yield* send({ id, method, params })
    return yield* Deferred.await(answer)
  })
  const settle = (id: number | string, message: Message) =>
    Effect.flatMap(Ref.get(pending), (map) => Effect.forEach(Option.toArray(Option.fromUndefinedOr(map.get(String(id)))), (answer) => Deferred.succeed(answer, message), { discard: true }))
  return { send, ask, settle }
})

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const args = yield* stdio.args
  const geminiDir = Option.getOrElse(Option.flatMap(Arr.findFirstIndex(args, (arg) => arg === "--gemini-dir"), (index) => Arr.get(args, index + 1)), () => ".")
  const out = yield* Queue.unbounded<string>()
  yield* Stream.fromQueue(out).pipe(Stream.run(stdio.stdout()), Effect.forkScoped)
  const client = yield* channel(out)

  const config = yield* fs.readFileString(path.join(geminiDir, "config", "mcp_config.json")).pipe(Effect.flatMap(decodeConfig), Effect.orDie)
  const server = yield* Effect.fromOption(Option.fromUndefinedOr(config.mcpServers[SERVER])).pipe(Effect.orDie)
  const toServer = yield* Queue.unbounded<string>()
  const tools = yield* spawner
    .spawn(ChildProcess.make(server.command, [...server.args], { env: { ...server.env }, extendEnv: true, stdin: Stream.fromQueue(toServer).pipe(Stream.encodeText), detached: false, forceKillAfter: "3 seconds" }))
    .pipe(Effect.orDie)
  const mcp = yield* channel(toServer)
  yield* tools.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => Option.match(Option.flatMap(decodeLine(line), (message) => Option.map(Option.fromUndefinedOr(message.id), (id) => [id, message] as const)), { onNone: () => Effect.void, onSome: ([id, message]) => mcp.settle(id, message) })),
    Effect.forkScoped,
  )
  yield* mcp.ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "0" } })

  const turn = Effect.fn("FakeAgy.turn")(function* (id: number | string, sessionId: string, code: string) {
    if (code.includes("HANG")) return
    const permission = yield* client.ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "call-1", title: `Run mcp_${SERVER}_cell` },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    })
    const allowed = Option.exists(decodeSelected(permission.result), (said) => said.outcome.optionId === "allow")
    const cell = mcp.ask("tools/call", { name: "cell", arguments: { code }, _meta: { [CONVERSATION_META]: sessionId } }).pipe(
      Effect.map((reply) =>
        Option.getOrElse(Option.flatMap(decodeToolText(reply.result), (result) => Option.map(Arr.head(result.content), (part) => part.text)), () => "(no text)"),
      ),
    )
    const said = yield* Match.value(allowed).pipe(
      Match.when(true, () => cell),
      Match.orElse(() => Effect.succeed("(not allowed)")),
    )
    yield* client.send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `cell said: ${said}` } } } })
    yield* client.send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 2000, outputTokens: 100, totalTokens: 2100 } } })
  })

  const onMessage = (message: Message) =>
    Option.match(Option.fromUndefinedOr(message.id), {
      onNone: () => Effect.void,
      onSome: (id) => {
        if (Option.isNone(Option.fromUndefinedOr(message.method))) return client.settle(id, message)
        if (message.method === "initialize") return client.send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
        if (message.method === "session/new")
          return client.send({ id, result: { sessionId: "conv-fake", models: { currentModelId: "fake-model" }, _meta: { antigravity: { tier: { name: "Free" } } } } })
        if (message.method === "session/prompt")
          return Option.match(decodePrompt(message.params), {
            onNone: () => client.send({ id, error: { code: -32602, message: "bad prompt" } }),
            onSome: (params) => Effect.forkScoped(turn(id, params.sessionId, Arr.map(params.prompt, (part) => Option.getOrElse(Option.fromUndefinedOr(part.text), () => "")).join(""))),
          })
        return client.send({ id, error: { code: -32601, message: `no ${message.method}` } })
      },
    })

  yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => Option.match(decodeLine(line), { onNone: () => Effect.void, onSome: (message) => Effect.asVoid(onMessage(message)) })),
  )
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))
