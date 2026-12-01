// How the tool server agy starts (cmd/acp-agent/bridge.ts) hands a cell call
// to the plugin and gets its answer: one file per call in a spool folder. The
// bridge writes `<id>.call.json` (by a rename, so it is whole when seen); the
// plugin runs it and writes `<id>.reply.json` the same way; the bridge reads
// and deletes the reply. agy names the conversation in each call's `_meta`
// (`antigravity.google/conversation_id`, its ACP session id), which is how
// the plugin knows the worker, and so the subagent, the call belongs to.
import { Option, Schema } from "effect"

/** A cell call: its id, the agy conversation it came from, and the code. */
export const Call = Schema.Struct({ id: Schema.String, conversationId: Schema.String, code: Schema.String })
export type Call = typeof Call.Type

/** A call's answer: the cell's value as text, or why it failed. */
export const Reply = Schema.Struct({ id: Schema.String, ok: Schema.Boolean, text: Schema.String })
export type Reply = typeof Reply.Type

export const CALL_SUFFIX = ".call.json"
export const REPLY_SUFFIX = ".reply.json"
/** The `_meta` key agy puts the conversation in. */
export const CONVERSATION_META = "antigravity.google/conversation_id"

/** A call's file name. */
export const callFile = (id: string): string => `${id}${CALL_SUFFIX}`
/** A reply's file name. */
export const replyFile = (id: string): string => `${id}${REPLY_SUFFIX}`
/** The call id a call file's name carries, when it is one. */
export const callIdOf = (name: string): Option.Option<string> =>
  Option.map(Option.liftPredicate(name, (file: string) => file.endsWith(CALL_SUFFIX)), (file) => file.slice(0, -CALL_SUFFIX.length))

/** A reply or call as the text written to its file. */
export const encodeCall = Schema.encodeSync(Schema.fromJsonString(Call))
export const encodeReply = Schema.encodeSync(Schema.fromJsonString(Reply))
export const decodeCall = Schema.decodeUnknownOption(Schema.fromJsonString(Call))
export const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply))
