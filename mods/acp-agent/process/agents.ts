// Agents over `agy acp`: one agy process per worker, in a process group of
// its own (the spawner kills the group when the worker's scope closes, so
// agy's tool server goes with it), talking newline-framed JSON-RPC on its
// stdin and stdout. The client offers no file system and no terminal; it
// answers agy's permission asks itself (our tool once, anything else
// rejected) and refuses any other request agy makes. What agy writes to
// stderr is kept only as its last few lines, emails masked, for a failure's words.
// Each group is recorded with Groups while it runs, for a reap after a crash.
import { Deferred, Effect, FileSystem, Layer, Option, Path, Queue, Ref, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  answerChunk,
  costOf,
  type Said,
  saidOf,
  decodeLine,
  encodeLine,
  errorWords,
  initializeParams,
  type Message,
  modelOf,
  NewSession,
  LoadedSession,
  availableOf,
  PermissionAsk,
  permissionAnswer,
  PromptAnswer,
  tierOf,
  Update,
} from "../acp.ts"
import { AGENT, loginEnv } from "../home.ts"
import { AgentExited, AgentFailed, Agents, type Conversation, Groups, NeedsSignIn, type TurnEnd, type Where } from "../service.ts"

/**
 * Where agy runs from: its command line, its environment, and `prepare`, which writes the worker's agent and tool into
 * a login's agy dir before agy starts there (filesystem/home.ts `writeHome`).
 */
export interface Config {
  readonly argv: ReadonlyArray<string>
  readonly prepare: (geminiDir: string) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>
  readonly env: Readonly<Record<string, string>>
}

/** ACP's client file system and terminal methods (`fs/*`, `terminal/*`): what an agent asks of a client's own hands. */
export const isClientHands = (method: string): boolean => method.startsWith("fs/") || method.startsWith("terminal/")

/** The refusal a boxed worker's agy reads for `method`: none of it is served on the home host. */
export const boxedHandsRefusal = (method: string): string =>
  `box: ${method} is refused: this worker runs in its box, and this client serves no file system or terminal on the home host; use your cell`

const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/g

/** agy's words for a home with no sign-in. */
const SIGNED_OUT = /authentication required/i
/** How many of agy's last stderr lines a failure's words carry. */
const STDERR_KEPT = 5

/** Text agy wrote, with any email masked. */
export const masked = (text: string): string => text.replace(EMAIL, "<email>")

/**
 * The command line that starts agy's ACP server with the worker agent on `geminiDir`, a login's own agy dir: agy keeps
 * the login's sign-in there (`antigravity-cli/`, its default app data dir), so this is what puts the worker on that login.
 */
export const acpArgs = (config: Config, geminiDir: string): ReadonlyArray<string> => [
  ...config.argv.slice(1),
  "acp",
  "--gemini-dir",
  geminiDir,
  "--agent",
  AGENT,
  "--disable-telemetry",
]

const decodeNew = Schema.decodeUnknownEffect(NewSession)
const decodeLoaded = Schema.decodeUnknownOption(LoadedSession)
const decodeAnswer = Schema.decodeUnknownOption(PromptAnswer)
const decodeAsk = Schema.decodeUnknownOption(PermissionAsk)
const decodeUpdate = Schema.decodeUnknownOption(Schema.Struct({ update: Update }))

const failed = (message: string) => new AgentFailed({ message: masked(message) })

/** A message's id as the key its pending request is kept under. */
const keyOf = (id: number | string): string => String(id)

export const layer = (config: Config) =>
  Layer.effect(
    Agents,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const groups = yield* Groups
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem

      const open = Effect.fn("AcpAgents.open")(function* (where: Where) {
        const outbox = yield* Queue.unbounded<string>()
        const geminiDir = path.join(where.home, ".gemini")
        yield* config.prepare(geminiDir).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
        const command = ChildProcess.make(config.argv.slice(0, 1).join(""), [...acpArgs(config, geminiDir)], {
          cwd: where.cwd,
          env: { ...config.env, ...loginEnv(where.home) },
          extendEnv: true,
          detached: true,
          stdin: Stream.fromQueue(outbox).pipe(Stream.encodeText),
          // A stop ends the group within two seconds: TERM, then KILL after one.
          forceKillAfter: "1 second",
        })
        const agent = yield* spawner.spawn(command).pipe(Effect.mapError((error) => failed(`agy did not start: ${error.message}`)))
        // Kept beyond this server's life, so a server that dies before this scope ends has the group reaped at its next start.
        yield* groups.started(agent.pid)
        yield* Effect.addFinalizer(() => groups.ended(agent.pid))
        const pending = yield* Ref.make(new Map<string, Deferred.Deferred<Message, AgentFailed | AgentExited>>())
        const answerText = yield* Ref.make("")
        // The conversation's cost so far in USD, as agy last reported it (usage_update), when it does.
        const costSoFar = yield* Ref.make(Option.none<number>())
        // Where the turn on now streams what agy says.
        const sink = yield* Ref.make<(said: Said) => Effect.Effect<void>>(() => Effect.void)
        const lastErr = yield* Ref.make<ReadonlyArray<string>>([])
        const nextId = yield* Ref.make(1)

        const send = (message: Schema.JsonObject) => Queue.offer(outbox, `${encodeLine({ jsonrpc: "2.0", ...message })}\n`)

        const request = Effect.fn("AcpAgents.request")(function* (method: string, params: Schema.Json) {
          const id = yield* Ref.getAndUpdate(nextId, (n) => n + 1)
          const reply = yield* Deferred.make<Message, AgentFailed | AgentExited>()
          yield* Ref.update(pending, (map) => new Map(map).set(keyOf(id), reply))
          yield* send({ id, method, params })
          return yield* Deferred.await(reply)
        })

        const boxed = Option.flatten(Option.fromUndefinedOr(where.box))
        const onRequest = (id: number | string, message: Message) => {
          if (message.method === "session/request_permission")
            return Option.match(decodeAsk(message.params), {
              onNone: () => send({ id, result: { outcome: { outcome: "cancelled" } } }),
              onSome: (ask) => send({ id, result: permissionAnswer(ask) }),
            })
          // A boxed worker's agy asking for this client's files or terminal is told, by name, that none is served here.
          const hands = Option.filter(Option.fromUndefinedOr(message.method), isClientHands)
          if (Option.isSome(boxed) && Option.isSome(hands)) return send({ id, error: { code: -32601, message: boxedHandsRefusal(hands.value) } })
          return send({ id, error: { code: -32601, message: "This client offers no such method." } })
        }

        const onResponse = (id: number | string, message: Message) =>
          Ref.modify(pending, (map) => {
            const next = new Map(map)
            next.delete(keyOf(id))
            return [Option.fromUndefinedOr(map.get(keyOf(id))), next] as const
          }).pipe(Effect.flatMap((reply) => Effect.forEach(Option.toArray(reply), (deferred) => Deferred.succeed(deferred, message), { discard: true })))

        const onNotice = (message: Message) =>
          Option.match(Option.filter(decodeUpdate(message.params), () => message.method === "session/update"), {
            onNone: () => Effect.void,
            onSome: ({ update }) =>
              Effect.andThen(Effect.forEach(Option.toArray(costOf(update)), (cost) => Ref.set(costSoFar, Option.some(cost)), { discard: true }), Effect.forEach(Option.toArray(saidOf(update)), (said) =>
                Effect.andThen(Ref.update(answerText, (text) => text + answerChunk(update)), Effect.flatMap(Ref.get(sink), (write) => write(said))),
              { discard: true })),
          })

        const onMessage = (message: Message): Effect.Effect<void> =>
          Option.match(Option.fromUndefinedOr(message.id), {
            onNone: () => onNotice(message),
            onSome: (id) =>
              Option.match(Option.fromUndefinedOr(message.method), {
                onNone: () => onResponse(id, message),
                onSome: () => onRequest(id, message).pipe(Effect.asVoid),
              }),
          })

        // What is known of agy's end: its exit code or the signal that ended it, and its last lines on stderr.
        const gone = Effect.gen(function* () {
          const how = yield* agent.exitCode.pipe(
            Effect.map((code) => `exit code ${code}`),
            Effect.catch((error) => Effect.succeed(Option.getOrElse(Option.map(Option.fromNullishOr(/signal: '(\w+)'/.exec(String(error))), (match) => `signal ${match[1]}`), () => "no exit status"))),
            Effect.timeoutOption("2 seconds"),
            Effect.map(Option.getOrElse(() => "still running, its output closed")),
          )
          const said = yield* Ref.get(lastErr)
          const words = Option.match(Option.liftPredicate(said, (lines) => lines.length > 0), {
            onNone: () => `agy exited (${how}), with nothing on stderr`,
            onSome: (lines) => `agy exited (${how}); its last stderr lines: ${lines.join(" | ")}`,
          })
          const waiting = yield* Ref.getAndSet(pending, new Map())
          yield* Effect.forEach(waiting.values(), (deferred) => Deferred.fail(deferred, new AgentExited({ message: masked(words) })), { discard: true })
        })

        yield* agent.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) => Option.match(decodeLine(line), { onNone: () => Effect.void, onSome: onMessage })),
          Effect.ignore,
          Effect.andThen(gone),
          Effect.forkScoped,
        )
        yield* agent.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) => Ref.update(lastErr, (kept) => [...kept, masked(line).slice(0, 400)].filter((said) => said.trim() !== "").slice(-STDERR_KEPT))),
          Effect.ignore,
          Effect.forkScoped,
        )

        const result = (message: Message) =>
          Option.match(Option.fromUndefinedOr(message.error), {
            onNone: () => Effect.succeed(message.result),
            onSome: (error) => Effect.fail(failed(errorWords(error))),
          })

        yield* request("initialize", initializeParams).pipe(Effect.flatMap(result))
        // The conversation's folder: a boxed worker's is its box workspace, where its cell runs.
        const folder = Option.getOrElse(boxed, () => where.cwd)
        const fresh = request("session/new", { cwd: folder, mcpServers: [] }).pipe(
          // The login's home has no sign-in agy takes: the login is held for one, which is no failure of the worker's.
          Effect.tap((message) =>
            Effect.when(
              Effect.fail(new NeedsSignIn()),
              Effect.succeed(Option.exists(Option.fromUndefinedOr(message.error), (error) => SIGNED_OUT.test(error.message))),
            ),
          ),
          Effect.flatMap(result),
          Effect.flatMap((said) => decodeNew(said).pipe(Effect.mapError((error) => failed(`agy's session/new answer did not decode: ${error.message}`)))),
          Effect.map((session) => ({ session, resumed: false })),
        )
        // A conversation of an agy that ended is loaded again, its history kept (agy replays it; nothing reads that
        // replay: a prompt's answer starts empty); when agy cannot load it, a new one starts.
        const { session, resumed } = yield* Option.match(where.resume, {
          onNone: () => fresh,
          onSome: (sessionId) =>
            request("session/load", { sessionId, cwd: folder, mcpServers: [] }).pipe(
              Effect.flatMap(result),
              Effect.map((said) => ({ session: { ...Option.getOrElse(decodeLoaded(said), () => ({})), sessionId }, resumed: true })),
              Effect.catchTag("AgentFailed", () => fresh),
            ),
        })
        const offered = availableOf(session)
        // The caller's model, on agy's own channel for it; a model agy refuses fails the open with agy's words.
        const chosen = yield* Option.match(where.model, {
          onNone: () => Effect.succeed(modelOf(session)),
          onSome: (modelId) =>
            Effect.as(
              request("session/set_model", { sessionId: session.sessionId, modelId }).pipe(
                Effect.flatMap(result),
                Effect.mapError((error) => failed(`agy did not take the model ${modelId}: ${error.message}`)),
              ),
              modelId,
            ),
        })

        const prompt = Effect.fn("AcpAgents.prompt")(function* (text: string, onSaid: (said: Said) => Effect.Effect<void> = () => Effect.void) {
          yield* Ref.set(answerText, "")
          yield* Ref.set(sink, onSaid)
          const before = yield* Ref.get(costSoFar)
          const message = yield* request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text }] })
          const said = yield* Ref.get(answerText)
          // What this prompt cost, when agy reported its conversation's cost during it: the rise since the prompt began.
          const after = yield* Ref.get(costSoFar)
          const cost = Option.match(Option.filter(after, (now) => Option.getOrUndefined(before) !== now), {
            onNone: () => ({}),
            onSome: (now) => ({ cost: Math.max(now - Option.getOrElse(before, () => 0), 0) }),
          })
          const ended = Option.match(Option.fromUndefinedOr(message.error), {
            onSome: (error): TurnEnd => ({ stopReason: "error", text: said, usage: Option.none(), error: Option.some(masked(errorWords(error))) }),
            onNone: (): TurnEnd =>
              Option.match(decodeAnswer(message.result), {
                onNone: () => ({ stopReason: "end_turn", text: said, usage: Option.none(), error: Option.none() }),
                onSome: (answer) => ({ stopReason: answer.stopReason, text: said, usage: Option.fromUndefinedOr(answer.usage), error: Option.none() }),
              }),
          })
          return { ...ended, ...cost }
        })

        const cancel = send({ method: "session/cancel", params: { sessionId: session.sessionId } }).pipe(Effect.asVoid)

        return { conversationId: session.sessionId, model: chosen, tier: tierOf(session), models: offered, resumed, prompt, cancel } satisfies Conversation
      })

      return Agents.of({ open })
    }),
  )