// The acp-agent plugin: agy (Antigravity) as a subagent over ACP
// (@dotfiles/opencode-acp-agent/model): the external agent "agy" the host's
// subagent tool starts, a child session like any other's; the plugin offers no
// tool of its own. On a host without that seam it registers nothing. At load it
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
import * as OpenCodeLaw from "@dotfiles/opencode-acp-agent/opencode/law"
import * as OpenCodePool from "@dotfiles/opencode-acp-agent/opencode/pool"
import * as OpenCodeSessions from "@dotfiles/opencode-acp-agent/opencode/sessions"
import * as OpenCodeUsageLog from "@dotfiles/opencode-acp-agent/opencode/usage-log"
import * as ProcessAgents from "@dotfiles/opencode-acp-agent/process/agents"
import * as Models from "@dotfiles/opencode-acp-agent/opencode/models"
import { onlyThroughAgy } from "@dotfiles/opencode-acp-agent/opencode/session-package"
import * as Offers from "@dotfiles/opencode-acp-agent/offers"
import * as ProcessSpool from "@dotfiles/opencode-acp-agent/process/spool"
import type { ToolCall, ToolHandle } from "@dotfiles/opencode-acp-agent/transcript"
import { AGY_PROVIDER, type StepModel, type StepUsage, stepUsageOf } from "@dotfiles/opencode-acp-agent/step"
import { ACP_AGENT, Release } from "@dotfiles/opencode-acp-agent/rpc"
import { type AgyCli, type Agents, type Cells, type EvenPace, Groups, type LoginHomes, type PoolLaw, type PoolQuota, type Sessions, Sessions as SessionsService, Spool, type UsageLog, type UsageShare } from "@dotfiles/opencode-acp-agent/service"
import * as FilesystemLogins from "@dotfiles/opencode-acp-agent/filesystem/logins"
import * as ProcessCli from "@dotfiles/opencode-acp-agent/process/cli"
import * as FilesystemUsageShare from "@dotfiles/opencode-acp-agent/filesystem/usage-share"
import { definitions } from "@dotfiles/opencode-orchestrate/role"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, FileSystem, Layer, Option, Path, Ref, Schedule, Schema, type Scope, Stream } from "effect"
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

export type Externals = Agents | Cells | Sessions | PoolQuota | UsageLog | Spool | Groups | LoginHomes | AgyCli | EvenPace | PoolLaw | UsageShare | Offers.AgyOffers

/** agy's command line: the option's, else `agy` from PATH. */
const argvOf = (options: Options): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(options.agy), () => ["agy"])

const decodeRelease = Schema.decodeUnknownOption(Release)

/** The external agent's id, as the subagent tool names it. */
export const AGY_AGENT = "agy"

const AGY_DESCRIPTION = [
  "An agy (Antigravity) worker over ACP, on the owner's own agy sign-in and quota: give it a whole task with all the context it needs.",
  "Its one tool is the code cell in its own session. A start the Sabbath, agy's quota or sixteen running agy workers hold waits, and runs when the hold opens.",
  'A model is an antigravity entry of the models tool, written providerID/modelID#effort ("antigravity/gemini-4-carbon#high"); a family named with no effort runs the highest effort agy offers.',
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
  /** The model the step was dispatched by (the fork's feat/provider-dispatch): absent on an older host, and by name. */
  readonly selected?: { readonly providerID: string; readonly id: string; readonly variant?: string }
}

/** What a turn used, as the host takes it: in full on a host that takes the step's model, else input and output. */
export const usageFor = (turn: Pick<ExternalTurn, "model">, spent: Model.Spent): StepUsage | { readonly inputTokens: number; readonly outputTokens: number; readonly cost?: number } => {
  const older = { inputTokens: spent.tokens.input, outputTokens: spent.tokens.output, ...Option.match(spent.cost, { onNone: () => ({}), onSome: (cost) => ({ cost }) }) }
  return Option.match(Option.fromUndefinedOr(turn.model), { onNone: () => older, onSome: () => stepUsageOf(spent.tokens, spent.cost) })
}

/**
 * The seam's registration, read structurally: a host without it has no `external`. `admit` and `release` are the
 * fork's later hooks (feat/quiet-reports): a host that predates them never calls them, and works without them.
 * `provider` is the fork's dispatch by model (feat/provider-dispatch): a host that runs the provider's models through
 * this agent answers the provider it granted; an older one ignores it and answers no provider.
 */
type RegisterExternal = (agent: {
  readonly id: string
  readonly description: string
  readonly provider: string
  readonly run: (turn: ExternalTurn) => Effect.Effect<StepUsage | { readonly inputTokens?: number; readonly outputTokens?: number; readonly cost?: number } | void, { readonly message: string }>
  readonly admit: (sessionID: string) => Effect.Effect<{ readonly held?: { readonly reason: string; readonly until: number } }>
  readonly release: (sessionID: string) => Effect.Effect<void>
}) => Effect.Effect<object, never, Scope.Scope>

/**
 * What the models tool says of agy's models. On a host that dispatches by model, what applies inside such a turn: agy
 * runs it in its own loop, given only the turn's text and the model; the chosen agent's prompt, this host's tools and
 * its permissions do not apply there.
 */
export const agyModelsLine = (byModel: boolean): string =>
  Option.match(Option.liftPredicate(byModel, Boolean), {
    onSome: () =>
      'Antigravity: agy\'s models are this provider\'s entries (a family, with the efforts agy offers as its variants); a family with no effort runs the highest effort agy offers. Any agent runs one: a subagent start with model "antigravity/<family>#<effort>", a session\'s picked model, or opencode run -m. agy runs that turn in its own loop: it gets the turn\'s text and the model, not the agent\'s prompt, and uses its own tools and its own permissions, not this host\'s; its quota, its hold and the agy width gate the start.',
    onNone: () =>
      'Antigravity: agy\'s models are this provider\'s entries (a family, with the efforts agy offers as its variants); start one with the subagent tool on agent "agy", model "antigravity/<family>#<effort>", and a family with no effort runs the highest effort agy offers.',
  })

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
    OpenCodeLaw.lawLayer,
    OpenCodeUsageLog.layer(ctx),
    ProcessSpool.layer(paths.spool),
    Offers.layer().pipe(Layer.provideMerge(Layer.merge(ProcessCli.layer(argvOf(options)), FilesystemLogins.layer(paths.logins)))),
    FilesystemUsageShare.layer(paths.usage, argvOf(options), processes, SELF),
  )
  )
}

/** The subagent tool, whose start of the agent "agy" may name an agy model. */
const SUBAGENT = "subagent"

/** An agy model as a caller names it: `gemini-4-neon-high`, or with the agent's prefix (`agy/…`, `external/agy/…`). */
export const agyModelOf = Models.agyModelOf

/** Where a start's named model waits for its child's first turn: the child, or the parent and the child's title. */
const modelKey = (parent: string, title: string) => `${parent}\u0000${title}`

/** A tool call's input, as an object of JSON fields. */
const decodeCall = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
/** A subagent start, as the hook reads the fields it needs to route a model: the agent, the model and the child. */
const decodeStart = Schema.decodeUnknownOption(
  Schema.Struct({
    agent: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    sessionID: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
  }),
)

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

      // What agy offers, as the host's catalogue lists it: this plugin contributes the provider "antigravity" — its
      // model is the family, its variants the efforts agy offers — read from agy's live list (offers.ts, cached
      // briefly) and rebuilt when it moves; the models tool lists it like any other provider's. A host whose provider
      // registry cannot re-list (no `ctx.provider.reload`: the world's sim, which models the pin's older registry) is
      // given no entry, and the tool's own description says so instead of showing a list that never moves.
      const MODELS_TOOL = "opencode_models"
      const registry: { readonly reload?: () => Effect.Effect<void> } = ctx.provider
      const tools: { readonly reload?: () => Effect.Effect<void> } = ctx.tool
      // `in` asks without reading: the world's sim records every read of a name it does not model, and its provider
      // offers no `reload`, so a provider is added only on a host that can list it again when agy's list moves.
      const catalogued = "transform" in ctx.provider && "reload" in ctx.provider
      let offering: Offers.Offers = { models: [] }
      // Whether the host runs agy's models through the agent "agy" whatever agent a session runs (dispatch by model):
      // set by the seam's registration below, which answers the provider it granted.
      let byModel = false
      const agyLine = () => {
        if (offering.models.length === 0) return `Antigravity: ${Option.getOrElse(Option.fromUndefinedOr(offering.why), () => "this host cannot list agy's models")}.`
        return agyModelsLine(byModel)
      }
      if (catalogued) {
        // The first list is read now, briefly bounded, so the models tool answers from the first call; a read that does
        // not answer leaves the list empty and the loop's next tick reads it.
        const first = Context.get(services, Offers.AgyOffers)
        const read = yield* first.offers.pipe(Effect.timeoutOption("10 seconds"), Effect.orElseSucceed(() => Option.none<Offers.Offers>()))
        offering = Option.getOrElse(read, () => offering)
        yield* ctx.provider.transform((editor) => {
          editor.add(Models.providerOf(offering.models, (providerID, modelID) => Option.fromUndefinedOr(editor.get(providerID)?.models.get(modelID))))
        })
        yield* ctx.tool.transform((editor) => editor.update(MODELS_TOOL, (tool) => {
          tool.description = `${tool.description}\n\n${agyLine()}`
        }))
        const offers = Context.get(services, Offers.AgyOffers)
        // agy's list moves only sometimes: the catalogues are rebuilt (and the tool's line with them) when it does.
        yield* Effect.gen(function* () {
          const now = yield* offers.offers
          if (now.models.join("\n") === offering.models.join("\n") && now.why === offering.why) return
          offering = now
          yield* Option.match(Option.fromUndefinedOr(registry.reload), { onNone: () => Effect.void, onSome: (reload) => reload() })
          yield* Option.match(Option.fromUndefinedOr(tools.reload), { onNone: () => Effect.void, onSome: (reload) => reload() })
        }).pipe(Effect.repeat(Schedule.spaced(Offers.NOTHING_KEPT_MS)), Effect.ignoreCause, Effect.forkScoped)
      }

      // The external agent "agy" on a host that offers the seam (ctx.agent.external): the subagent tool starts it, each
      // turn of its child running here. A host without the seam starts no agy worker.
      const seam: { readonly external?: RegisterExternal } = ctx.agent
      // A subagent start that names a model: an agy model is checked here (an unknown one refused with agy's list, a
      // variant agy does not offer with the efforts it does), taken off the call the host's tool would refuse (it knows
      // only its providers' models), and given to the child's next turn. An antigravity model on an agent that is not
      // agy is refused here, with the way to run it: the host has no provider that runs agy's models. On a host that
      // dispatches by model none of that holds: the start keeps its model on any agent, the host hands the child's turn
      // to agy with that model, and the check here only words a refusal in agy's terms.
      const asked = new Map<string, string>()
      yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(seam.external)), () =>
        ctx.tool.hook("execute.before", (event) => {
          if (event.tool !== SUBAGENT) return Effect.void
          const call = Option.flatMap(decodeCall(event.input), (fields) => Option.map(decodeStart(fields), (start) => ({ fields, start })))
          return Option.match(call, {
            onNone: () => Effect.void,
            onSome: ({ fields, start }) => {
              const model = (start.model ?? "").trim()
              const antigravity = model.startsWith(`${AGY_PROVIDER}/`)
              if (start.agent !== AGY_AGENT && !antigravity) return Effect.void
              if (start.agent !== AGY_AGENT && !byModel) return Effect.fail(new Tool.Error({ message: onlyThroughAgy(model) }))
              if (model === "") return Effect.void
              const named = agyModelOf(model)
              // A start may arrive before the first read has landed: it waits for the one list, so no model is refused
              // for a list the plugin had not read yet.
              const offers = Context.get(services, Offers.AgyOffers)
              const known = Effect.gen(function* () {
                if (offering.models.length > 0) return offering
                offering = yield* offers.offers
                return offering
              })
              return Effect.flatMap(known, (current) => {
                if (current.models.length === 0) return checked(Models.Resolution.cases.Model.make({ id: named }))
                return checked(Models.resolveNamed(named, current.models))
              })
              function checked(resolution: Models.Resolution) {
                if (resolution._tag === "Refused") return Effect.fail(new Tool.Error({ message: resolution.message }))
                const run = workers.checkModel(Option.some(resolution.id)).pipe(Effect.mapError((refused) => new Tool.Error({ message: refused.message })), Effect.as(resolution.id))
                return run.pipe(
                  Effect.map((id) => {
                    // A host that dispatches by model keeps a model it lists (`antigravity/…`) and hands it to the
                    // child's turn (`turn.selected`); any other name for an agy model is ours to carry, as before.
                    if (byModel && antigravity) return
                    const child = Option.filter(Option.fromUndefinedOr(start.sessionID), (child) => child !== "")
                    asked.set(Option.getOrElse(child, () => modelKey(event.sessionID, Option.getOrElse(Option.fromUndefinedOr(start.description), () => ""))), id)
                    event.input = Object.fromEntries(Object.entries(fields).filter(([name]) => name !== "model"))
                  }),
                )
              }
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
      /**
       * The agy id this turn runs: on a turn the host dispatched by an antigravity model, the one that model and its
       * variant name (refused, failing the turn, when agy no longer offers it); else the one a start named (`modelOf`).
       */
      const selectedOf = (turn: ExternalTurn) =>
        Option.match(Option.filter(Option.fromUndefinedOr(turn.selected), (selected) => selected.providerID === AGY_PROVIDER), {
          onNone: () => modelOf(turn),
          onSome: (selected) => {
            const named = Option.match(Option.fromUndefinedOr(selected.variant), { onNone: () => selected.id, onSome: (variant) => `${selected.id}#${variant}` })
            const offers = Context.get(services, Offers.AgyOffers)
            return Effect.gen(function* () {
              const current = yield* Option.match(Option.liftPredicate(offering, (listed) => listed.models.length > 0), { onSome: Effect.succeed, onNone: () => offers.offers })
              // No list to read it against: agy's own id for the family and effort (`gemini-4-neon-high`).
              if (current.models.length === 0) return Option.some(Option.match(Option.fromUndefinedOr(selected.variant), { onNone: () => selected.id, onSome: (variant) => `${selected.id}-${variant}` }))
              const resolution = Models.resolveNamed(named, current.models)
              if (resolution._tag === "Refused") return yield* Effect.fail({ message: resolution.message })
              return Option.some(resolution.id)
            })
          },
        })
      // Whether the host calls the seam's admit or release: it then releases each child itself, and the kernel's release
      // call after a stop (and the removed or archived events) are a fallback this host does not need.
      const hostReleases = yield* Ref.make(false)
      const byHost = Ref.set(hostReleases, true)
      const fallback = (sessionID: string) => Effect.when(workers.release(sessionID), Effect.map(Ref.get(hostReleases), (host) => !host))
      const registered = yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(seam.external)), (register) =>
        register({
          id: AGY_AGENT,
          description: AGY_DESCRIPTION,
          provider: AGY_PROVIDER,
          admit: (sessionID) =>
            Effect.andThen(byHost, workers.admit(sessionID)).pipe(Effect.map(Option.match({ onNone: () => ({}), onSome: (held) => ({ held }) }))),
          release: (sessionID) =>
            Effect.andThen(byHost, workers.release(sessionID)).pipe(Effect.andThen(Effect.logInfo(`acp-agent: the host released ${sessionID}`))),
          run: (turn) =>
            Effect.flatMap(selectedOf(turn), (model) =>
              workers.turn({
                sessionID: turn.sessionID,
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
      // A host that dispatches by model answers the provider it granted (`in` asks without reading, as above); the
      // models tool's line then says what such a turn is, rebuilt now that it is known.
      byModel = registered.some((registration) => "provider" in registration && registration.provider === AGY_PROVIDER)
      if (byModel && catalogued) yield* Option.match(Option.fromUndefinedOr(tools.reload), { onNone: () => Effect.void, onSome: (reload) => reload() })

      yield* ctx.rpc
        .register(ACP_AGENT, {
          lines: () => Effect.map(workers.lines, (lines) => ({ lines })),
          accounts: () => Effect.map(workers.accounts, (accounts) => ({ accounts })),
          turns: () => Effect.map(workers.turns, (turns) => ({ turns })),
          admission: () => workers.quote,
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
