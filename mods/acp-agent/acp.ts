// The part of the Agent Client Protocol (agentclientprotocol.com) a client of
// agy needs, as pure values: newline-framed JSON-RPC 2.0 messages, the
// requests it sends, the answer to a permission ask, and a turn's text out
// of its `session/update` notifications. No I/O here.
import { Array as Arr, Match, Option, Schema } from "effect"
import { MODEL_TOOL, TOOL } from "./home.ts"
import { PromptUsage } from "./turn.ts"

/** The protocol version this client speaks. */
export const PROTOCOL_VERSION = 1

/** One JSON-RPC message: a request (id and method), a notification (method), or a response (id with result or error). */
export const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Finite, message: Schema.String, data: Schema.optionalKey(Schema.Json) })),
})
export type Message = typeof Message.Type

/** A message as the line that carries it. */
export const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
/** A line as the message it carries, when it is one. */
export const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Message))

/** A JSON-RPC error's words: its message, with its data when it has some. */
export const errorWords = (error: NonNullable<Message["error"]>): string =>
  Option.match(Option.fromUndefinedOr(error.data), { onNone: () => error.message, onSome: (data) => `${error.message} ${encodeLine(data)}` })

/** The `initialize` request's params: no file system or terminal offered; the agent works only through its tool. */
export const initializeParams = {
  protocolVersion: PROTOCOL_VERSION,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
} as const

/** What `session/new` answers that this client reads: the session, its model and agy's tier. */
const Models = Schema.Struct({
  currentModelId: Schema.optionalKey(Schema.String),
  availableModels: Schema.optionalKey(Schema.Array(Schema.Struct({ modelId: Schema.String }))),
})

/** What `session/load` answers that this client reads (its session is the one it loaded). */
export const LoadedSession = Schema.Struct({
  models: Schema.optionalKey(Models),
})

export const NewSession = Schema.Struct({
  sessionId: Schema.String,
  models: Schema.optionalKey(Models),
  _meta: Schema.optionalKey(
    Schema.Struct({
      antigravity: Schema.optionalKey(Schema.Struct({ tier: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String) })) })),
    }),
  ),
})
export type NewSession = typeof NewSession.Type

/** The model a new session runs on, as agy names it. */
export const modelOf = (session: NewSession): string =>
  Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(session.models), (models) => Option.fromUndefinedOr(models.currentModelId)), () => "agy")

/** The models agy offers this account, as `session/new` (or `session/load`) lists them; none when it lists none. */
export const availableOf = (session: { readonly models?: typeof Models.Type }): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.map(Option.flatMap(Option.fromUndefinedOr(session.models), (models) => Option.fromUndefinedOr(models.availableModels)), (all) => all.map((one) => one.modelId)),
    () => [],
  )

/** The plan tier agy reports for the account, when it does. */
export const tierOf = (session: NewSession): Option.Option<string> =>
  Option.fromUndefinedOr(session._meta).pipe(
    Option.flatMap((meta) => Option.fromUndefinedOr(meta.antigravity)),
    Option.flatMap((antigravity) => Option.fromUndefinedOr(antigravity.tier)),
    Option.flatMap((tier) => Option.fromUndefinedOr(tier.name)),
  )

/** A permission ask: the call it is about and the options offered. */
export const PermissionAsk = Schema.Struct({
  toolCall: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String), title: Schema.optionalKey(Schema.String) })),
  options: Schema.Array(Schema.Struct({ optionId: Schema.String, kind: Schema.String })),
})
export type PermissionAsk = typeof PermissionAsk.Type

/** Whether an ask is about our tool: agy names it `mcp_<server>_<tool>`, titled "Run mcp_…" or "MCP Tool cell". */
export const isOurTool = (ask: PermissionAsk): boolean =>
  Option.match(Option.fromUndefinedOr(ask.toolCall), {
    onNone: () => false,
    onSome: (call) => [call.name, call.title].some((said) => Option.exists(Option.fromUndefinedOr(said), (text) => text.includes(MODEL_TOOL) || text === `MCP Tool ${TOOL}`)),
  })

/** The answer to a permission ask: allow our tool once, reject anything else once; cancelled when no such option is offered. */
export const permissionAnswer = (ask: PermissionAsk) => {
  const wanted = Match.value(isOurTool(ask)).pipe(Match.when(true, () => "allow_once"), Match.orElse(() => "reject_once"))
  return Option.match(Arr.findFirst(ask.options, (option) => option.kind === wanted), {
    onNone: () => ({ outcome: { outcome: "cancelled" } }),
    onSome: (option) => ({ outcome: { outcome: "selected", optionId: option.optionId } }),
  })
}

/** A `session/update` notification's update, as far as this client reads it. */
export const Update = Schema.Struct({
  sessionUpdate: Schema.String,
  content: Schema.optionalKey(Schema.Struct({ type: Schema.optionalKey(Schema.String), text: Schema.optionalKey(Schema.String) })),
})
export type Update = typeof Update.Type

/** The text an update adds to the agent's answer: an `agent_message_chunk`'s text, else none. */
export const answerChunk = (update: Update): string =>
  Option.liftPredicate(update, (said: Update) => said.sessionUpdate === "agent_message_chunk").pipe(
    Option.flatMap((said) => Option.fromUndefinedOr(said.content)),
    Option.flatMap((content) => Option.fromUndefinedOr(content.text)),
    Option.getOrElse(() => ""),
  )

/** What `session/prompt` answers: why the turn stopped and its usage. */
export const PromptAnswer = Schema.Struct({
  stopReason: Schema.String,
  usage: Schema.optionalKey(PromptUsage),
})
export type PromptAnswer = typeof PromptAnswer.Type
