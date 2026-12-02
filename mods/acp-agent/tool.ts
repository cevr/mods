// The `acp_agent` tool: start an agy worker as a subagent, list or stop one.
// A start answers at once in the subagent tool's shape (`sessionID`, `status`
// `running` or `latched`, `output`), and the worker's last answer comes back
// as a `<background-result kind="subagent">`, as a subagent's does.
import { Option, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"

export const ACP_AGENT_TOOL = "acp_agent"

export const AcpAgentInput = toolInput(
  Schema.Struct({
    action: Schema.Literals(["start", "list", "stop"]).annotate({
      description: 'start: an agy worker on `prompt`; list: this session\'s agy workers; stop: one, by `sessionID` (its agy process ends).',
    }),
    agent: Schema.optionalKey(Schema.Literal("agy")).annotate({ description: "The ACP agent: agy (Antigravity), the only one." }),
    description: Schema.optionalKey(Schema.String).annotate({ description: "Start: a short label, as the subagent tool's (`worker <unit> r1 — what (lane: <path>)`)." }),
    prompt: Schema.optionalKey(Schema.String).annotate({ description: "Start: the task, with all the context it needs." }),
    cwd: Schema.optionalKey(Schema.String).annotate({ description: "Start: the folder it works in (its lane); default the description's `(lane: <path>)`, else this session's folder." }),
    sessionID: Schema.optionalKey(Schema.String).annotate({ description: "Stop: the worker's sessionID, as start answered it." }),
    model: Schema.optionalKey(Schema.String).annotate({ description: "Start: the agy model it runs on (`gemini-4-neon-high`, say); default agy's own. One agy does not offer is refused with the list it offers." }),
  }),
)
export type AcpAgentInput = typeof AcpAgentInput.Type

export const DESCRIPTION = [
  "Run an agy (Antigravity) worker as a subagent, over the Agent Client Protocol, on the owner's own agy sign-in and quota.",
  "Its one tool is the code cell (the kernel) in its own child session, so it works through the same tools, guard and Sabbath as any subagent; agy's own prompt and tools are replaced by the worker prompt.",
  '- { action: "start", description, prompt, cwd?, model? }: answers at once with { sessionID, status: "running" | "latched", output }; a held start (the Sabbath, agy\'s quota used up, or four agy workers already running) latches and starts by itself. Its result arrives as a <background-result kind="subagent"> message: do not poll or wait for it.',
  '- { action: "list" }: this session\'s agy workers, their state and model.',
  '- { action: "stop", sessionID }: stops one; its agy process ends.',
  "Use it only when asked for agy; it is not a default subagent.",
].join("\n")

const LANE = /\(lane:\s*([^)]+)\)/

/** The lane a description names in the orchestrate form `(lane: <path>)`, when it names one. */
export const laneOf = (description: string): Option.Option<string> =>
  Option.fromNullishOr(LANE.exec(description)).pipe(
    Option.flatMap((match) => Option.fromUndefinedOr(match[1])),
    Option.map((lane) => lane.trim()),
  )
