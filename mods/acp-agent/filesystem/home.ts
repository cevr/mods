// The worker's agy home on disk (../home.ts): its agent, whose prompt is the
// worker prompt, and its one tool server, `<bun> <bridge> <spool>`. The home
// is the plugin's own folder (mode 700); agy keeps its sign-in elsewhere.
import { Effect, FileSystem, Path, Schema } from "effect"
import { AGENT, agentMarkdown, McpConfig, mcpConfig } from "../home.ts"

/** Where the plugin keeps its files: agy's `--gemini-dir`, the spool, and the bridge program agy starts. */
export interface Paths {
  readonly geminiDir: string
  readonly spool: string
  readonly bridge: string
  /** The agy logins' parent folder (filesystem/logins.ts): each login's home, agy's HOME. */
  readonly logins: string
}

const encodeConfig = Schema.encodeSync(Schema.fromJsonString(McpConfig))

/** Write the worker's agy home: its agent (with `prompt`) and its one tool server, the bridge on `paths.spool`, run by `bun`. */
export const writeHome = Effect.fn("AcpAgent.writeHome")(function* (paths: Paths, bun: string, prompt: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const agentDir = path.join(paths.geminiDir, "config", "agents", AGENT)
  yield* fs.makeDirectory(agentDir, { recursive: true, mode: 0o700 })
  yield* fs.makeDirectory(paths.spool, { recursive: true, mode: 0o700 })
  yield* fs.writeFileString(path.join(agentDir, "agent.md"), agentMarkdown(prompt))
  yield* fs.writeFileString(path.join(paths.geminiDir, "config", "mcp_config.json"), `${encodeConfig(mcpConfig([bun, paths.bridge, paths.spool], {}))}\n`)
})
