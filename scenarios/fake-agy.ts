// A fake `agy acp` for the acp-agent scenario: it speaks ACP on stdio as agy
// does (measured, agy 1.5.21), starts the tool server its `--gemini-dir`'s
// config/mcp_config.json names, and on each prompt asks the client's
// permission for the cell, calls the cell with the prompt's text as its code,
// answers with what the cell said, and reports the turn's usage (a prompt the
// host's subagent tool opened with its preamble line runs what follows it). A prompt
// holding HANG is never answered, so a stop has a worker to end; one holding
// CRASH ends agy mid-turn with two lines on stderr (CRASH-ONCE only the first
// time in its gemini dir; DIE-AFTER-CELL after its cell ran, each time). One holding WAIT-ON-SHELL runs its
// cell (which starts a background shell) and ends its turn saying WAITING; a prompt that carries the harness's
// background-result notice runs no cell and answers "notice said: " and what the notice carried. It offers the models FAKE_MODELS (session/new, `agy
// models`), takes one with session/set_model, and loads a conversation it kept
// (session/load); a prompt that says the last attempt was cut off runs that
// conversation's last prompt again. With FAKE_AGY_LOG set it appends a JSON line
// for each start (its argv, and whether it keeps its sign-in in a file, as
// AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 asks, or in the keychain), model and load. Its sign-in
// is a marker file in its gemini dir, where agy keeps its own: without it
// session/new answers "Authentication required". `agy usage --json` answers
// with the recorded sample (signed out: agy's words and exit 1). As the print
// mode (`-p /usage`, the sign-in's command, and `-p /logout`) it answers /usage
// with the sample, asks a signed-out home for the code (good-code signs it in)
// the way agy does, and signs out; with FAKE_AGY_NO_PRINT_USAGE=1 its print mode
// refuses /usage (exit 2). Before its cell call it streams a thought (agent_thought_chunk) and its usage so far
// (usage_update: 1800 tokens in context), and it reports the call as
// agy does (tool_call pending, tool_call_update in_progress, then completed or failed with the cell's text). With FAKE_AGY_OLD=1 it is an agy older than the plugin:
// it refuses every flag and exits 1. FAKE_AGY_HINT=after|before adds a hint line after (or before) the error line of the
// old agy and of a signed-out `agy usage --json`. FAKE_AGY_USAGE_NOW=1 dates its usage sample's resets from now.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Array as Arr, Clock, Config, Console, DateTime, Deferred, Effect, FileSystem, Match, Option, Path, Queue, Random, Ref, Schema, Stdio, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { decodeLine, encodeLine, type Message } from "../mods/acp-agent/acp.ts"
import { McpConfig, SERVER } from "../mods/acp-agent/home.ts"
import { encodeFakeAgyLine, type FakeAgyLine } from "./fake-agy-log.ts"
import { CONVERSATION_META } from "../mods/acp-agent/spool.ts"
import { USAGE_SAMPLE as sample } from "../mods/acp-agent/memory/usage-sample.ts"

const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(McpConfig))
const PromptParams = Schema.Struct({ sessionId: Schema.String, prompt: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })) })
const decodePrompt = Schema.decodeUnknownOption(PromptParams)
const ToolText = Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) })
const decodeToolText = Schema.decodeUnknownOption(ToolText)
const Selected = Schema.Struct({ outcome: Schema.Struct({ outcome: Schema.String, optionId: Schema.optionalKey(Schema.String) }) })
const decodeSelected = Schema.decodeUnknownOption(Selected)
const SetModel = Schema.Struct({ sessionId: Schema.String, modelId: Schema.String })
const decodeSetModel = Schema.decodeUnknownOption(SetModel)
const Load = Schema.Struct({ sessionId: Schema.String })
const decodeFolder = Schema.decodeUnknownOption(Schema.Struct({ cwd: Schema.String }))
const decodeLoad = Schema.decodeUnknownOption(Load)

/** The models the fake offers. */
const FAKE_MODELS: ReadonlyArray<string> = ["gemini-fake", "gemini-4-neon-high", "gemini-helium-high"]
/** The list it offers here, read once from FAKE_AGY_MODELS (comma-separated, a generated list) when set, else FAKE_MODELS. */
const offeredAt = (set: Option.Option<string>): ReadonlyArray<string> =>
  Option.getOrElse(Option.map(set, (list) => list.split(",").map((model) => model.trim()).filter((model) => model !== "")), () => FAKE_MODELS)
/** The start of the words that follow a restart (the plugin's CUT_OFF): what precedes them is the prompt again. */
const CUT_OFF_START = "Your previous attempt at this turn was cut off"

/** One JSON line to FAKE_AGY_LOG, when it is set. */
const logLine = (said: FakeAgyLine) =>
  Effect.gen(function* () {
    const file = yield* Config.option(Config.String("FAKE_AGY_LOG")).pipe(Effect.orDie)
    if (Option.isNone(file)) return
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(file.value, `${encodeFakeAgyLine(said)}\n`, { flag: "a" }).pipe(Effect.orDie)
  })

/**
 * The sign-in's marker, where agy keeps its sign-in: `<gemini dir>/antigravity-cli/`, the gemini dir being
 * `--gemini-dir` (as a worker is started) or `$HOME/.gemini` (as the main command line runs).
 */
const marker = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const named = Option.flatMap(Arr.findFirstIndex(args, (arg) => arg === "--gemini-dir"), (index) => Arr.get(args, index + 1))
  const home = yield* Config.String("HOME").pipe(Effect.orDie)
  return path.join(Option.getOrElse(named, () => path.join(home, ".gemini")), "antigravity-cli", "fake-agy-signed-in")
})

/** Whether this agy is signed in. */
const signedIn = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.exists(yield* marker).pipe(Effect.orElseSucceed(() => false))
})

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

/** Where the harness's notice of a background result begins, and what it carries: its text, the tags taken out. */
const NOTICE_START = "<background-result"
const noticeOf = (text: string) =>
  text.slice(text.indexOf(NOTICE_START)).replace(/<\/?background-result[^>]*>/g, " ").replace(/\s+/g, " ").trim()

/** The line the host's subagent tool opens a new child's prompt with (an external agent's turn); the code follows it. */
const SUBAGENT_PREAMBLE = "You are a subagent spawned by another session.\n"

/** A prompt's code: its text, less the host's subagent preamble. */
const codeOf = (text: string) => Option.getOrElse(Option.map(Option.liftPredicate(text, (said) => said.startsWith(SUBAGENT_PREAMBLE)), (said) => said.slice(SUBAGENT_PREAMBLE.length)), () => text)

const acp = (offered: ReadonlyArray<string>) => Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const args = yield* stdio.args
  const geminiDir = Option.getOrElse(Option.flatMap(Arr.findFirstIndex(args, (arg) => arg === "--gemini-dir"), (index) => Arr.get(args, index + 1)), () => ".")
  const out = yield* Queue.unbounded<string>()
  yield* Stream.fromQueue(out).pipe(Stream.run(stdio.stdout()), Effect.forkScoped)
  const client = yield* channel(out)
  const crashed = yield* Deferred.make<boolean>()
  const signed = yield* signedIn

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

  const log = (said: FakeAgyLine) => logLine(said).pipe(Effect.provideService(FileSystem.FileSystem, fs))
  const kept = (sessionId: string) => path.join(geminiDir, "fake-conversations", sessionId)
  const turn = Effect.fn("FakeAgy.turn")(function* (id: number | string, sessionId: string, text: string) {
    // A prompt after a restart: what precedes the cut-off words, else the conversation's last prompt.
    const asked = Option.getOrElse(Arr.head(text.split(CUT_OFF_START)), () => "").trim()
    const code = yield* Option.match(Option.liftPredicate(asked, (said) => said !== ""), {
      onSome: Effect.succeed,
      onNone: () => fs.readFileString(kept(sessionId)).pipe(Effect.orElseSucceed(() => "")),
    })
    yield* fs.makeDirectory(path.dirname(kept(sessionId)), { recursive: true }).pipe(Effect.orDie)
    yield* fs.writeFileString(kept(sessionId), code).pipe(Effect.orDie)
    // A prompt that carries the harness's notice of background work (the plugin gives a worker the results it waited on)
    // runs no cell: agy answers with what the notice carried.
    if (code.includes(NOTICE_START)) {
      yield* client.send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `notice said: ${noticeOf(code)}` } } } })
      return yield* client.send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 20, thoughtTokens: 0, cachedReadTokens: 0, totalTokens: 520 } } })
    }
    if (code.includes("HANG")) return
    // A prompt holding ASK-CLIENT-HANDS asks the client for its own file system and terminal, as an agent whose
    // built-in tools reach for a client's may, and answers with what the client said to each; SAY-CWD answers with the
    // folder its session was opened on. Neither runs a cell.
    if (code.includes("ASK-CLIENT-HANDS") || code.includes("SAY-CWD")) {
      const asks = ([
        ["fs/read_text_file", { sessionId, path: "/nonexistent/loop-probe-x/read" }],
        ["fs/write_text_file", { sessionId, path: "/nonexistent/loop-probe-x/write", content: "x" }],
        ["terminal/create", { sessionId, command: "/usr/bin/touch", args: ["/nonexistent/loop-probe-x/terminal"] }],
      ] as const).filter(() => code.includes("ASK-CLIENT-HANDS"))
      const said: Array<string> = [`cwd=${Option.getOrElse(Option.fromUndefinedOr(folders.get(sessionId)), () => "")}`].filter(() => code.includes("SAY-CWD"))
      for (const [method, params] of asks) {
        const answer = yield* client.ask(method, params)
        said.push(`${method}=${Option.match(Option.fromUndefinedOr(answer.error), { onNone: () => "served", onSome: (error) => error.message })}`)
      }
      yield* client.send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: said.join("\n") } } } })
      return yield* client.send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedReadTokens: 0, totalTokens: 110 } } })
    }
    const once = path.join(geminiDir, "fake-crashed-once")
    const crashOnce = code.includes("CRASH-ONCE") && !(yield* fs.exists(once).pipe(Effect.orElseSucceed(() => false)))
    if (crashOnce) yield* fs.writeFileString(once, "").pipe(Effect.orDie)
    if (crashOnce || (code.includes("CRASH") && !code.includes("CRASH-ONCE"))) {
      yield* Console.error("fake agy: the model stream broke\nfake agy: out of memory")
      return yield* Deferred.succeed(crashed, true)
    }
    // What agy shows of its turn as it goes: a thought, then its cell call (pending, running, then done), as ACP
    // session/update notifications.
    const update = (said: Schema.Json) => client.send({ method: "session/update", params: { sessionId, update: said } })
    const toolCallId = `fake-call-${(yield* Random.nextInt).toString(36)}`
    yield* update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "The cell will do it; run it." } })
    // Its usage so far, as ACP's usage_update gives it: the tokens in context now and the window.
    yield* update({ sessionUpdate: "usage_update", used: 1800, size: 1_048_576 })
    yield* update({ sessionUpdate: "tool_call", toolCallId, title: `Run mcp_${SERVER}_cell`, kind: "other", status: "pending", rawInput: { code } })
    const permission = yield* client.ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId, title: `Run mcp_${SERVER}_cell` },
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
    yield* Effect.when(update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" }), Effect.succeed(allowed))
    const said = yield* Match.value(allowed).pipe(
      Match.when(true, () => cell),
      Match.orElse(() => Effect.succeed("(not allowed)")),
    )
    yield* update({ sessionUpdate: "tool_call_update", toolCallId, status: Option.match(Option.liftPredicate(allowed, Boolean), { onNone: () => "failed", onSome: () => "completed" }), content: [{ type: "content", content: { type: "text", text: said } }] })
    // A prompt holding DIE-AFTER-CELL ends agy once its cell has run, before it answers, on every run.
    if (code.includes("DIE-AFTER-CELL")) {
      yield* Console.error("fake agy: the model stream broke\nfake agy: out of memory")
      return yield* Deferred.succeed(crashed, true)
    }
    // A prompt holding WAIT-ON-SHELL ends its turn waiting on the background shell its cell started.
    const answer = Option.getOrElse(Option.as(Option.liftPredicate(code, (asked) => asked.includes("WAIT-ON-SHELL")), "WAITING for the background shell to end."), () => `cell said: ${said}`)
    yield* client.send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } } } })
    yield* client.send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 2000, outputTokens: 100, thoughtTokens: 40, cachedReadTokens: 1500, totalTokens: 2140 } } })
  })

  // Each agy process names its own conversation, as agy does: a cell call says which worker it is for.
  const conversation = `conv-fake-${(yield* Random.nextInt).toString(36)}`
  // The folder each conversation was opened (or loaded) on, as session/new and session/load name it.
  const folders = new Map<string, string>()
  const opened = (sessionId: string, params: Message["params"]) =>
    Effect.sync(() => void Option.map(decodeFolder(params), (said) => folders.set(sessionId, said.cwd)))

  const onMessage = (message: Message) =>
    Option.match(Option.fromUndefinedOr(message.id), {
      onNone: () => Effect.void,
      onSome: (id) => {
        if (Option.isNone(Option.fromUndefinedOr(message.method))) return client.settle(id, message)
        if (message.method === "initialize") return client.send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
        if (message.method === "session/new")
          return Effect.andThen(opened(conversation, message.params), Match.value(signed).pipe(
            Match.when(true, () => client.send({ id, result: { sessionId: conversation, models: { currentModelId: "gemini-4-neon-high", availableModels: offered.map((modelId) => ({ modelId, name: modelId })) }, _meta: { antigravity: { tier: { name: "Free" } } } } })),
            Match.orElse(() => client.send({ id, error: { code: -32000, message: "Authentication required" } })),
          ))
        if (message.method === "session/set_model")
          return Option.match(Option.filter(decodeSetModel(message.params), (said) => offered.includes(said.modelId)), {
            onNone: () => client.send({ id, error: { code: -32602, message: "unknown model" } }),
            onSome: (said) => Effect.andThen(log({ setModel: said.modelId }), client.send({ id, result: {} })),
          })
        if (message.method === "session/load")
          return Option.match(decodeLoad(message.params), {
            onNone: () => client.send({ id, error: { code: -32602, message: "bad load" } }),
            onSome: (said) =>
              Effect.gen(function* () {
                yield* log({ load: said.sessionId })
                yield* opened(said.sessionId, message.params)
                const known = yield* fs.exists(kept(said.sessionId)).pipe(Effect.orElseSucceed(() => false))
                if (!signed || !known) return yield* client.send({ id, error: { code: -32002, message: `no conversation ${said.sessionId}` } })
                return yield* client.send({ id, result: { models: { currentModelId: "gemini-4-neon-high", availableModels: offered.map((modelId) => ({ modelId, name: modelId })) } } })
              }),
          })
        if (message.method === "session/prompt")
          return Option.match(decodePrompt(message.params), {
            onNone: () => client.send({ id, error: { code: -32602, message: "bad prompt" } }),
            onSome: (params) => Effect.forkScoped(turn(id, params.sessionId, codeOf(Arr.map(params.prompt, (part) => Option.getOrElse(Option.fromUndefinedOr(part.text), () => "")).join("")))),
          })
        return client.send({ id, error: { code: -32601, message: `no ${message.method}` } })
      },
    })

  yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => Option.match(decodeLine(line), { onNone: () => Effect.void, onSome: (message) => Effect.asVoid(onMessage(message)) })),
    // A prompt holding CRASH ends agy mid-turn, as a crash does: a failure, its words on stderr.
    Effect.raceFirst(Effect.andThen(Deferred.await(crashed), Effect.die("fake agy crashed"))),
  )
})

/** `-p /usage` and `-p /logout`, as agy's main command line answers them in its HOME. */
const print = (command: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio
    const fs = yield* FileSystem.FileSystem
    const out = (text: string) => Stream.make(text).pipe(Stream.run(stdio.stdout()))
    const err = (text: string) => Stream.make(text).pipe(Stream.run(stdio.stderr()))
    if (command === "/logout") {
      yield* fs.remove(yield* marker, { force: true })
      return yield* out('{"status":"SUCCESS","response":"Signed out."}\n')
    }
    if (yield* signedIn) return yield* out(`${sample}\n`)
    // agy takes the code from a terminal only: on a pipe it stops at once.
    if (process.stdin.isTTY !== true) {
      yield* err("Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out\n")
      yield* out('{"status":"ERROR","error":"authentication failed or timed out"}\n')
      return yield* Effect.sync(() => void (process.exitCode = 1))
    }
    yield* err("Authentication required. Please visit the URL to log in:\n  https://accounts.example.invalid/o/oauth2/auth?state=fake-state\n\nWaiting for authentication (timeout 60s)...\nOr, paste the authorization code here and press Enter:\n")
    // agy waits 60 s for the code (FAKE_AGY_CODE_WAIT_MS shortens it for a test), then gives up.
    const wait = yield* Config.Int("FAKE_AGY_CODE_WAIT_MS").pipe(Config.withDefault(60_000))
    // The first line typed, as soon as its end is (splitLines would wait on what follows it).
    const typed = stdio.stdin.pipe(Stream.decodeText(), Stream.takeUntil((chunk) => chunk.includes("\n")), Stream.mkString)
    const code = yield* typed.pipe(
      Effect.map((text) => Option.liftPredicate(Option.getOrElse(Arr.head(text.split("\n")), () => "").trim(), (line) => text.includes("\n") && line !== "")),
      Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.succeed(Option.none<string>()) }),
    )
    if (Option.contains(code, "good-code")) {
      const at = yield* marker
      yield* fs.makeDirectory((yield* Path.Path).dirname(at), { recursive: true })
      yield* fs.writeFileString(at, "")
      return yield* out(`${sample}\n`)
    }
    yield* err("Invalid callback URL. Please paste the authorization code shown in your browser.\nerror: authentication failed or timed out\n")
    yield* out('{"status":"ERROR","error":"authentication failed or timed out"}\n')
    if (Option.isSome(code)) return yield* Effect.sync(() => void (process.exitCode = 1))
    // Gone, as agy is, though its input stays open: a read of standard input cannot be stopped, so it ends as a failure.
    return yield* Effect.die("agy stopped waiting for the code")
  })

/**
 * agy's error line on stderr; with FAKE_AGY_HINT=after (or before) a hint line follows (or comes first), as a
 * command line may print one ("Run 'agy --help' for usage.").
 */
const errorLines = (line: string) =>
  Effect.gen(function* () {
    const hint = yield* Config.String("FAKE_AGY_HINT").pipe(Config.withDefault(""))
    const said = Match.value(hint).pipe(
      Match.when("after", () => [line, HINT]),
      Match.when("before", () => [HINT, line]),
      Match.orElse(() => [line]),
    )
    yield* Console.error(said.join("\n"))
  })
const HINT = "Run 'agy --help' for usage."

/** When the sample was recorded: its resets are this far ahead of it. */
const RECORDED_AT = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-01T18:44:39Z"))
/**
 * The sample `agy usage --json` answers: as recorded, or with FAKE_AGY_USAGE_NOW=1 every reset moved by the time since
 * it was recorded, so a host on the real clock (a proof on the built host) reads it as fresh.
 */
const sampleNow = Effect.gen(function* () {
  if (!(yield* Config.Boolean("FAKE_AGY_USAGE_NOW").pipe(Config.withDefault(false)))) return sample
  const shift = (yield* Clock.currentTimeMillis) - RECORDED_AT
  const moved = (at: string) =>
    Option.getOrElse(
      Option.map(DateTime.make(at), (when) => DateTime.formatIso(DateTime.add(when, { milliseconds: shift })).replace(/\.\d{3}Z$/, "Z")),
      () => at,
    )
  return sample.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/g, moved)
})

/**
 * `agy usage --json`: the recorded sample when signed in (FAKE_AGY_USAGE_NOW=1: its resets dated from now); signed out, nothing on stdout, agy's line on stderr and
 * exit 1 (measured, agy 1.5.22, an empty HOME, stdin /dev/null).
 */
const usageCommand = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  // FAKE_AGY_USAGE_HANGS=1: the read never answers, as an agy stuck on its fetch.
  if (yield* Config.Boolean("FAKE_AGY_USAGE_HANGS").pipe(Config.withDefault(false))) return yield* Effect.never
  // FAKE_AGY_USAGE_FAILS=1: signed in, but the read cannot reach agy's server.
  if (yield* Config.Boolean("FAKE_AGY_USAGE_FAILS").pipe(Config.withDefault(false))) {
    yield* errorLines("Error: fetch failed: connect ECONNREFUSED")
    return yield* Effect.sync(() => void (process.exitCode = 1))
  }
  if (yield* signedIn) return yield* Stream.make(`${yield* sampleNow}\n`).pipe(Stream.run(stdio.stdout()))
  yield* errorLines("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.")
  return yield* Effect.sync(() => void (process.exitCode = 1))
})

const main = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  // An agy older than the plugin (FAKE_AGY_OLD=1) knows none of its flags, and says so as a command line does.
  if (yield* Config.Boolean("FAKE_AGY_OLD").pipe(Config.withDefault(false))) {
    yield* errorLines(`Error: unknown flag: ${Option.getOrElse(Arr.findFirst(args, (arg) => arg.startsWith("--")), () => "--help")}`)
    process.exitCode = 1
    return
  }
  // The list this agy offers, read once here and used by every handler: a worker's session/new, a load, a set_model.
  const offeredModels = offeredAt(yield* Config.option(Config.String("FAKE_AGY_MODELS")).pipe(Effect.orDie))
  const fileTokens = yield* Config.option(Config.String("AGY_CLI_FORCE_FILE_TOKEN_STORAGE")).pipe(Effect.orDie)
  yield* logLine({ argv: args, pid: process.pid, tokens: Match.value(Option.contains(fileTokens, "1")).pipe(Match.when(true, () => "file" as const), Match.orElse(() => "keychain" as const)) })
  // `agy usage --json`, the subcommand the plugin reads a login's usage with (agy 1.5.22).
  if (Arr.get(args, 0).pipe(Option.contains("usage"))) return yield* usageCommand
  // With FAKE_AGY_NO_PRINT_USAGE=1 it is an agy whose print mode will not answer /usage: only the subcommand reads it.
  const noPrintUsage = yield* Config.Boolean("FAKE_AGY_NO_PRINT_USAGE").pipe(Config.withDefault(false))
  if (noPrintUsage && Arr.get(args, 1).pipe(Option.contains("/usage"))) {
    yield* Console.error("Error: print mode does not answer /usage here")
    process.exitCode = 2
    return
  }
  if (Arr.get(args, 0).pipe(Option.contains("-p"))) return yield* print(Option.getOrElse(Arr.get(args, 1), () => ""))
  if (Arr.get(args, 0).pipe(Option.contains("models"))) {
    if (!(yield* signedIn)) {
      yield* Console.log("Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.")
      process.exitCode = 1
      return
    }
    return yield* Console.log(["Fetching available models...", ...offeredModels.map((model) => `  ${model}`)].join("\n"))
  }
  return yield* acp(offeredModels)
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))