// The files that make agy a worker with one tool, written into the
// `--gemini-dir` it runs on (measured on agy 1.5.21, see the README's agy
// over ACP section):
// - `config/agents/<AGENT>/agent.md`: a custom agent that leaves out agy's
//   default prompt sections and built-in tools (`excludeDefaultComponents`)
//   and lists none of the registry's (`tools: []`); its H1 body is the worker
//   prompt, with the tool named, since agy then describes no MCP server.
// - `config/mcp_config.json`: the one server, its one tool enabled and loaded
//   eagerly, so the model calls it directly as `mcp_<SERVER>_<TOOL>`. A server
//   passed in ACP's `session/new` reaches a custom agent only through agy's
//   dispatcher, which refuses it as not enabled.
import { Schema } from "effect"

/**
 * The environment every agy the plugin starts runs in, for the login whose home is `home`: agy's HOME is the login's
 * folder (agy's print mode, `-p /usage` and the sign-in, takes no `--gemini-dir`: measured, agy 1.5.21 says "flags
 * provided but not defined: -gemini-dir"), and agy keeps its sign-in in a file there, never in a keychain. Without
 * it agy goes to macOS's keychain through /usr/bin/security, which with HOME set to a folder that has no keychain
 * raises the "A keychain cannot be found" dialog on the owner's screen when it stores a sign-in; with it agy logs
 * "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set" (measured, agy 1.5.21).
 */
export const loginEnv = (home: string) =>
  ({
    HOME: home,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  }) satisfies Readonly<Record<string, string>>

/** The custom agent's name, as `agy acp --agent` takes it. */
export const AGENT = "ergo-worker"
/** The MCP server's name in the agent's config. */
export const SERVER = "ergo"
/** The one tool the server offers. */
export const TOOL = "cell"
/** The tool as the model sees it. */
export const MODEL_TOOL = `mcp_${SERVER}_${TOOL}`

/** The tool's words: what the model reads when it lists the tool. */
export const TOOL_DESCRIPTION =
  "Run TypeScript in your persistent code cell and get its value back. Inside it, `tools.<name>(input)` calls the host's tools (shell, read, patch, write and the rest); `tools.docs(name)` gives one tool's words."

const TOOL_NOTE = [
  `Your one tool is the code cell, \`${MODEL_TOOL}\`, with arguments { "code": "<TypeScript>" }.`,
  "It runs the code in a persistent TypeScript cell and returns the cell's value; `await tools.shell({ command })`, `tools.read`, `tools.patch` and the host's other tools are reached from inside it.",
  "Do the work through the cell, then end your turn with your result.",
].join(" ")

/** agent.md for a worker whose system prompt is `prompt`. */
export const agentMarkdown = (prompt: string): string =>
  [
    "---",
    `name: ${AGENT}`,
    "description: An orchestrate worker whose one tool is the code cell.",
    "mainAgent: true",
    "subagent: false",
    "excludeDefaultComponents: true",
    "inheritMcp: true",
    "tools: []",
    "---",
    "# Worker",
    "",
    prompt.trim(),
    "",
    "# Your tool",
    "",
    TOOL_NOTE,
    "",
  ].join("\n")

/** The MCP server agy starts for every session on this home: `argv`, with `env`. */
export const McpConfig = Schema.Struct({
  mcpServers: Schema.Record(
    Schema.String,
    Schema.Struct({
      command: Schema.String,
      args: Schema.Array(Schema.String),
      env: Schema.Record(Schema.String, Schema.String),
      enabledTools: Schema.Array(Schema.String),
      tools: Schema.Record(Schema.String, Schema.Struct({ eager: Schema.Boolean })),
    }),
  ),
})
export type McpConfig = typeof McpConfig.Type

/** mcp_config.json naming the one server: its command, arguments and environment. */
export const mcpConfig = (argv: ReadonlyArray<string>, env: Readonly<Record<string, string>>): McpConfig => ({
  mcpServers: {
    [SERVER]: {
      command: argv.slice(0, 1).join(""),
      args: argv.slice(1),
      env: { ...env },
      enabledTools: [TOOL],
      tools: { [TOOL]: { eager: true } },
    },
  },
})
