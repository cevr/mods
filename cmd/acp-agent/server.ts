// The acp-agent plugin: agy (Antigravity) as a subagent over ACP
// (@dotfiles/opencode-acp-agent/model): the external agent "agy" the host's
// subagent tool starts, where the host offers that seam, and the `acp_agent`
// tool, whose start runs the same worker. At load it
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
import { SELF } from "@dotfiles/opencode-wake/process/supervise"
import * as OpenCodePool from "@dotfiles/opencode-acp-agent/opencode/pool"
import * as OpenCodeSessions from "@dotfiles/opencode-acp-agent/opencode/sessions"
import * as OpenCodeUsageLog from "@dotfiles/opencode-acp-agent/opencode/usage-log"
import * as ProcessAgents from "@dotfiles/opencode-acp-agent/process/agents"
import * as ProcessSpool from "@dotfiles/opencode-acp-agent/process/spool"
import type { ToolCall, ToolHandle } from "@dotfiles/opencode-acp-agent/transcript"
import { type StepModel, type StepUsage, stepUsageOf } from "@dotfiles/opencode-acp-agent/step"
import { ACP_AGENT, Release } from "@dotfiles/opencode-acp-agent/rpc"
import { type AgyCli, type Agents, type Cells, type EvenPace, Groups, type LoginHomes, type PoolQuota, type Sessions, Sessions as SessionsService, Spool, type UsageLog, type UsageShare } from "@dotfiles/opencode-acp-agent/service"
import * as FilesystemLogins from "@dotfiles/opencode-acp-agent/filesystem/logins"
import * as ProcessCli from "@dotfiles/opencode-acp-agent/process/cli"
import * as FilesystemUsageShare from "@dotfiles/opencode-acp-agent/filesystem/usage-share"
import { ACP_AGENT_TOOL, AcpAgentInput, DESCRIPTION, laneOf } from "@dotfiles/opencode-acp-agent/tool"
import { definitions } from "@dotfiles/opencode-orchestrate/role"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, FileSystem, Layer, Option, Path, Ref, Schema, type Scope, Stream } from "effect"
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

export type Externals = Agents | Cells | Sessions | PoolQuota | UsageLog | Spool | Groups | LoginHomes | AgyCli | EvenPace | UsageShare

/** agy's command line: the option's, else `agy` from PATH. */
const argvOf = (options: Options): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(options.agy), () => ["agy"])

const decodeRelease = Schema.decodeUnknownOption(Release)

/** The external agent's id, as the subagent tool names it. */
export const AGY_AGENT = "agy"

const AGY_DESCRIPTION = [
  "An agy (Antigravity) worker over ACP, on the owner's own agy sign-in and quota: give it a whole task with all the context it needs.",
  "Its one tool is the code cell in its own session. A start the Sabbath, agy's quota or four running agy workers hold waits, and runs when the hold opens.",
].join(" ")

/** One turn of an external agent, as the host's seam hands it (the fork's contract, `ctx.agent.external`). */
interface ExternalTurn {
  readonly sessionID: string
  readonly parentID?: string
  readonly prompt: string
  readonly text: (delta: string) => Effect.Effect<void>
  readonly hold: (input: { readonly reason: string; readonly until: number }) => Effect.Effect<void>
  /** The fork's transcript seam (feat/agy-transcript): absent on an older host, which takes the text alone. */
  readonly reasoning?: (delta: string) => Effect.Effect<void>
  readonly tool?: (call: ToolCall) => Effect.Effect<ToolHandle>
  /** The fork's model and usage of a step (feat/agy-transcript round 2): absent on an older host. */
  readonly model?: (model: StepModel) => Effect.Effect<void>
  readonly usage?: (usage: StepUsage) => Effect.Effect<void>
}

/** What a turn used, as the host takes it: in full on a host that takes the step's model, else input and output. */
export const usageFor = (turn: Pick<ExternalTurn, "model">, spent: Model.Spent): StepUsage | { readonly inputTokens: number; readonly outputTokens: number; readonly cost?: number } => {
  const older = { inputTokens: spent.tokens.input, outputTokens: spent.tokens.output, ...Option.match(spent.cost, { onNone: () => ({}), onSome: (cost) => ({ cost }) }) }
  return Option.match(Option.fromUndefinedOr(turn.model), { onNone: () => older, onSome: () => stepUsageOf(spent.tokens, spent.cost) })
}

/**
 * The seam's registration, read structurally: a host without it has no `external`. `admit` and `release` are the
 * fork's later hooks (feat/quiet-reports): a host that predates them never calls them, and works without them.
 */
type RegisterExternal = (agent: {
  readonly id: string
  readonly description: string
  readonly run: (turn: ExternalTurn) => Effect.Effect<StepUsage | { readonly inputTokens?: number; readonly outputTokens?: number; readonly cost?: number } | void, { readonly message: string }>
  readonly admit: (sessionID: string) => Effect.Effect<{ readonly held?: { readonly reason: string; readonly until: number } }>
  readonly release: (sessionID: string) => Effect.Effect<void>
}) => Effect.Effect<unknown, never, Scope.Scope>

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] })

/** The live services: agy over stdio, the kernel, the host's sessions, the pool's RPC and the plugin's storage. */
export const live = (ctx: Plugin.Context, options: Options, paths: Paths): Layer.Layer<Externals, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> => {
  // The worker's agent and tool, written into a login's agy dir each time a worker starts there (a login may be new).
  const prepare = (geminiDir: string) =>
    writeHome(paths, geminiDir, Option.getOrElse(Option.fromUndefinedOr(options.bun), () => "bun"), definitions.worker.system).pipe(Effect.ignoreCause({ log: true }))
  return (
  Layer.mergeAll(
    ProcessAgents.layer({ argv: argvOf(options), prepare, env: {} }).pipe(
      Layer.provideMerge(OpenCodeGroups.layer(ctx.storage, processes, SELF)),
    ),
    OpenCodeCells.layer(ctx, KNOWLTON),
    OpenCodeSessions.layer(ctx),
    OpenCodePool.layer(ctx),
    OpenCodePool.paceLayer,
    OpenCodeUsageLog.layer(ctx),
    ProcessSpool.layer(paths.spool),
    FilesystemLogins.layer(paths.logins),
    ProcessCli.layer(argvOf(options)),
    FilesystemUsageShare.layer(paths.usage, argvOf(options), processes, SELF),
  )
  )
}

/** The subagent tool, whose start of the agent "agy" may name an agy model. */
const SUBAGENT = "subagent"

/** An agy model as a caller names it: `gemini-4-neon-high`, or with the agent's prefix (`agy/…`, `external/agy/…`). */
export const agyModelOf = (named: string): string => named.trim().replace(/^(?:external\/)?agy\//, "")

/** Where a start's named model waits for its child's first turn: the child, or the parent and the child's title. */
const modelKey = (parent: string, title: string) => `${parent}\u0000${title}`

/** A tool call's input, as an object of JSON fields. */
const decodeCall = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
/** A subagent start of "agy" that names a model. */
const decodeAgyStart = Schema.decodeUnknownOption(
  Schema.Struct({
    agent: Schema.Literal(AGY_AGENT),
    model: Schema.NonEmptyString,
    sessionID: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
  }),
)

const startOf = (input: AcpAgentInput, parent: string): Effect.Effect<Model.StartInput, Tool.Error> => {
  const description = Option.fromUndefinedOr(input.description)
  const prompt = Option.fromUndefinedOr(input.prompt)
  if (Option.isNone(description) || Option.isNone(prompt))
    return Effect.fail(new Tool.Error({ message: 'acp_agent({ action: "start" }) needs description and prompt.' }))
  const cwd = Option.orElse(Option.fromUndefinedOr(input.cwd), () => laneOf(description.value))
  return Effect.succeed({ parent, description: description.value, prompt: prompt.value, cwd, model: Option.map(Option.fromUndefinedOr(input.model), agyModelOf) })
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
      const paths: Paths = { spool: path.join(dir, "spool"), bridge, logins, usage: path.join(dir, "usage") }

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

      // The external agent "agy" on a host that offers the seam (ctx.agent.external): the subagent tool starts it, each
      // turn of its child running here on the same path as an acp_agent start. A host without the seam keeps the tool only.
      const seam: { readonly external?: RegisterExternal } = ctx.agent
      // A subagent start of "agy" that names a model: the host's tool knows only its providers' models and would
      // refuse it, so the model is checked here (an unknown one refused with agy's list), taken off the call, and given
      // to the child's next turn.
      const asked = new Map<string, string>()
      yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(seam.external)), () =>
        ctx.tool.hook("execute.before", (event) => {
          const call = Option.filter(decodeCall(event.input), (fields) => event.tool === SUBAGENT && Option.isSome(decodeAgyStart(fields)))
          return Option.match(Option.flatMap(call, (fields) => Option.map(decodeAgyStart(fields), (start) => ({ fields, start }))), {
            onNone: () => Effect.void,
            onSome: ({ fields, start }) => {
              const named = agyModelOf(start.model)
              return workers.checkModel(Option.some(named)).pipe(
                Effect.mapError((refused) => new Tool.Error({ message: refused.message })),
                Effect.andThen(
                  Effect.sync(() => {
                    const child = Option.filter(Option.fromUndefinedOr(start.sessionID), (id) => id !== "")
                    asked.set(Option.getOrElse(child, () => modelKey(event.sessionID, Option.getOrElse(Option.fromUndefinedOr(start.description), () => ""))), named)
                    event.input = Object.fromEntries(Object.entries(fields).filter(([name]) => name !== "model"))
                  }),
                ),
              )
            },
          })
        }),
      )
      const sessions = Context.get(services, SessionsService)
      /** The model a start named for this child's turn, taken once; none when it named none. */
      const modelOf = (turn: ExternalTurn) =>
        Effect.gen(function* () {
          const byChild = Option.fromUndefinedOr(asked.get(turn.sessionID))
          if (Option.isSome(byChild)) {
            asked.delete(turn.sessionID)
            return byChild
          }
          if (asked.size === 0) return Option.none<string>()
          const title = yield* sessions.info(turn.sessionID).pipe(Effect.map((info) => info.title), Effect.orElseSucceed(() => ""))
          const key = modelKey(Option.getOrElse(Option.fromUndefinedOr(turn.parentID), () => ""), title)
          const byStart = Option.fromUndefinedOr(asked.get(key))
          asked.delete(key)
          return byStart
        })
      // Whether the host calls the seam's admit or release: it then releases each child itself, and the kernel's release
      // call after a stop (and the removed or archived events) are a fallback this host does not need.
      const hostReleases = yield* Ref.make(false)
      const byHost = Ref.set(hostReleases, true)
      const fallback = (sessionID: string) => Effect.when(workers.release(sessionID), Effect.map(Ref.get(hostReleases), (host) => !host))
      yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(seam.external)), (register) =>
        register({
          id: AGY_AGENT,
          description: AGY_DESCRIPTION,
          admit: (sessionID) =>
            Effect.andThen(byHost, workers.admit(sessionID)).pipe(Effect.map(Option.match({ onNone: () => ({}), onSome: (held) => ({ held }) }))),
          release: (sessionID) =>
            Effect.andThen(byHost, workers.release(sessionID)).pipe(Effect.andThen(Effect.logInfo(`acp-agent: the host released ${sessionID}`))),
          run: (turn) =>
            Effect.flatMap(modelOf(turn), (model) =>
              workers.turn({
                sessionID: turn.sessionID,
                parent: Option.fromUndefinedOr(turn.parentID),
                prompt: turn.prompt,
                text: turn.text,
                hold: (reason, until) => turn.hold({ reason, until }),
                ...Option.match(Option.fromUndefinedOr(turn.reasoning), { onNone: () => ({}), onSome: (reasoning) => ({ reasoning }) }),
                ...Option.match(Option.fromUndefinedOr(turn.tool), { onNone: () => ({}), onSome: (tool) => ({ tool }) }),
                ...Option.match(Option.fromUndefinedOr(turn.model), { onNone: () => ({}), onSome: (stepModel) => ({ stepModel }) }),
                ...Option.match(Option.fromUndefinedOr(turn.usage), { onNone: () => ({}), onSome: (stepUsage) => ({ stepUsage }) }),
                model,
              }).pipe(Effect.map((spent) => usageFor(turn, spent))),
            ),
        }),
      )

      yield* ctx.rpc
        .register(ACP_AGENT, {
          lines: () => Effect.map(workers.lines, (lines) => ({ lines })),
          accounts: () => Effect.map(workers.accounts, (accounts) => ({ accounts })),
          release: (input) =>
            Option.match(decodeRelease(input), { onNone: () => Effect.succeed({}), onSome: ({ sessionID }) => Effect.as(fallback(sessionID), {}) }),
        })
        .pipe(Effect.orDie)
      // On a host without the seam's release: a child removed or archived ends the agy it kept, and a stop of an idle
      // child comes through the RPC's `release` (the kernel's call after a stop), as that host tells the plugin of neither.
      yield* ctx.event.subscribe({ types: ["session.deleted", "session.archived"] }).pipe(
        Stream.runForEach((event) => fallback(event.data.sessionID)),
        Effect.ignoreCause,
        Effect.forkScoped({ startImmediately: true }),
      )
    }),
  })

export default make(live)
