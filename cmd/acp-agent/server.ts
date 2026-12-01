// The acp-agent plugin: the `acp_agent` tool, which runs agy (Antigravity)
// as a subagent over ACP (@dotfiles/opencode-acp-agent/model). At load it
// writes the worker's agy home (its agent, prompt and one tool server, the
// bridge beside this file) and serves the spool the bridge hands cell calls
// through. Every worker runs in the plugin's scope: the server's stop ends
// each worker's agy process group.
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { type Paths, writeHome } from "@dotfiles/opencode-acp-agent/filesystem/home"
import * as Model from "@dotfiles/opencode-acp-agent/model"
import * as OpenCodeCells from "@dotfiles/opencode-acp-agent/opencode/cells"
import * as OpenCodeGroups from "@dotfiles/opencode-acp-agent/opencode/groups"
import { processes } from "@dotfiles/opencode-wake/process/handle-processes"
import * as OpenCodePool from "@dotfiles/opencode-acp-agent/opencode/pool"
import * as OpenCodeSessions from "@dotfiles/opencode-acp-agent/opencode/sessions"
import * as OpenCodeUsageLog from "@dotfiles/opencode-acp-agent/opencode/usage-log"
import * as ProcessAgents from "@dotfiles/opencode-acp-agent/process/agents"
import * as ProcessSpool from "@dotfiles/opencode-acp-agent/process/spool"
import { ACP_AGENT } from "@dotfiles/opencode-acp-agent/rpc"
import { type AgyCli, type Agents, type Cells, type EvenPace, Groups, type LoginHomes, type PoolQuota, type Sessions, Spool, type UsageLog } from "@dotfiles/opencode-acp-agent/service"
import * as FilesystemLogins from "@dotfiles/opencode-acp-agent/filesystem/logins"
import * as ProcessCli from "@dotfiles/opencode-acp-agent/process/cli"
import { ACP_AGENT_TOOL, AcpAgentInput, DESCRIPTION, laneOf } from "@dotfiles/opencode-acp-agent/tool"
import { definitions } from "@dotfiles/opencode-orchestrate/role"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"

export const Options = Schema.Struct({
  /** agy's command line (default `agy`, from PATH). */
  agy: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The command that runs the bridge (default `bun`, from PATH). */
  bun: Schema.optionalKey(Schema.String),
  /** The folder for the worker's agy home and the spool (default the state folder's `opencode-acp-agent`). */
  dir: Schema.optionalKey(Schema.String),
  /** The agy logins' parent folder, one home per login (default the state folder's `opencode-agy`). */
  logins: Schema.optionalKey(Schema.String),
})
export type Options = typeof Options.Type

export type Externals = Agents | Cells | Sessions | PoolQuota | UsageLog | Spool | Groups | LoginHomes | AgyCli | EvenPace

/** agy's command line: the option's, else `agy` from PATH. */
const argvOf = (options: Options): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(options.agy), () => ["agy"])

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] })

/** The live services: agy over stdio, the kernel, the host's sessions, the pool's RPC and the plugin's storage. */
export const live = (ctx: Plugin.Context, options: Options, paths: Paths): Layer.Layer<Externals, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> => {
  // The worker's agent and tool, written into a login's agy dir each time a worker starts there (a login may be new).
  const prepare = (geminiDir: string) =>
    writeHome(paths, geminiDir, Option.getOrElse(Option.fromUndefinedOr(options.bun), () => "bun"), definitions.worker.system).pipe(Effect.ignoreCause({ log: true }))
  return (
  Layer.mergeAll(
    ProcessAgents.layer({ argv: argvOf(options), prepare, env: {} }).pipe(
      Layer.provideMerge(OpenCodeGroups.layer(ctx.storage, processes)),
    ),
    OpenCodeCells.layer(ctx, KNOWLTON),
    OpenCodeSessions.layer(ctx),
    OpenCodePool.layer(ctx),
    OpenCodePool.paceLayer,
    OpenCodeUsageLog.layer(ctx),
    ProcessSpool.layer(paths.spool),
    FilesystemLogins.layer(paths.logins),
    ProcessCli.layer(argvOf(options)),
  )
  )
}

const startOf = (input: AcpAgentInput, parent: string): Effect.Effect<Model.StartInput, Tool.Error> => {
  const description = Option.fromUndefinedOr(input.description)
  const prompt = Option.fromUndefinedOr(input.prompt)
  if (Option.isNone(description) || Option.isNone(prompt))
    return Effect.fail(new Tool.Error({ message: 'acp_agent({ action: "start" }) needs description and prompt.' }))
  const cwd = Option.orElse(Option.fromUndefinedOr(input.cwd), () => laneOf(description.value))
  return Effect.succeed({ parent, description: description.value, prompt: prompt.value, cwd })
}

/** What the tool does with one call. */
export const act = Effect.fn("AcpAgent.act")(function* (workers: typeof Model.Workers.Service, input: AcpAgentInput, parent: string) {
  if (input.action === "list") {
    const rows = yield* workers.list(parent)
    const usage = yield* workers.lines
    if (rows.length === 0) return text(["No agy workers in this session.", ...usage].join("\n"))
    return text([...rows.map((row) => `${row.sessionID}  ${row.state}  ${row.model}  ${row.description}  ${row.note}`), ...usage].join("\n"))
  }
  if (input.action === "stop") {
    const sessionID = Option.fromUndefinedOr(input.sessionID)
    if (Option.isNone(sessionID)) return yield* new Tool.Error({ message: 'acp_agent({ action: "stop" }) needs sessionID.' })
    return text(yield* workers.stop(parent, sessionID.value))
  }
  const started = yield* workers.start(yield* startOf(input, parent)).pipe(Effect.mapError((failed) => new Tool.Error({ message: failed.message })))
  return {
    ...text(started.output),
    metadata: { sessionID: started.sessionID, status: started.status },
  }
})

export const make = <R>(externals: (ctx: Plugin.Context, options: Options, paths: Paths) => Layer.Layer<Externals, never, R>) =>
  Plugin.define({
    id: ACP_AGENT.id,
    effect: Effect.fn("AcpAgent.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and its decode error says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(Option.getOrElse(Option.fromUndefinedOr(ctx.options), () => ({}))).pipe(Effect.orDie)
      const path = yield* Path.Path
      const dir = Option.getOrElse(Option.fromUndefinedOr(options.dir), () => path.join(TuiDirs.dirs().state, "opencode-acp-agent"))
      const bridge = yield* path.fromFileUrl(new URL("./bridge.ts", import.meta.url)).pipe(Effect.orDie)
      const logins = yield* Option.match(Option.fromUndefinedOr(options.logins), { onNone: () => FilesystemLogins.defaultParent, onSome: Effect.succeed })
      const paths: Paths = { spool: path.join(dir, "spool"), bridge, logins }

      const services = yield* Layer.build(Layer.provideMerge(Model.layer(), externals(ctx, options, paths)))
      const workers = Context.get(services, Model.Workers)
      yield* Context.get(services, Spool).serve(workers.owns, workers.answer)
      // Groups a server that died left running end now, in the background: a load never waits on them.
      yield* Effect.forkScoped(Context.get(services, Groups).reap)

      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: ACP_AGENT_TOOL,
          description: DESCRIPTION,
          input: AcpAgentInput,
          options: { codemode: false },
          execute: (input, context) => act(workers, input, context.sessionID),
        })
      })

      yield* ctx.rpc.register(ACP_AGENT, { lines: () => Effect.map(workers.lines, (lines) => ({ lines })), accounts: () => Effect.map(workers.accounts, (accounts) => ({ accounts })) }).pipe(Effect.orDie)
    }),
  })

export default make(live)
