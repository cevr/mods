// The worker's agy config, written into a login's agy dir (`<home>/.gemini`, where agy also keeps
// that login's sign-in): its agent, whose prompt is the worker prompt, and its one tool server,
// `<bun> <bridge> <spool>`.
import { Effect, FileSystem, Path, Schema } from "effect"
import { AGENT, agentMarkdown, McpConfig, mcpConfig } from "../home.ts"

/** Where the plugin keeps its files: the spool and the bridge program agy starts, and the logins. */
export interface Paths {
  readonly spool: string
  readonly bridge: string
  /** The agy logins' parent folder (filesystem/logins.ts): each login's home, agy's HOME. */
  readonly logins: string
  /** The logins' last `/usage` readings, shared by every instance of the plugin on the host (filesystem/usage-share.ts). */
  readonly usage: string
}

const encodeConfig = Schema.encodeSync(Schema.fromJsonString(McpConfig))

/** Write the worker's config into the agy dir `geminiDir`: its agent (with `prompt`) and its one tool server, the bridge on `paths.spool`, run by `bun`. */
export const writeHome = Effect.fn("AcpAgent.writeHome")(function* (paths: Paths, geminiDir: string, bun: string, prompt: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const agentDir = path.join(geminiDir, "config", "agents", AGENT)
  yield* fs.makeDirectory(agentDir, { recursive: true, mode: 0o700 })
  yield* fs.makeDirectory(paths.spool, { recursive: true, mode: 0o700 })
  yield* fs.writeFileString(path.join(agentDir, "agent.md"), agentMarkdown(prompt))
  yield* fs.writeFileString(path.join(geminiDir, "config", "mcp_config.json"), `${encodeConfig(mcpConfig([bun, paths.bridge, paths.spool], {}))}\n`)
})
