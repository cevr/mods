// The tool server agy starts for a worker (cmd/acp-agent/bridge.ts) speaks
// MCP over stdio (newline-framed JSON-RPC): it offers one tool, the cell,
// and hands each call to the plugin through the spool. This file decides
// what each incoming message asks, as plain values.
import { Option, Schema } from "effect"
import type { Message } from "./acp.ts"
import { TOOL, TOOL_DESCRIPTION } from "./home.ts"
import { CONVERSATION_META } from "./spool.ts"

/** The MCP protocol version this server answers with when agy names none. */
export const MCP_VERSION = "2025-06-18"

/** The cell tool as `tools/list` lists it. */
export const toolListing = {
  name: TOOL,
  description: TOOL_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: { code: { type: "string", description: "TypeScript to run in your persistent cell; its last expression is the value returned." } },
    required: ["code"],
  },
} as const

/** What a message asks of the server: an answer now, a cell call to run, or nothing (a notification). */
export const Asked = Schema.TaggedUnion({
  Answer: { reply: Schema.Json },
  Cell: { id: Schema.Union([Schema.Finite, Schema.String]), code: Schema.String, conversationId: Schema.String },
  Nothing: {},
})
export type Asked = typeof Asked.Type

const CallParams = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optionalKey(Schema.Struct({ code: Schema.optionalKey(Schema.String) })),
  _meta: Schema.optionalKey(Schema.Struct({ [CONVERSATION_META]: Schema.optionalKey(Schema.String) })),
})
const decodeCall = Schema.decodeUnknownOption(CallParams)
const InitParams = Schema.Struct({ protocolVersion: Schema.optionalKey(Schema.String) })
const decodeInit = Schema.decodeUnknownOption(InitParams)

const answer = (id: number | string, result: Schema.Json) => Asked.cases.Answer.make({ reply: { jsonrpc: "2.0", id, result } })
const refuse = (id: number | string, message: string) => Asked.cases.Answer.make({ reply: { jsonrpc: "2.0", id, error: { code: -32601, message } } })

/** A tool result for MCP: the cell's text, an error when it failed. */
export const toolResult = (ok: boolean, text: string): Schema.Json => ({ content: [{ type: "text", text }], isError: !ok })

/** What `message` asks. */
export const ask = (message: Message): Asked =>
  Option.match(Option.fromUndefinedOr(message.id), {
    onNone: () => Asked.cases.Nothing.make({}),
    onSome: (id) => askWith(id, message),
  })

const askWith = (id: number | string, message: Message): Asked => {
  if (message.method === "initialize") {
    const version = Option.getOrElse(Option.flatMap(decodeInit(message.params), (params) => Option.fromUndefinedOr(params.protocolVersion)), () => MCP_VERSION)
    return answer(id, { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "acp-agent", version: "1.0.0" } })
  }
  if (message.method === "tools/list") return answer(id, { tools: [toolListing] })
  if (message.method === "ping") return answer(id, {})
  if (message.method !== "tools/call") return refuse(id, `This server offers no ${String(message.method)}.`)
  return Option.match(decodeCall(message.params), {
    onNone: () => answer(id, toolResult(false, "The call did not decode.")),
    onSome: (call) => {
      if (call.name !== TOOL) return answer(id, toolResult(false, `No tool named ${call.name}; the one tool is ${TOOL}.`))
      const code = Option.flatMap(Option.fromUndefinedOr(call.arguments), (args) => Option.fromUndefinedOr(args.code))
      const conversation = Option.flatMap(Option.fromUndefinedOr(call._meta), (meta) => Option.fromUndefinedOr(meta[CONVERSATION_META]))
      if (Option.isNone(code)) return answer(id, toolResult(false, "The cell needs `code`."))
      return Asked.cases.Cell.make({ id, code: code.value, conversationId: Option.getOrElse(conversation, () => "") })
    },
  })
}
