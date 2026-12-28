// The kernel plugin on a stand-in host: the composition root (server.ts `make`) with the sessions in memory, the
// stored bindings in OpenCode's storage format over the stand-in's storage, and the workers live in a scratch
// directory. server.test.ts checks the plugin through it, reaching the kernel tool the way OpenCode does.
import { Tool } from "@opencode/plugin/effect"
import { BunServices } from "@effect/platform-bun"
import { Array as Arr, Context, Effect, FileSystem, Layer, Match, Option, Queue, Record as Rec, Schema, Stream } from "effect"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import type { SessionEngines } from "@dotfiles/opencode-kernel/engine"
import { Children, Snapshots, Workers } from "@dotfiles/opencode-kernel/service"
import type { RunningChild } from "@dotfiles/opencode-kernel/status"
import * as OpenCodeChildLifecycle from "@dotfiles/opencode-kernel/opencode/child-lifecycle"
import { KERNEL } from "@dotfiles/opencode-wake/handle"
import { CACHE_LEDGER } from "@dotfiles/opencode-cache/request-log"
import type { Reached, Rule } from "@dotfiles/opencode-kernel/tools"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as MemorySessions from "@dotfiles/opencode-kernel/memory/sessions"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { KernelInput } from "@dotfiles/opencode-kernel/description"
import type Kernel from "./server.ts"
import { make, snapshotsOf, workersOf } from "./server.ts"

/** The session's directory: a scratch directory of the scenario's own, removed when its scope closes. */
export const scratchWork = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "kernel-plugin-" })),
  Effect.provide(BunServices.layer),
  Effect.orDie,
)

export type Host = Parameters<(typeof Kernel)["effect"]>[0]

/** What a call of the kernel tool carries beside its input, as the host gives it. */
export interface CallContext {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly progress: () => Effect.Effect<void>
  readonly runtime?: Runtime
  readonly automation?: { readonly id: string }
}

/** A tool's failure as the host reports it: the cell's call throws with `message`. */
export const toolFailure = (message: string): Tool.Error => new Tool.Error({ message })

/** The agents as the host's agent editor offers them to the plugin. */
interface AgentEditor {
  readonly list: () => ReadonlyArray<{ readonly id: string; readonly permissions: Array<Rule> }>
  readonly update: (id: string, update: (item: { readonly id: string; readonly permissions: Array<Rule> }) => void) => void
}

/** A JSON value copied as storage keeps it: through its text. */
const jsonText = Schema.fromJsonString(Schema.Json)
const cloneJson = (value: Json): Json => Schema.decodeSync(jsonText)(Schema.encodeSync(jsonText)(value))

/**
 * Where the workers keep each session's bindings (worker/kept.ts), one scratch directory per host storage
 * (`entries`, or the plugin's own, `stored`): a plugin started again on either, as after a restart, finds what the
 * one before kept.
 * It lives in the scope of the first plugin on the storage: a test that restarts the plugin in scopes of their own
 * makes the directory in its outer scope (`keptScratch`) and gives it to each start, as a store outlives a server.
 */
const keptRoots = new WeakMap<Map<string, Json>, string>()

/** A scratch directory for the workers' files, removed when the scope that made it closes. */
export const keptScratch = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "kernel-kept-" })),
  Effect.provide(BunServices.layer),
  Effect.orDie,
)

/** Whether a file is there, as a worker's code writes one to say how far it came. */
export const fileThere = (path: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(path)), Effect.provide(BunServices.layer), Effect.orDie)

/** Makes an empty file, for a worker's code that waits for it. */
export const makeFile = (path: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.writeFileString(path, "")), Effect.provide(BunServices.layer), Effect.orDie)

const keptRootOf = (storages: ReadonlyArray<Map<string, Json>>, given: Option.Option<string>) =>
  Option.match(Option.orElse(given, () => Option.flatMap(Arr.findFirst(storages, (storage) => keptRoots.has(storage)), (known) => Option.fromUndefinedOr(keptRoots.get(known)))), {
    onSome: (known) => Effect.succeed(known),
    onNone: () => keptScratch.pipe(Effect.tap((made) => Effect.sync(() => storages.forEach((storage) => void keptRoots.set(storage, made))))),
  })

/** The kernel tool as the host's editor receives it: only what the tests read. */
export interface Added {
  readonly name: string
  readonly execute: (input: { code: string; reset?: boolean }, context: CallContext) => Effect.Effect<{ readonly content: string | ReadonlyArray<Tool.Content> }, Tool.Error>
  readonly options?: {
    readonly runtime?: { readonly describe: (tools: ReadonlyArray<Reached>) => string; readonly direct?: ReadonlyArray<string> }
  }
}

/** The agent's other tools while the kernel is its runtime. */
export interface Runtime {
  readonly tools: ReadonlyArray<Reached>
  readonly call: (name: string, input: Json) => Effect.Effect<{ readonly output?: unknown }, Tool.Error>
}

/** A registered tool, shaped as the registry lists it. */
export interface Listed {
  readonly id: string
  readonly description: string
  readonly input: unknown
  readonly execute: (input: never, context: { readonly progress: (update: Readonly<Record<string, string>>) => Effect.Effect<void> }) => Effect.Effect<{ readonly content: string }, Tool.Error>
}

/** The outside systems' state for one test. */
/** How a call of the kernel tool is made: a reset, the runtime it is, and whether an automation makes it. */
export interface Extra {
  readonly reset?: boolean
  /** The session and agent that call: ses_1 under build when left out. */
  readonly session?: string
  readonly agent?: string
  readonly runtime?: Runtime
  readonly automation?: boolean
}

export interface World {
  readonly tools?: ReadonlyArray<Listed>
  /** The host knows no session, so none can be read. */
  readonly noSessions?: boolean
  /** Sessions beside ses_1, each with its parent when it is a subagent's. */
  readonly others?: Readonly<Record<string, { readonly parentID?: string }>>
  /** ses_1's parent: ses_1 is a subagent's session, whose cell is held to its whole wait (hold.ts). */
  readonly parentID?: string
  /** The plugin's own workers as the kernel gets them: a test may watch their starts, and stop one as the kernel does. */
  readonly workers?: (own: Workers["Service"]) => Workers["Service"]
  /** The wakes' handle registry (HANDLES), stood in; without it no RPC answers. */
  readonly registry?: Registry
  /** The cache mod's clock of ses_1's newest request (its CACHE_LEDGER `clock`), stood in; without it none is known. */
  readonly cache?: { readonly at: number; readonly ttlMs: number }
  /** ses_1's subagents still at work, as the host's children say (cmd/kernel/children.ts), stood in. */
  readonly children?: ReadonlyArray<RunningChild>
  /** The cache mod's `sent` events, each a request as it goes out; without it none comes. */
  readonly sent?: Queue.Queue<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number; readonly kept?: boolean }>
}

/** A handle's reading, as the wakes' registry answers `get` (mods/wake/handle.ts `Reading`). */
export type Reading = { readonly state: "open" } | { readonly state: "cancelled" } | { readonly state: "settled"; readonly disposition: string; readonly value?: Json }

/** The wakes' handle registry stood in: what the kernel opened, settled and was told to cancel, as `get` reads it. */
export interface Registry {
  readonly readings: Map<string, Reading>
  /** `hear`: the kernel's own event as it stops (KERNEL `stopped`), which the registry answers with `recorded`. */
  readonly client: { readonly hear: (stopped: { readonly cells: ReadonlyArray<{ readonly id: string }> }) => Effect.Effect<unknown> }
}

export const standInRegistry = Effect.gen(function* () {
  const readings = new Map<string, Reading>()
  const cancels = yield* Queue.unbounded<{ readonly ids: ReadonlyArray<string> }>()
  const recorded = yield* Queue.unbounded<{ readonly ids: ReadonlyArray<string> }>()
  const reading = (id: string) => Option.fromUndefinedOr(readings.get(id))
  const events = { cancelled: Stream.fromQueue(cancels), recorded: Stream.fromQueue(recorded) }
  const client = {
    hear: ({ cells }: { readonly cells: ReadonlyArray<{ readonly id: string }> }) => Queue.offer(recorded, { ids: cells.map((each) => each.id) }),
    open: (ask: { readonly id: string }) => Effect.sync(() => void readings.set(ask.id, { state: "open" })).pipe(Effect.as({ opened: true })),
    line: (ask: { readonly id: string }) => Effect.sync(() => ({ written: Option.exists(reading(ask.id), (each) => each.state === "open") })),
    settle: (ask: { readonly id: string; readonly outcome: string; readonly value?: Json }) =>
      Effect.sync(() => {
        const value = Option.match(Option.fromUndefinedOr(ask.value), { onNone: () => ({}), onSome: (kept) => ({ value: kept }) })
        if (Option.exists(reading(ask.id), (each) => each.state === "open")) readings.set(ask.id, { state: "settled", disposition: ask.outcome, ...value })
        return { settled: true }
      }),
    get: (ask: { readonly id: string }) => Effect.sync(() => Option.getOrElse(reading(ask.id), () => ({ state: "unknown" }))),
    list: () => Effect.sync(() => ({ handles: [...readings].map(([id, reading]) => ({ id, state: reading.state })) })),
    cancel: (ask: { readonly id: string }) =>
      Effect.sync(() => void readings.set(ask.id, { state: "cancelled" })).pipe(Effect.andThen(Queue.offer(cancels, { ids: [ask.id] })), Effect.as({ cancelled: true })),
    events: { subscribe: (event: string) => Option.getOrElse(Option.map(Option.liftPredicate(event, (each): each is keyof typeof events => each in events), (each) => events[each]), () => Stream.never) },
  }
  return { readings, client } satisfies Registry
})

/** The stored keys of a session: its base entry or any key under its prefix (manifest, chunks). */
export const storedKeys = (entries: ReadonlyMap<string, Json>, sessionID: string): ReadonlyArray<string> => {
  const base = `kernel:${sessionID}`
  const prefix = `${base}:`
  return [...entries.keys()].filter((key) => key === base || key.startsWith(prefix)).toSorted()
}

/** The snapshots layer, reporting a session's drop once it has finished (all removals and the kept file). */
const trackedSnapshots = (
  store: OpenCodeSnapshots.Store,
  keptRoot: string,
  drops: Queue.Queue<string>,
): Layer.Layer<Snapshots, never, SessionEngines> =>
  Layer.effect(
    Snapshots,
    Effect.gen(function* () {
      const inner = Context.get(yield* Layer.build(snapshotsOf(store, keptRoot).pipe(Layer.provide(BunServices.layer))), Snapshots)
      return Snapshots.of({ ...inner, drop: (session) => inner.drop(session).pipe(Effect.andThen(Queue.offer(drops, session))) })
    }),
  )

/**
 * The plugin started on a stand-in host: the kernel tool it added, a call of
 * it, the storage's entries, the build agent's rules, and a way to delete a
 * session.
 */
export const start = (options: Host["options"] = {}, world: World = {}, stored: Map<string, Json> = new Map(), entries: Map<string, Json> = new Map(), kept: Option.Option<string> = Option.none()) =>
  Effect.gen(function* () {
    const work = yield* scratchWork
    const times = new Map<string, Json>()
    const hooks = new Map<string, Array<(event: RequestEvent) => Effect.Effect<void>>>()
    const synthetics: Array<{ readonly sessionID: string; readonly text: string; readonly resume?: boolean }> = []
    const announced = yield* Queue.unbounded<void>()
    const drops = yield* Queue.unbounded<string>()
    const deletions = yield* Queue.unbounded<{ readonly type: "session.deleted"; readonly data: { readonly sessionID: string } }>()
    const reverts = yield* Queue.unbounded<{ readonly type: "session.revert.committed"; readonly data: { readonly sessionID: string } }>()
    const reverted = yield* Queue.unbounded<string>()
    const shellsCreated = yield* Queue.unbounded<{ readonly type: "shell.created"; readonly data: { readonly info: ShellInfo } }>()
    const agentRules: Array<Rule> = []
    let added = Option.none<Added>()
    const host: Host = Object.assign(Object.create(null), {
      options,
      location: { directory: work },
      rpc: Object.assign(
        (definition: { readonly id: string }) => {
          if (definition.id === CACHE_LEDGER.id)
            return {
              clock: () => Effect.succeed(Option.getOrElse(Option.fromUndefinedOr(world.cache), () => ({}))),
              events: { subscribe: () => Option.match(Option.fromUndefinedOr(world.sent), { onNone: () => Stream.never, onSome: (sent) => Stream.fromQueue(sent) }) },
            }
          return Option.getOrThrow(Option.map(Option.fromUndefinedOr(world.registry), (registry) => registry.client))
        },
        {
          register: (definition: { readonly id: string }) =>
            Effect.succeed({
              events: {
                emit: (_event: string, data: { readonly cells: ReadonlyArray<{ readonly id: string }> }) =>
                  Effect.forEach(Option.toArray(Option.filter(Option.fromUndefinedOr(world.registry), () => definition.id === KERNEL.id)), (registry) => registry.client.hear(data), { discard: true }),
              },
              dispose: Effect.void,
            }),
        },
      ),
      tool: {
        list: () => Effect.succeed([...(world.tools ?? []), { id: "kernel", description: "itself", input: {}, execute: () => Effect.die("not called") }]),
        transform: (callback: (editor: { add: (tool: Added) => void }) => void) =>
          Effect.sync(() => {
            // The plugin adds the subagents tool beside the kernel; the tests call the kernel.
            callback({ add: (tool) => void (tool.name === "kernel" && (added = Option.some(tool))) })
            return { dispose: Effect.void }
          }),
        // The second look's `execute.after`: the tests call the kernel itself, never the shell.
        hook: () => Effect.succeed({ dispose: Effect.void }),
      },
      agent: {
        transform: (callback: (editor: AgentEditor) => void) =>
          Effect.sync(() => {
            const agent = { id: "build", permissions: agentRules }
            callback({ list: () => [agent], update: (_id: string, update: (item: typeof agent) => void) => update(agent) })
            return { dispose: Effect.void }
          }),
      },
      event: { subscribe: (input?: { types?: ReadonlyArray<string> }) => {
        if (input?.types?.length === 1 && input.types[0] === "session.deleted") return Stream.fromQueue(deletions)
        // Each revert, and word of it once the plugin has handled it.
        if (input?.types?.length === 1 && input.types[0] === "session.revert.committed")
          return Stream.fromQueue(reverts).pipe(Stream.flatMap((event) => Stream.concat(Stream.make(event), Stream.fromEffectDrain(Queue.offer(reverted, event.data.sessionID)))))
        if (input?.types?.length === 1 && input.types[0] === "shell.created") return Stream.fromQueue(shellsCreated)
        return Stream.never
      } },
      // The plugin's own storage, where the frozen descriptions live.
      storage: {
        get: (key: string) => Effect.sync(() => stored.get(key)),
        set: (key: string, value: Json) => Effect.sync(() => void stored.set(key, cloneJson(value))),
        remove: (key: string) => Effect.sync(() => void stored.delete(key)),
      },
      session: {
        hook: (name: string, callback: (event: RequestEvent) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks.set(name, [...(hooks.get(name) ?? []), callback])
            return { dispose: Effect.void }
          }),
        synthetic: (input: { readonly sessionID: string; readonly text: string; readonly resume?: boolean }) =>
          Effect.sync(() => void synthetics.push(input)).pipe(Effect.andThen(Queue.offer(announced, void 0))),
      },
    })
    const keptRoot = yield* keptRootOf([entries, stored], kept)
    // The host's storage: JSON in, JSON out; a removal is reported once it is done.
    const snapshotStore: OpenCodeSnapshots.Store = {
      get: (key) => Effect.sync(() => entries.get(key)),
      set: (key, value) => Effect.sync(() => void entries.set(key, cloneJson(value))),
      remove: (key) => Effect.sync(() => void entries.delete(key)),
    }
    yield* make((_ctx, decoded) =>
      Layer.mergeAll(
        // The plugin's own workers and stored bindings, each session's on its engine (the `engines` option).
        Layer.effect(Workers, Effect.map(Workers, Option.getOrElse(Option.fromUndefinedOr(world.workers), () => (own: Workers["Service"]) => own))).pipe(Layer.provide(workersOf(decoded, keptRoot))),
        trackedSnapshots(snapshotStore, keptRoot, drops),
        MemorySessions.layer({ sessions: Option.match(Option.liftPredicate(world, (each) => each.noSessions !== true), { onNone: () => ({}), onSome: () => ({ ses_1: { directory: work, ...Option.match(Option.fromUndefinedOr(world.parentID), { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }) }, ...Rec.map(Option.getOrElse(Option.fromUndefinedOr(world.others), () => ({})), (other) => ({ directory: work, ...other })) }) }), agents: {} }),
        FileStoreFiles.layer,
        // The cells' times in a store of their own; cmd/kernel/cell-time.sim.test.ts checks them and their notice.
        OpenCodeCellTimes.layer({
          get: (key) => Effect.sync(() => times.get(key)),
          set: (key, value) => Effect.sync(() => void times.set(key, value)),
          remove: (key) => Effect.sync(() => void times.delete(key)),
        }),
        OpenCodeCellTimes.notices({ parentOf: () => Effect.succeedNone, tell: () => Effect.void }),
      ).pipe(Layer.provide(BunServices.layer)),
      OpenCodeChildLifecycle.eventsOf,
      () => Layer.succeed(Children, Children.of({ running: (session) => Effect.succeed(Arr.filter(world.children ?? [], () => session === "ses_1")) })),
    ).effect(host)
    if (Option.isNone(added)) return yield* Effect.die("the plugin added no kernel tool")
    const tool = added.value

    /** The kernel tool's answer to `code` in session ses_1: its text, or the error's message. */
    const run = (code: string, extra: Extra = {}) =>
      Effect.suspend(() =>
          tool.execute(
              { code, reset: extra.reset === true },
              {
                sessionID: Option.getOrElse(Option.fromUndefinedOr(extra.session), () => "ses_1"),
                agent: Option.getOrElse(Option.fromUndefinedOr(extra.agent), () => "build"),
                messageID: "msg_1",
                id: "call_1",
                progress: () => Effect.void,
                ...Option.match(Option.fromUndefinedOr(extra.runtime), { onNone: () => ({}), onSome: (runtime) => ({ runtime }) }),
                ...Option.match(Option.liftPredicate(extra, (made) => made.automation === true), { onNone: () => ({}), onSome: () => ({ automation: { id: "aut_1" } }) }),
              },
            ),
      )
    /** The answer's content parts: a string answer is one text part. */
    const parts = (code: string, extra: Extra = {}) =>
      run(code, extra).pipe(
        Effect.map((result): ReadonlyArray<Tool.Content> =>
          Match.value(result.content).pipe(
            Match.when(Match.string, (text): ReadonlyArray<Tool.Content> => [{ type: "text", text }]),
            Match.orElse((content) => content),
          ),
        ),
      )
    /** The answer's text: its text parts joined. */
    const call = (code: string, extra: Extra = {}) =>
      parts(code, extra).pipe(Effect.map((content) => content.flatMap((part) => Match.value(part).pipe(Match.when({ type: "text" }, (text) => [text.text]), Match.orElse(() => []))).join("\n")))
    const fail = (code: string, extra: { readonly runtime?: Runtime } = {}) =>
      Effect.flip(run(code, extra)).pipe(Effect.map((error) => error.message))
    const awaitDrop = (sessionID: string): Effect.Effect<void> =>
      Queue.take(drops).pipe(Effect.flatMap((done) => {
        if (done === sessionID) return Effect.void
        return awaitDrop(sessionID)
      }))
    const deleteSession = (sessionID: string) =>
      Queue.offer(deletions, { type: "session.deleted", data: { sessionID } }).pipe(Effect.andThen(awaitDrop(sessionID)))
    /**
     * One model request of `sessionID` (a primary one, or a compaction) as the fork makes it: the
     * runtime describes `tools`, then the request hooks see the kernel's definition; the description
     * the request offers.
     */
    const request = (sessionID: string, tools: ReadonlyArray<Reached>, hook: "context" | "compaction" = "context") =>
      offer(sessionID, tools, hook).pipe(Effect.map((offered) => offered.kernel))
    /** The messages a request carries, its conversation being one user prompt ("PROMPT"): the tools-changed notice of the request that finds a change goes before it. */
    const carried = (sessionID: string, tools: ReadonlyArray<Reached>) => offer(sessionID, tools).pipe(Effect.map((offered) => offered.carried))
    /**
     * The same request, with the definitions the fork offers beside the kernel: each of `tools`
     * the runtime names direct. The kernel's description and the names of every tool it offers.
     */
    const offer = (sessionID: string, tools: ReadonlyArray<Reached>, hook: "context" | "compaction" = "context", agent = "build") =>
      Effect.gen(function* () {
        const runtime = Option.fromUndefinedOr(tool.options?.runtime)
        if (Option.isNone(runtime)) return yield* Effect.die("the kernel is not the runtime")
        const live = runtime.value.describe(tools)
        const direct = tools.filter((item) => runtime.value.direct?.includes(item.name))
        const event: RequestEvent = {
          sessionID,
          agent,
          model: { providerID: "sim", id: "sim-model" },
          system: [],
          tools: { kernel: { description: live, input: Schema.toJsonSchemaDocument(KernelInput).schema }, ...Object.fromEntries(direct.map((item) => [item.name, { description: item.description, input: item.input }])) },
          messages: [{ role: "user", content: [{ type: "text", text: "PROMPT" }] }],
        }
        for (const callback of hooks.get(hook) ?? []) yield* callback(event)
        return { kernel: event.tools.kernel!.description, input: schemaText(event.tools.kernel!.input), schema: event.tools.kernel!.input, tools: Object.keys(event.tools), carried: event.messages.map((message) => message.content.map((part) => part.text).join("")) }
      })
    /** A compaction of `sessionID` completes: the hook the fork awaits before it builds the next request. */
    const compacted = (sessionID: string, agent = "build") =>
      Effect.forEach(hooks.get("experimental.compaction.ended") ?? [], (callback) => callback({ sessionID, agent, model: { providerID: "sim", id: "sim-model" }, system: [], tools: {}, messages: [] }), { discard: true })
    /** The session's staged revert is committed, and the plugin has handled it. */
    const revert = (sessionID: string) =>
      Queue.offer(reverts, { type: "session.revert.committed", data: { sessionID } }).pipe(Effect.andThen(Queue.take(reverted)))
    /** The host creates a shell: its `shell.created`. */
    const shellCreated = (info: ShellInfo) => Queue.offer(shellsCreated, { type: "shell.created", data: { info } })
    return { call, parts, fail, entries, agentRules, tool, deleteSession, compacted, revert, request, offer, carried, synthetics, announced, work, shellCreated }
  })

/** A shell as the host's `shell.created` carries it, as much as the kernel reads. */
export interface ShellInfo {
  readonly id: string
  readonly command: string
  readonly file: string
  readonly metadata: { readonly sessionID: string; readonly callID: string }
  readonly time: { readonly started: number }
}

/** A request hook's event, as much of it as the kernel reads. */
export interface RequestEvent {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly system: ReadonlyArray<object>
  readonly tools: Record<string, { description: string; input: unknown }>
  readonly messages: Array<{ readonly role: string; readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }> }>
}

export const schemaText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

