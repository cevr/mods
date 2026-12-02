// The part of the Agent Client Protocol (agentclientprotocol.com) a client of
// agy needs, as pure values: newline-framed JSON-RPC 2.0 messages, the
// requests it sends, the answer to a permission ask, and a turn's text out
// of its `session/update` notifications. No I/O here.
import { Array as Arr, Data, Match, Option, Schema } from "effect"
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

/**
 * A `session/update` notification's update, as far as this client reads it: a chunk's `content` is one content
 * block; a tool call's is a list of them (`{ type: "content", content: <block> }`, or a diff or terminal, unread).
 */
export const Update = Schema.Struct({
  sessionUpdate: Schema.String,
  content: Schema.optionalKey(Schema.Unknown),
  toolCallId: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rawInput: Schema.optionalKey(Schema.Unknown),
  rawOutput: Schema.optionalKey(Schema.Unknown),
  /** A `usage_update`'s cumulative cost of the conversation, when agy gives one. */
  cost: Schema.optionalKey(Schema.Unknown),
  /** A `usage_update`'s tokens in context now, and the context window. */
  used: Schema.optionalKey(Schema.Unknown),
  size: Schema.optionalKey(Schema.Unknown),
  /** Token figures a `usage_update` may carry beside them (as a prompt's answer gives them). */
  usage: Schema.optionalKey(Schema.Unknown),
})
export type Update = typeof Update.Type

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
const decodeBlock = Schema.decodeUnknownOption(TextBlock)
const decodeCallContent = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ type: Schema.String, content: Schema.optionalKey(Schema.Unknown) })))
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const decodeString = Schema.decodeUnknownOption(Schema.String)

/** What agy said in one update, as the child's transcript shows it; any other update is not shown. */
export type Said = Data.TaggedEnum<{
  /** Part of its reply (`agent_message_chunk`). */
  Text: { readonly delta: string }
  /** Part of its thinking (`agent_thought_chunk`). */
  Thought: { readonly delta: string }
  /** A tool call it begins (`tool_call`), by its id: its title, kind, input and status as agy reports them. */
  Call: { readonly id: string; readonly title: Option.Option<string>; readonly kind: Option.Option<string>; readonly input: Readonly<Record<string, Schema.Json>>; readonly status: Option.Option<string> }
  /** A change to a call (`tool_call_update`): its status (`completed`, `failed` end it), title, and output text so far. */
  CallUpdate: { readonly id: string; readonly status: Option.Option<string>; readonly title: Option.Option<string>; readonly output: Option.Option<string> }
  /** Its usage while the turn runs (`usage_update`): the tokens in context now, the window, and any token figures. */
  Usage: { readonly used: Option.Option<number>; readonly size: Option.Option<number>; readonly tokens: Option.Option<PromptUsage> }
}>
export const Said = Data.taggedEnum<Said>()

/** A chunk's text: its content block's, when it is text. */
const chunkOf = (update: Update): Option.Option<string> => Option.map(decodeBlock(update.content), (block) => block.text)

/** A call's output text: its content's text blocks, joined; else its raw output when that is a string. */
export const callOutput = (update: Update): Option.Option<string> => {
  const texts = Option.getOrElse(decodeCallContent(update.content), () => []).flatMap((item) => Option.toArray(Option.map(decodeBlock(item.content), (block) => block.text)))
  if (texts.length > 0) return Option.some(texts.join("\n"))
  return decodeString(update.rawOutput)
}

const decodeCount = Schema.decodeUnknownOption(Schema.Finite)
const decodeUsage = Schema.decodeUnknownOption(PromptUsage)

/** The token figures a usage update carries: under `usage`, else beside its other fields; none when it names none. */
const tokensIn = (update: Update): Option.Option<PromptUsage> =>
  Option.filter(Option.orElse(decodeUsage(update.usage), () => decodeUsage(update)), (usage) => Object.keys(usage).length > 0)

const nonEmpty = (said: Update["title"]) => Option.filter(Option.fromNullishOr(said), (text) => text !== "")

/** What an update says for the transcript, or none (an update this client does not show, or a chunk with no text). */
export const saidOf = (update: Update): Option.Option<Said> =>
  Match.value(update.sessionUpdate).pipe(
    Match.when("agent_message_chunk", () => Option.map(Option.filter(chunkOf(update), (text) => text !== ""), (delta) => Said.Text({ delta }))),
    Match.when("agent_thought_chunk", () => Option.map(Option.filter(chunkOf(update), (text) => text !== ""), (delta) => Said.Thought({ delta }))),
    Match.when("tool_call", () =>
      Option.map(Option.fromUndefinedOr(update.toolCallId), (id) =>
        Said.Call({ id, title: nonEmpty(update.title), kind: nonEmpty(update.kind), input: Option.getOrElse(decodeRecord(update.rawInput), () => ({})), status: nonEmpty(update.status) }),
      ),
    ),
    Match.when("tool_call_update", () =>
      Option.map(Option.fromUndefinedOr(update.toolCallId), (id) => Said.CallUpdate({ id, status: nonEmpty(update.status), title: nonEmpty(update.title), output: callOutput(update) })),
    ),
    Match.when("usage_update", () => Option.some(Said.Usage({ used: decodeCount(update.used), size: decodeCount(update.size), tokens: tokensIn(update) }))),
    Match.orElse(() => Option.none()),
  )

const decodeCost = Schema.decodeUnknownOption(Schema.Struct({ amount: Schema.Finite, currency: Schema.String }))

/** The conversation's cost so far in USD, when the update is a `usage_update` that gives one in USD; else none. */
export const costOf = (update: Update): Option.Option<number> =>
  Option.filter(decodeCost(update.cost), (cost) => update.sessionUpdate === "usage_update" && cost.currency.toUpperCase() === "USD").pipe(Option.map((cost) => cost.amount))

/** The text an update adds to the agent's answer: an `agent_message_chunk`'s text, else none. */
export const answerChunk = (update: Update): string =>
  Option.getOrElse(Option.map(Option.filter(saidOf(update), Said.$is("Text")), (said) => said.delta), () => "")

/** Whether a call agy reports is its call of our cell: titled or named for our tool, as a permission ask is. */
export const isOurCall = (call: Extract<Said, { _tag: "Call" }>): boolean =>
  Option.exists(call.title, (title) => title.includes(MODEL_TOOL) || title === `MCP Tool ${TOOL}` || title === TOOL)

/** What `session/prompt` answers: why the turn stopped and its usage. */
export const PromptAnswer = Schema.Struct({
  stopReason: Schema.String,
  usage: Schema.optionalKey(PromptUsage),
})
export type PromptAnswer = typeof PromptAnswer.Type
