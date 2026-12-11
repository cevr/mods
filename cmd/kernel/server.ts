/**
 * The code kernel as an OpenCode server plugin. The composition root: it decodes the options, builds the model
 * (`@dotfiles/opencode-kernel/model`) on one implementation of each contract
 * in `@dotfiles/opencode-kernel/service`, and registers the `kernel` tool.
 *
 * - `kernel({ code, reset? })` runs TypeScript in a Bun worker that lives as
 *   long as its session, so top-level bindings persist between calls. The
 *   result is what the code printed, then its last expression's value.
 * - Inside the code, `await tools.<id>(input)` runs another OpenCode tool
 *   (`@dotfiles/opencode-kernel/opencode/toolbox`); an image in its result
 *   reaches the cell as a marker.
 * - `attach(...paths)` in the code shows image files to the model: the result's
 *   content is the text, then one file part per image as a data URI, which
 *   OpenCode resizes to the model's limits. A path that is not an image, is
 *   missing or is over 20 MB is a line in the text.
 * - One worker per session, started on the first call. It is killed when the
 *   session is deleted, after `idleMs` without a call, on abort, and past the
 *   compute limit. After every call the bindings that hold data are stored
 *   under the session as structured clones (worker/codec.ts); a new
 *   worker starts with them, and `reset` drops them.
 * - With `codeOnly` (the default) the kernel is the agent's runtime, as Prime
 *   Agent's REPL is: the model is offered the kernel alone, its description
 *   lists every other tool on a line with its input (frozen per session at
 *   its first request; a later change in the tools is a message, never a new
 *   description: ../../mods/kernel/frozen.ts), and a cell's call runs through the
 *   registry's hooks, so `tools.subagent` passes the orchestrate guard, pace
 *   and Sabbath. Deny `kernel` to an agent to give it its usual tools. Needs
 *   the fork's `options.runtime`. The tools `direct` names are offered beside
 *   it with their own definitions (the runtime's `direct`), left off its
 *   list, and still reached from a cell; the set is frozen per session too.
 * - `tools.subagent(input)` in a cell resolves to a live handle whose methods
 *   read and stop the subagent (mods/kernel/worker/subagent-handle.ts),
 *   through the `subagents` tool the plugin adds beside the kernel: a session
 *   lists, reads and stops its own subagents, and only its own
 *   (mods/kernel/subagents.ts). A stop is the host's own session interrupt.
 * - Each call's time, from its arrival to its answer, is kept per session for
 *   the last hour (../../mods/kernel/cell-time.ts), in the plugin's storage so
 *   a restart keeps it. The `time({ sessionIDs })` RPC (`KERNEL_TIME`) answers
 *   each session's share of the hour in cells; a root over 15% is told so, at
 *   most once an hour, in a message that waits for its next turn.
 * - Without `codeOnly` it is a direct tool beside the others (`codemode:
 *   false`), whose calls skip the hooks; with `denyExecute`, every agent the
 *   plugins define denies code mode's `execute`.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `idleMs`: kill a session's worker after this long without a call; default 1,800,000 (30 min).
 * - `timeoutMs`: a call's compute limit, paused while its tool calls run; default 30,000.
 * - `viewChars`: the characters of output the model sees per call; default 8,000.
 * - `codeOnly`: make the kernel the agents' only tool; default true.
 * - `denyExecute`: without `codeOnly`, deny code mode's `execute` to every agent; default true.
 * - `direct`: with `codeOnly`, the tool ids offered beside the kernel; default the memory tools (`DIRECT`).
 * - `engine`: what runs the cells, `"bun"` (the default: a Bun worker, TypeScript) or `"luau"` (a worker that
 *   speaks the line-JSON protocol, ../../mods/kernel/worker/line-json-workers.ts: Luau, with its own description).
 * - `engines`: an engine per agent, e.g. `{ "luau": "luau" }`; `"psychoscript"` is a spike engine (Bun's frames and
 *   host, its cells in a psychoscript session: ../../mods/kernel/worker/psycho.ts), never a default; `engine` is every other agent's. A session takes its
 *   agent's engine the first time the plugin sees it (its first request or kernel call) and keeps it; a subagent's
 *   session follows its own agent. Each session reads its own engine's description and input (the request hooks).
 * - `worker`: with `engine: "luau"` or an agent mapped to `"luau"`, the worker's command as an argv list (program
 *   first); required there.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, type JsonSchema, Layer, Option, Predicate, Schema, Stream } from "effect"
import { description, kernelInputOf, useCodeOf } from "@dotfiles/opencode-kernel/description"
import { Engine, enginesIn, enginesOf, guardForeign, routedSnapshots, routedWorkers, SessionEngines } from "@dotfiles/opencode-kernel/engine"
import * as Frozen from "@dotfiles/opencode-kernel/frozen"
import type { Reply } from "@dotfiles/opencode-kernel/attachment"
import type { Reached } from "@dotfiles/opencode-kernel/tools"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as Model from "@dotfiles/opencode-kernel/model"
import * as Operations from "@dotfiles/opencode-kernel/operations"
import type { CellTimes, Children, Files, Notices, Sessions, Snapshots, Workers } from "@dotfiles/opencode-kernel/service"
import { KERNEL_TIME, TimeInput, type TimeAnswer } from "@dotfiles/opencode-kernel/cell-time"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import { KernelSessionId } from "@dotfiles/opencode-kernel/session"
import * as OpenCodeSessions from "@dotfiles/opencode-kernel/opencode/sessions"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import * as OpenCodeChildLifecycle from "@dotfiles/opencode-kernel/opencode/child-lifecycle"
import * as OpenCodeShared from "@dotfiles/opencode-kernel/opencode/shared"
import * as OpenCodeSubagents from "@dotfiles/opencode-kernel/opencode/subagents"
import * as OpenCodeToolbox from "@dotfiles/opencode-kernel/opencode/toolbox"
import * as OpenCodeSecondLook from "@dotfiles/opencode-kernel/opencode/second-look"
import { TURN_ENDS_KEY, turnMark, type TurnMark } from "@dotfiles/opencode-kernel/second-look"
import * as ShellOutput from "@dotfiles/opencode-kernel/opencode/shell-output"
import * as ProcessWorkers from "@dotfiles/opencode-kernel/worker/workers"
import * as LineJsonWorkers from "@dotfiles/opencode-kernel/worker/line-json-workers"
import * as OpenCodeCacheStatus from "./cache-status.ts"
import * as OpenCodeCallHandles from "./call-handles.ts"
import * as OpenCodeChildren from "./children.ts"
import { ASK_MS, AT_BOUND, type AtBound, WAIT_MS } from "@dotfiles/opencode-kernel/waiting"

/**
 * An option that takes `fallback` when absent. A present value must decode.
 * `undefined` counts as absent: a host passing options in-process leaves an
 * unset one undefined, and a JSON config cannot write it.
 */
const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

type SessionID = Parameters<Plugin.Context["session"]["synthetic"]>[0]["sessionID"]

/**
 * The tools offered beside the runtime kernel by default: the memory tools. A
 * model with the kernel alone saved no note in the memory eval
 * (notes/memory-eval.md, round 2); offered directly, it saved most of them.
 */
export const DIRECT: ReadonlyArray<string> = ["memory_save", "memory_search", "memory_forget"]

/** A count of milliseconds or characters: finite and above zero. */
/** An inbox event, as much as the kernel reads: its session and item. */
const decodeInbox = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literals(["session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled"]), data: Schema.Struct({ sessionID: Schema.String, inboxID: Schema.String }) }),
)
/** An admission that is the owner's prompt (a `user` item). */
const decodeOwnerPrompt = Schema.decodeUnknownOption(Schema.Struct({ item: Schema.Struct({ type: Schema.Literal("user") }) }))

const Positive = Schema.Finite.check(Schema.isGreaterThan(0))

export const Options = Schema.Struct({
  idleMs: Positive.pipe(withDefault(30 * 60_000)),
  timeoutMs: Positive.pipe(withDefault(30_000)),
  waitMs: Positive.pipe(withDefault(WAIT_MS)),
  askMs: Positive.pipe(withDefault(ASK_MS)),
  atBound: Schema.Literals(["detach", "interrupt"]).pipe(withDefault<AtBound>(AT_BOUND)),
  viewChars: Positive.pipe(withDefault(8_000)),
  codeOnly: Schema.Boolean.pipe(withDefault(true)),
  denyExecute: Schema.Boolean.pipe(withDefault(true)),
  direct: Schema.Array(Schema.String).pipe(withDefault<ReadonlyArray<string>>(DIRECT)),
  engine: Engine.pipe(withDefault<Engine>("bun")),
  engines: Schema.Record(Schema.String, Engine).pipe(withDefault<Readonly<Record<string, Engine>>>({})),
  worker: Schema.Array(Schema.String).pipe(withDefault<ReadonlyArray<string>>([])),
}).check(
  Schema.makeFilter((options) => options.engine !== "luau" || options.worker.length > 0 || 'engine "luau" needs `worker`: the worker\'s command as an argv list'),
  Schema.makeFilter((options) => {
    const named = Object.keys(options.engines).filter((agent) => options.engines[agent] === "luau")
    return named.length === 0 || options.worker.length > 0 || `engines maps ${named.map((agent) => `"${agent}"`).join(", ")} to "luau", which needs \`worker\`: the worker's command as an argv list`
  }),
)
export type Options = typeof Options.Type

/** The engines the options can give a session. */
const inUse = (options: Options) => enginesIn(options.engine, options.engines)

/**
 * The engines a session can run on: those in use, and Bun and psychoscript always (they need nothing configured), so
 * a session keeps the engine it started on though the options changed since (engine.ts `fix`).
 */
const runnable = (options: Options): ReadonlyArray<Engine> => Engine.literals.filter((engine) => engine !== "luau" || inUse(options).includes(engine))

/** A model request as the request hooks see it, as much as the kernel reads and changes. */
interface Request<M> {
  readonly sessionID: SessionID
  readonly agent: string
  readonly tools: Record<string, { description: string; input: JsonSchema.JsonSchema }>
  messages: Array<M>
}

/** The contracts the model runs on, built once; a call's tools come with the call. */
export type Contracts = Workers | Snapshots | Sessions | Files | CellTimes | Notices

/** The worker program of each engine that runs in a process of this module's workers (workers.ts). */
const PROGRAMS: Readonly<Record<Exclude<Engine, "luau">, string>> = { bun: ProcessWorkers.WORKER, psychoscript: ProcessWorkers.PSYCHO_WORKER }

/** The session workers of one engine; neither is ever handed the other's stored bindings. */
const workersOn = (engine: Engine, options: Options): Layer.Layer<Workers> => {
  if (engine === "luau")
    return guardForeign(LineJsonWorkers.layer({
        command: options.worker,
        timeoutMs: options.timeoutMs,
        waitMs: options.waitMs,
        atBound: options.atBound,
        prelude: LineJsonWorkers.withAttachRefused,
      }),)
  return guardForeign(ProcessWorkers.layer({ timeoutMs: options.timeoutMs, waitMs: options.waitMs, askMs: options.askMs, atBound: options.atBound, program: PROGRAMS[engine] }))
}

/** Each engine in use's value of `of`. */
const perEngine = <A>(options: Options, of: (engine: Engine) => A): Partial<Record<Engine, A>> =>
  Object.fromEntries(runnable(options).map((engine) => [engine, of(engine)]))

/** The session workers, each session's on its own engine (engine.ts `SessionEngines`). */
export const workersOf = (options: Options): Layer.Layer<Workers, never, SessionEngines> => routedWorkers(perEngine(options, (engine) => workersOn(engine, options)))

/** Each session's stored bindings, in its own engine's entry (opencode/snapshots.ts). */
export const snapshotsOf = (store: OpenCodeSnapshots.Store, options: Options): Layer.Layer<Snapshots, never, SessionEngines> =>
  routedSnapshots(perEngine(options, (engine) => OpenCodeSnapshots.layer(store, engine)))

/** One implementation of each contract, as OpenCode and Bun provide them. */
export const live = (ctx: Plugin.Context, options: Options): Layer.Layer<Contracts, never, SessionEngines> =>
  Layer.mergeAll(
    workersOf(options),
    snapshotsOf(ctx.storage, options),
    OpenCodeSessions.fromContext(ctx),
    FileStoreFiles.layer,
    OpenCodeCellTimes.layer(ctx.storage),
    OpenCodeCellTimes.noticesFromContext(ctx),
  )

/** A reply as the tool's content: its text, then each image as a file part with a data URI, named by its path. */
export const contentOf = (reply: Reply): ReadonlyArray<Tool.Content> => [
  { type: "text", text: reply.text },
  ...reply.images.map(
    (image): Tool.Content => ({
      type: "file",
      mime: image.mime,
      uri: `data:${image.mime};base64,${Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength).toString("base64")}`,
      name: image.path,
    }),
  ),
]

/**
 * The kernel call's result: the reply, its metadata the journal's; a cell that met a second look (`mark`) answers its
 * text, failed or not, marked `turnEnds: true`, so the host ends the turn on it; any other failed reply is an error.
 */
export interface KernelResult {
  readonly content: ReadonlyArray<Tool.Content>
  readonly metadata: Operations.Metadata & { readonly [TURN_ENDS_KEY]?: true }
}

export const resultOf = (reply: Reply, metadata: Operations.Metadata, mark: TurnMark): Effect.Effect<KernelResult, Tool.Error> => {
  if (mark.ended) return Effect.succeed({ content: contentOf(reply), metadata: { ...metadata, [TURN_ENDS_KEY]: true } })
  if (reply.ok) return Effect.succeed({ content: contentOf(reply), metadata })
  return Effect.fail(new Tool.Error({ message: reply.text }))
}

/** The plugin on `externals`: OpenCode and Bun in production, memory and test Layers in the seam test. */
export const make = (
  externals: (ctx: Plugin.Context, options: Options) => Layer.Layer<Contracts, never, SessionEngines>,
  subscribe: OpenCodeChildLifecycle.Subscribe = OpenCodeChildLifecycle.eventsOf,
  // The session's running subagents, as its status names them; the host's by default.
  childrenOf: (ctx: Plugin.Context, lifecycle: OpenCodeChildLifecycle.ChildLifecycle) => Layer.Layer<Children> = OpenCodeChildren.fromHost,
) =>
  Plugin.define({
    id: "dotfiles-opencode.kernel",
    effect: Effect.fn("Kernel.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.kernel: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      const lifecycle = yield* OpenCodeChildLifecycle.make(ctx, subscribe)
      // Each session's engine, its agent's (`engines`) or the default (`engine`), fixed when the plugin first sees it.
      // Kept over restarts in the plugin's storage, so an options change does not move a session that already ran.
      const engines = enginesOf(options.engine, options.engines, { get: ctx.storage.get, set: ctx.storage.set }, runnable(options))
      const services = yield* Layer.build(
        Model.layer({ idleMs: options.idleMs, viewChars: options.viewChars, engineOf: engines.of }).pipe(
          Layer.provideMerge(externals(ctx, options).pipe(Layer.provide(Layer.succeed(SessionEngines, engines)))),
          Layer.provide(Layer.mergeAll(OpenCodeCallHandles.fromContext(ctx), OpenCodeCacheStatus.fromContext(ctx), childrenOf(ctx, lifecycle))),
        ),
      )
      const kernel = Context.get(services, Model.Kernel)
      // Each session's runtime description, frozen at its first request (../../mods/kernel/frozen.ts), in the words of
      // its engine. The default engine's words are the options as given, so its text is the one it always was.
      const wordsOf = (engine: Engine): Options => ({ ...options, engine })
      const frozen = new Map<Engine, Frozen.Catalogs>()
      for (const engine of runnable(options)) frozen.set(engine, yield* Frozen.make((tools) => description(wordsOf(engine), tools), description(wordsOf(engine), []), ctx.storage))
      const catalogsOf = (engine: Engine) => frozen.get(engine) ?? frozen.get(options.engine)!
      const catalogs = catalogsOf(options.engine)
      // The runtime describes the tools once for every session, in the default engine's words; another engine in use
      // describes the same tools too, so its sessions' requests find their own text for the one the runtime wrote.
      const others = inUse(options).filter((engine) => engine !== options.engine)
      const translated = new Map<string, ReadonlyMap<Engine, string>>()
      const describe = (tools: ReadonlyArray<Reached>): string => {
        const text = catalogs.describe(tools)
        translated.delete(text)
        translated.set(text, new Map(others.map((engine) => [engine, catalogsOf(engine).describe(tools)])))
        while (translated.size > Frozen.REMEMBERED) translated.delete(translated.keys().next().value!)
        return text
      }
      /**
       * The live text of `engine` for `text`, the one the request carries: the default engine's is that text; another's is
       * its own for the tools the runtime described, or its description without them when the runtime wrote none it knows.
       */
      const liveOf = (engine: Engine, text: string) =>
        Option.liftPredicate(text, () => engine === options.engine).pipe(
          Option.orElse(() => Option.flatMap(Option.fromUndefinedOr(translated.get(text)), (texts) => Option.fromUndefinedOr(texts.get(engine)))),
          Option.getOrElse(() => description(wordsOf(engine))),
        )
      // The shells the host creates, so a kept shell call's status reads the newest line of its output.
      const shells = ShellOutput.make()
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["shell.created"] }).pipe(
          Stream.runForEach((event) => Option.match(ShellOutput.createdOf(event.data.info), { onNone: () => Effect.void, onSome: shells.seen })),
          Effect.ignoreCause,
        ),
      )

      yield* ctx.tool.transform((editor) => {
        // The session's own subagents, listed, read and stopped: a cell's subagent handle calls it.
        editor.add(OpenCodeSubagents.tool(ctx, lifecycle))
        // Cross-session, run-scoped CAS store for cells (mods/kernel/opencode/shared.ts).
        editor.add(OpenCodeShared.tool(ctx))
        editor.add({
          name: "kernel",
          description: description(options),
          input: kernelInputOf(options.engine),
          options: options.codeOnly ? { codemode: false, runtime: { describe, direct: options.direct } } : { codemode: false },
          execute: (input, context) => {
            // The tools the cell calls, live in the call's metadata and kept in its result's, so the
            // transcript draws what the cell did (../../mods/kernel/operations.ts). The journal closes
            // before the call settles: the host refuses progress after that.
            const journal = Operations.journal((metadata) => context.progress(metadata))
            // Set when the cell met a second look at running work: the kernel's result then ends the turn as well.
            const mark = turnMark()
            // The session's engine is fixed by now (its first request), or here by the agent of its first call.
            return engines.fix(context.sessionID, context.agent).pipe(Effect.andThen(kernel
              .run({
                session: KernelSessionId.make(context.sessionID),
                agent: context.agent,
                code: input.code,
                reset: input.reset === true,
                description: Option.fromUndefinedOr(input.description),
                automation: Predicate.isNotUndefined(context.automation),
                // Read while the cell's calls wait, in interrupt mode; a host that cannot say has no ask open.
                asking: Effect.suspend(() => ctx.permission.list({ sessionID: context.sessionID })).pipe(
                  Effect.map((asks) => asks.length > 0),
                  Effect.catchCause(() => Effect.succeed(false)),
                ),
              })
              .pipe(
                Effect.provide(OpenCodeToolbox.forCall(ctx, context, journal, shells.follow(context.sessionID, context.id), mark)),
                Effect.ensuring(journal.close),
                Effect.mapError((unreadable) => new Tool.Error({ message: unreadable.message, error: unreadable })),
                Effect.flatMap((reply) => resultOf(reply, journal.metadata(), mark)),
              )))
          },
        })
      })

      if (!options.codeOnly && options.denyExecute)
        yield* ctx.agent.transform((editor) => {
          for (const agent of editor.list())
            editor.update(agent.id, (item) => {
              item.permissions.push({ action: "execute", resource: "*", effect: "deny" })
            })
        })

      if (options.codeOnly) {
        // Every request of a session offers its frozen description in place of the live one, and
        // the direct tools its first request offered: a direct tool that joined since is dropped.
        // A change in its tools is told by a notice the kernel places itself, never by a message
        // stored in the session (that would make a request of its own, which the model answers): the
        // first request after the change carries it just before its newest user message, which stays
        // last, and every later one carries it at that same place, byte for byte, kept in the
        // session's entry over restarts and installs (Frozen.Told). A compaction's request carries it
        // too; after one, the next request places it before its newest user message again.
        // A session on another engine than the default offers that engine's text and input (`engines`).
        const freeze = <M extends Frozen.Sent>(event: Request<M>, notice: (text: string) => M) =>
          Effect.suspend(() =>
            Option.match(Option.fromUndefinedOr(event.tools.kernel), {
              onNone: () => Effect.void,
              onSome: (offered) => {
                const direct = options.direct.filter((name) => Object.hasOwn(event.tools, name))
                return engines.fix(event.sessionID, event.agent).pipe(Effect.flatMap((engine) => {
                if (engine !== options.engine) useCodeOf(engine, offered.input)
                return catalogsOf(engine).offer(event.sessionID, liveOf(engine, offered.description), direct, event.messages).pipe(
                  Effect.map((offer) => {
                    offered.description = offer.description
                    const kept = Option.getOrElse(Option.fromUndefinedOr(offer.direct), (): ReadonlyArray<string> => [])
                    for (const name of direct) if (!kept.includes(name)) delete event.tools[name]
                    if (offer.notices.length > 0) event.messages.splice(0, event.messages.length, ...Frozen.withNotices(event.messages, offer.notices, notice))
                  }),
                )
                }))
              },
            }),
          )
        const notice = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
        yield* ctx.session.hook("context", (event) => freeze(event, notice))
        yield* ctx.session.hook("compaction", (event) => freeze(event, notice))
        yield* ctx.session.hook("generate", (event) => freeze(event, notice))
      } else if (runnable(options).some((engine) => engine !== options.engine)) {
        // Without the runtime the description is the same for every request; a session on another engine than the
        // default reads its own engine's, and its input's.
        const retell = (event: Request<Frozen.Sent>) =>
          engines.fix(event.sessionID, event.agent).pipe(
            Effect.map((engine) => {
              if (engine === options.engine) return
              for (const offered of Option.toArray(Option.fromUndefinedOr(event.tools.kernel))) {
                useCodeOf(engine, offered.input)
                offered.description = description(wordsOf(engine))
              }
            }),
          )
        yield* ctx.session.hook("context", retell)
        yield* ctx.session.hook("compaction", retell)
        yield* ctx.session.hook("generate", retell)
      }

      // Each session's last hour in cells, for the status pane and orchestrate status. An input that is not one
      // answers no sessions; an RPC that cannot be registered stops the plugin.
      yield* ctx.rpc
        .register(KERNEL_TIME, {
          time: (input) =>
            Schema.decodeUnknownEffect(TimeInput)(input).pipe(
              Effect.flatMap(({ sessionIDs }) => kernel.time(sessionIDs)),
              Effect.orElseSucceed((): TimeAnswer => ({ times: [] })),
            ),
        })
        .pipe(Effect.orDie)

      // An owner's prompt waiting in a session's inbox gives its waiting cell back at once: every hold of it ends,
      // and none holds it again until the prompt is delivered (or cancelled).
      const waiting = new Map<string, Set<string>>()
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled"] }).pipe(
          Stream.runForEach((event) =>
            Option.match(decodeInbox(event), {
              onNone: () => Effect.void,
              onSome: ({ type, data }) => {
                const ids = Option.getOrElse(Option.fromUndefinedOr(waiting.get(data.sessionID)), () => new Set<string>())
                if (type !== "session.inbox.enqueued") ids.delete(data.inboxID)
                else if (Option.isSome(decodeOwnerPrompt(event.data))) ids.add(data.inboxID)
                else return Effect.void
                if (ids.size === 0) waiting.delete(data.sessionID)
                else waiting.set(data.sessionID, ids)
                return kernel.prompted(KernelSessionId.make(data.sessionID), ids.size > 0)
              },
            }),
          ),
          Effect.ignoreCause,
        ),
      )

      // A second look at a running shell's state with nothing new ends the turn (../../mods/kernel/second-look.ts).
      const looks = yield* OpenCodeSecondLook.install(ctx)

      // A deleted session's worker stops and its stored bindings go, and its frozen description and its looks.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
          Stream.runForEach((event) =>
            Effect.all([...[...frozen.values()].map((each) => each.forget(event.data.sessionID)), kernel.deleted(KernelSessionId.make(event.data.sessionID))], { discard: true }).pipe(
              Effect.ensuring(Effect.sync(() => {
                engines.forget(event.data.sessionID)
                looks.forget(event.data.sessionID)
              })),
              Effect.ignoreCause,
            ),
          ),
          Effect.ignoreCause,
        ),
      )
    }),
  })

export default make(live)
