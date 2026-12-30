// The simulated OpenCode host for server plugins. It runs our real
// composition roots (`cmd/<mod>/server.ts`) together, each one built from its
// plugin definition on a plugin context the world gives it (context.ts), on
// the host's rules (host.ts) and the runtime (runtime.ts): one seed, a virtual
// clock, memory alone.
//
// What the host does is what the stand-in hosts in `cmd/*/server.test.ts`
// did, made into one host; each behaviour is held to real OpenCode by a law in
// host-laws.ts. Every operation here is an Effect that runs the world to rest
// at this instant (`advance` and `until` move the clock), and fails with a
// SimError when the world cannot: a plugin reached for something unmodelled, a
// run waits outside the world, or the world does not settle.
//
// A run's trace holds every host event, hook, model request, tool call and
// answer, steer, store write and log line, each at its virtual time. It holds
// no wall-clock value, so two runs on one seed give byte-equal traces.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Exit, Match, Option, Predicate, Scope, Schema } from "effect"
import { Hold } from "@dotfiles/opencode-pool/status"
import { sentPlacementOf } from "@dotfiles/opencode-pool/handoff"
import { contextFor, isContext, type Loaded } from "./context.ts"
import * as Forms from "./forms.ts"
import { type Answer, type Asked, type Login, type Message, makeHost, type ModelRef, type RpcFault, type RpcFaults, type Session, type Options, type Process, type Spawned, START } from "./host.ts"
import * as Provider from "./provider.ts"
import { type JsonObject, type LogLine, makeRuntime, Owner, type Runtime, SimError } from "./runtime.ts"

export {
  call,
  PROCESSES,
  type Asked,
  type CatalogModel,
  type Kind,
  type Message,
  type ModelRef,
  type RpcFault,
  type RpcFaults,
  type Options,
  type Process,
  type Reply,
  type Request,
  type Script,
  say,
  socketError,
  SIM_MODEL,
  SHELL,
  SHELL_CREATE,
  type Spawned,
  START,
  TOOL_BEFORE,
  aliasNote,
  USAGE,
  type Usage,
} from "./host.ts"
export { SimError } from "./runtime.ts"

/** The model a world with Anthropic in it runs its sessions on, as the real files configure it. */
export const ANTHROPIC_MODEL = { providerID: "anthropic", id: "claude-haiku-4-5" }
/** Where the host sends Anthropic's requests before a hook moves them, as the fork's catalog names it. */
const ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1"
/** Virtual time allowed for the host to materialize the already-prepared body. */
export const HANDOFF_WINDOW_MS = 1
const decodeHold = Schema.decodeUnknownOption(Hold)

interface Instance {
  readonly loaded: Loaded
  readonly scope: Scope.Closeable
  readonly number: number
}

export interface WorldOptions extends Options {
  /** Anthropic as part of the world (sim/provider.ts): sessions run on `anthropic/claude-haiku-4-5` and their requests go to it over HTTP. */
  readonly anthropic?: Omit<Provider.Options, "seed">
  /** Whether replacement-body materialization occupies its full virtual-time allowance. */
  readonly bodyMaterialization?: boolean
  /** Another host on this world's clock, scheduler and seed: a second OpenCode server beside `beside` (sim/hosts.ts). */
  readonly beside?: { readonly start: number; readonly runtime: Runtime; readonly members: Members }
}

/** One host on a shared runtime: whose plugin copies it runs, where their log lines and stale timers go. */
interface Member {
  readonly owns: (owner: number) => boolean
  readonly log: (entry: LogLine) => void
  readonly stale: (owner: number) => void
}

/** The hosts on one runtime, and the copy numbers they share, so each copy's number names one host's. */
interface Members {
  readonly list: Array<Member>
  readonly counter: { instances: number }
}

export const make = (worldOptions: WorldOptions) => {
  const start = worldOptions.beside?.start ?? worldOptions.start ?? START
  const logs: Array<LogLine & { readonly at: number }> = []
  /** Timers that fired for a copy already closed: none, unless a restart leaks one. */
  const stale: Array<number> = []
  const instances: Array<Instance> = []
  const loads: Array<Loaded> = []
  const members: Members = worldOptions.beside?.members ?? { list: [], counter: { instances: 0 } }
  /** A line or a timer of copy `owner` goes to the host that runs it; the host's own (0), and a closed copy's, to the first host. */
  const memberOf = (owner: number) => members.list.find((member) => member.owns(owner)) ?? members.list[0]
  const runtime =
    worldOptions.beside?.runtime ??
    makeRuntime({
      seed: worldOptions.seed,
      start,
      log: (entry, owner) => memberOf(owner)?.log(entry),
      fired: (owner) => {
        if (owner === 0 || members.list.some((member) => member.owns(owner))) return
        memberOf(owner)?.stale(owner)
      },
    })
  members.list.push({
    owns: (owner) => instances.some((instance) => instance.number === owner),
    log: (entry) => {
      logs.push({ ...entry, at: runtime.now() })
      host.record("log", entry)
    },
    stale: (owner) => {
      stale.push(owner)
      host.record("stale-timer", { owner })
    },
  })
  const provider = Option.map(Option.fromNullishOr(worldOptions.anthropic), (anthropic) => Provider.make({ ...anthropic, seed: worldOptions.seed }, runtime))
  const inFlightAtRefusal = { count: 0 }
  const holdAt = (login: string, request: Request, at: number) => {
    const ledger = Option.fromNullishOr(host.storage.get("dotfiles-opencode.pool"))
    const integration = worldOptions.integrations?.anthropic?.find((id) => id.access === worldOptions.anthropic?.accounts[login]?.access)
    const credential = Option.orElse(
      Option.map(sentPlacementOf(request), (sent) => sent.credentialID),
      () => Option.fromUndefinedOr(integration?.id),
    )
    return ledger.pipe(
      Option.flatMap((entries) => Option.orElse(
        Option.flatMap(credential, (id) => decodeHold(entries.get(`anthropic/hold/${id}`))),
        () => decodeHold(entries.get(`anthropic/hold/store:${login}`) ?? entries.get(`anthropic/hold/${login}`)),
      )),
      Option.filter((hold) => hold.until > at || hold.kind === "signin" || hold.kind === "record-unreadable"),
    )
  }
  const options: Options = Option.match(provider, {
    onNone: () => worldOptions,
    onSome: (served) => {
      const model = worldOptions.model ?? ANTHROPIC_MODEL
      // A provider on an API key is configured at the world's origin; Anthropic's logins reach it through the auth plugin's hook.
      const baseURL = Option.match(Option.liftPredicate(`${Provider.ORIGIN}/v1`, () => worldOptions.anthropic?.anonymous === true), {
        onNone: () => ANTHROPIC_BASE_URL,
        onSome: (origin) => origin,
      })
      return {
        ...worldOptions, model, provider: { id: model.providerID, baseURL, handle: served.handle },
        admitHttp: (request: Request) => {
          const login = served.loginFor(request)
          if (login === "" || request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") return Option.none()
          const at = runtime.now()
          const hold = holdAt(login, request, at)
          if (Option.isSome(hold)) {
            host.unmodelled.push(`held login ${login} passed final hook at ${at}; hold ends ${hold.value.until}`)
          }
          const materialized = Option.match(Option.filter(Option.some(HANDOFF_WINDOW_MS), () => worldOptions.bodyMaterialization === true), {
            onNone: () => Effect.void, onSome: Effect.sleep,
          })
          return Option.some(() => materialized.pipe(Effect.andThen(Effect.sync(() => {
            const began = runtime.now()
            if (began - at > HANDOFF_WINDOW_MS) host.unmodelled.push(`unbounded handoff for ${login}: ${began - at} ms`)
            if (Option.isNone(hold) && Option.isSome(holdAt(login, request, began))) inFlightAtRefusal.count += 1
          }))))
        },
      }
    },
  })
  const host = makeHost(options, runtime, start)
  const forms = Forms.make(host)
  const counter = members.counter

  /** A call's answer as the model reads it, without what its part keeps beside. */
  const answered = ({ output, error }: Answer) => ({ output, error })

  /** Runs `effect` in the world to rest; fails when a plugin reached for something the world does not model. */
  const run = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | SimError> => runtime.run(effect).pipe(Effect.tap(() => unmodelled))

  const unmodelled = Effect.suspend(() => {
    const reached = host.unmodelled.splice(0)
    if (reached.length === 0) return Effect.void
    return Effect.fail(new SimError({ message: `a plugin reached for what the world does not model: ${reached.join(", ")}` }))
  })

  /** Starts one copy of a plugin on its context, its fibers marked as its own. */
  const startOne = (loaded: Loaded) =>
    Effect.gen(function* () {
      counter.instances += 1
      const number = counter.instances
      const scope = yield* Scope.make()
      instances.push({ loaded, scope, number })
      host.record("plugin-loading", { id: loaded.plugin.id, directory: loaded.directory })
      logs.push({ level: "Info", message: "loading plugin", annotations: { id: loaded.plugin.id, directory: loaded.directory }, at: runtime.now() })
      const context = contextFor(host, loaded, number, loaded.plugin.id)
      if (!isContext(context)) return yield* Effect.die(new Error("sim: the world's context lacks an operation it lists in OPERATIONS"))
      yield* loaded.plugin.effect(context).pipe(Scope.provide(scope), Effect.provideService(Owner, number))
    })

  const closeAll = Effect.gen(function* () {
    for (const instance of instances.splice(0)) {
      host.record("plugin-closing", { id: instance.loaded.plugin.id, directory: instance.loaded.directory })
      host.directories.delete(instance.number)
      host.plugins.delete(instance.number)
      yield* Scope.close(instance.scope, Exit.void)
    }
  })

  const startAll = Effect.forEach(loads, (loaded) => run(startOne(loaded)), { discard: true })

  const sessionOf = (sessionID: string): Effect.Effect<Session, SimError> =>
    Option.match(Option.fromNullishOr(host.sessions.get(sessionID)), {
      onNone: () => Effect.fail(new SimError({ message: `no session ${sessionID}` })),
      onSome: Effect.succeed,
    })

  /** Advances in steps of `step` until `done` holds; fails past `limit` ms of virtual time. */
  const until = (done: () => boolean, limit: number, step = 100) =>
    Effect.gen(function* () {
      const from = runtime.now()
      while (!done()) {
        if (runtime.now() - from >= limit) return yield* Effect.fail(new SimError({ message: `not done within ${limit} ms of virtual time` }))
        yield* runtime.advance(step)
        yield* unmodelled
      }
      return runtime.now() - from
    })

  return {
    inFlightAtRefusal: () => inFlightAtRefusal.count,
    start,
    runtime,
    /** The hosts on this world's runtime (`beside`). */
    members,
    /** The world's Anthropic: what it received, each account's tokens. Fails a world made without one. */
    provider: () => Option.getOrThrowWith(provider, () => new SimError({ message: "this world has no provider: make it with `anthropic`" })),
    sessions: host.sessions,
    /** The owner signs a login in again: the integration's login of the same id now holds these tokens. */
    signIn: (integrationID: string, login: Login) => {
      for (const held of Option.toArray(Option.fromNullishOr(host.integrations.get(integrationID))))
        host.integrations.set(integrationID, { ...held, logins: [...held.logins.filter((each) => each.id !== login.id), login] })
    },
    /** A client signs in to `integrationID` with a new login, active at once (`credential.create` with `activate`): `credential.updated`, then `credential.switched`. */
    connect: (integrationID: string, login: Login) => run(host.connect(integrationID, login)),
    /** A client removes a shell (`shell.remove`): `shell.deleted`. */
    forgetShell: (id: string) => run(host.forgetShell(id)),
    storage: host.storage,
    /** Faults to put into the host: a storage write that fails (sim/faults.ts). */
    faults: host.faults,
    record: host.record,
    /** The trace so far, one JSON line per record. */
    trace: () => host.trace.join("\n"),
    /** The trace's records from the `from`th on: what a check after every step reads, each record once. */
    traceFrom: (from: number): ReadonlyArray<string> => host.trace.slice(from),
    /** Every model request with the conversation it carried, at its virtual time (ms since the start). */
    asked: (): ReadonlyArray<Asked> => host.asked,
    /** The model requests in order: when, which session, which kind. */
    requests: () => host.asked.map(({ at, sessionID, kind }) => ({ at, sessionID, kind })),
    logs: (): ReadonlyArray<LogLine & { readonly at: number }> => logs,
    now: () => runtime.now(),
    elapsed: () => runtime.now() - start,
    /** The copies closed whose timers fired after: a restart that leaks the old scope. */
    stale: (): ReadonlyArray<number> => stale,
    /** The live copies' numbers. */
    live: () => instances.map((instance) => instance.number),
    /** The owners of the timers still set. */
    timers: () => runtime.timers(),
    isUp: () => host.state.up,
    /** Every command the world's shell spawned, as its `create.before` hooks left it. */
    spawned: (): ReadonlyArray<Spawned> => host.spawned,
    /** How many hooks of `name` (a session hook's name, or `TOOL_BEFORE`, `SHELL_CREATE`) the live copies hold. */
    hooked: (name: string) => host.hooks.filter((hook) => hook.name === name).length,
    /** What a command prints in the world's shell at `now`. */
    processes: (command: string, now: number): Process => host.processes(command, now),
    /** The session's context, as `session.context` answers it, before the views. */
    context: (sessionID: string): ReadonlyArray<Message> =>
      Option.match(Option.fromNullishOr(host.sessions.get(sessionID)), { onNone: () => [], onSome: host.contextOf }),
    /** A location's agents as `agent.list` answers them: its default first. */
    agents: (directory: string) => [...host.agentsOf(directory).values()],
    /** Every message the session holds, before its newest compaction too. */
    messages: (sessionID: string): ReadonlyArray<Message> => host.sessions.get(sessionID)?.messages ?? [],
    /** Loads a plugin for a directory, as OpenCode does for each location it serves, and starts it. */
    load: (plugin: Plugin.Plugin, input: { readonly directory: string; readonly options?: JsonObject }) =>
      Effect.suspend(() => {
        const loaded = { plugin, directory: input.directory, options: input.options ?? {} }
        loads.push(loaded)
        return run(startOne(loaded))
      }),
    /** Every copy closed and built again from its plugin, on the same storage and sessions: a reload. */
    restart: Effect.suspend(() => {
      host.record("restart", {})
      return run(closeAll).pipe(Effect.andThen(startAll))
    }),
    /** The copies for `directory` closed and built again, the other locations' untouched: a reload of one location. */
    reload: (directory: string) =>
      Effect.suspend(() => {
        host.record("reload", { directory })
        const closing = instances.filter((instance) => instance.loaded.directory === directory)
        const close = Effect.forEach(
          closing,
          (instance) =>
            Effect.suspend(() => {
              instances.splice(instances.indexOf(instance), 1)
              host.record("plugin-closing", { id: instance.loaded.plugin.id, directory })
              host.directories.delete(instance.number)
              host.plugins.delete(instance.number)
              return Scope.close(instance.scope, Exit.void)
            }),
          { discard: true },
        )
        return run(close).pipe(Effect.andThen(Effect.forEach(closing, (instance) => run(startOne(instance.loaded)), { discard: true })))
      }),
    /** The server stops: every copy closes, executions and shells stop, nothing runs until `up`. */
    down: Effect.suspend(() => {
      host.record("down", {})
      return run(closeAll).pipe(Effect.andThen(Effect.sync(host.stop)), Effect.andThen(runtime.settle))
    }),
    /** The server starts again on the same stores and sessions; each plugin is built again, then idle sessions with work start. */
    up: Effect.suspend(() => {
      host.record("up", {})
      return startAll.pipe(Effect.andThen(run(Effect.sync(host.resume))))
    }),
    /** A new session in `directory`, a root or, with `parentID`, a subagent of that session (on an agent and a model, as the owner may pick them): its id. */
    session: (
      directory: string,
      input: { readonly id?: string; readonly parentID?: string; readonly title?: string; readonly agent?: string; readonly model?: ModelRef } = {},
    ) =>
      run(host.createSession({ directory, ...input })).pipe(Effect.map((session) => session.id)),
    /** The owner opens a form in a session (`session.form.create`) and answers it (`session.form.reply`): sim/forms.ts. */
    form: {
      create: (sessionID: string, input: Forms.FormInput) => run(forms.create(sessionID, input)),
      reply: (formID: string, answer: { readonly [key: string]: Schema.Json }) => run(forms.reply(formID, answer)),
    },
    /** The owner sends `text` to the session: a prompt, which wakes it. */
    prompt: (sessionID: string, text: string) =>
      sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.admit(session, { id: host.mint("msg_"), type: "prompt", text, resume: true })))),
    /** A synthetic message steered into the session that wakes it (a job's end letter, a notice): no prompt. */
    synthetic: (sessionID: string, text: string) =>
      sessionOf(sessionID).pipe(
        Effect.flatMap((session) => run(host.admit(session, { id: host.mint("msg_"), type: "synthetic", text, description: "notice", metadata: {}, resume: true }))),
      ),
    /** The owner asks for a compaction (`/compact`): one inbox item, which wakes the session. */
    compact: (sessionID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.compact(session, Option.some("manual"))))),
    /** The owner picks a model for the session (`session.switchModel`): `session.model.selected`, and its next request goes there. */
    switchModel: (sessionID: string, model: ModelRef) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.switchModel(session, model)))),
    /** The session's next compaction fails after its request: no completed compaction, `session.compaction.failed`. */
    failNextCompaction: (sessionID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.failNextCompaction(session)))),
    /** The model loses its configured `cache.ttl`: its lifetime is its provider's default, none for a provider with no known one. */
    forgetLifetime: (model: { readonly providerID: string; readonly id: string }) => run(host.forgetLifetime(model)),
    /** The owner takes the session's newest queued prompt back into the composer: it is cancelled, never delivered. */
    takeBack: (sessionID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.takeBack(session)))),
    /** The owner takes inbox item `inboxID` back from a client (`session.inbox.cancel`): it is cancelled, never delivered. */
    cancel: (sessionID: string, inboxID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.cancel(session, inboxID)))),
    /** A client changes how waiting inbox item `inboxID` is delivered (`session.inbox.update`): steered it wakes the session, queued it waits for a turn's start. */
    deliver: (sessionID: string, inboxID: string, delivery: "steer" | "queue") => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.changeDelivery(session, inboxID, delivery)))),
    /** The session's queued prompts are delivered as one (the escape plugin's queue merge): one merged prompt, the originals cancelled. */
    merge: (sessionID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.merge(session)))),
    /** The owner moves an idle session to `directory` (host law: move): from then on that location's copies decide it. */
    move: (sessionID: string, directory: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.move(session, directory)))),
    /** The owner commits a history-only revert at `messageID` of an idle session with no queued input. */
    revert: (sessionID: string, messageID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.revert(session, messageID)))),
    /** The session is deleted. */
    remove: (sessionID: string) =>
      run(Option.match(Option.fromNullishOr(host.sessions.get(sessionID)), { onNone: () => Effect.void, onSome: host.removeSession })),
    /** The owner archives the session from a client. */
    archive: (sessionID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.archive(session)))),
    /** A client unarchives the session: a plugin's synthetic message is admitted again. */
    unarchive: (sessionID: string) => sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.unarchive(session)))),
    /** Calls an RPC method as a client of the host (the TUI, another plugin) would: by its id, or its definition as a client names it. */
    // `directory` picks that location's handler, as a client of that instance reaches it; else the last loaded.
    rpc: (id: string | { readonly id: string }, method: string, input: Schema.Json, directory?: string) =>
      run(host.callRpc(Match.value(id).pipe(Match.when(Predicate.isString, (named) => named), Match.orElse((definition) => definition.id)), method, input, directory)),
    /**
     * The same call as an Effect for a client's own fiber in the world (`runtime.fork`, a TUI's heartbeat): it does
     * not run the world to rest itself, so it never nests a run.
     */
    clientRpc: (id: string, method: string, input: Schema.Json) => host.callRpc(id, method, input),
    /**
     * A fault on one RPC method, from now on: its handler dies (the call fails, host law: RPC faults) or never answers
     * (the call waits on the caller's own timeout); `none` clears it.
     */
    rpcFault: (id: string, method: string, fault: RpcFault | "none") =>
      Effect.sync(() => {
        host.record("rpc-fault", { id, method, fault })
        if (fault === "none") host.rpcFaults.delete(`${id}.${method}`)
        else host.rpcFaults.set(`${id}.${method}`, () => fault)
      }),
    /** A fault for each call of one RPC method from now on, by the call's number on it (`RpcFaults`): late, lost, or through. */
    rpcFaultScript: (id: string, method: string, script: RpcFaults) =>
      Effect.sync(() => {
        host.record("rpc-fault", { id, method, fault: "script" })
        host.rpcFaults.set(`${id}.${method}`, script)
      }),
    /** The same tool call again: the message and call ids a first attempt had, as a host replays a call after a restart. */
    toolAgain: (sessionID: string, call: { readonly messageID: string; readonly callID: string }, name: string, input: Schema.Json) =>
      sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.runTool(session, call.messageID, { id: call.callID, name, input }))), Effect.map(answered)),
    /** Calls a tool as a session's model would, outside a turn: its answer. */
    tool: (sessionID: string, name: string, input: Schema.Json) =>
      sessionOf(sessionID).pipe(Effect.flatMap((session) => run(host.runTool(session, host.mint("msg_"), { id: host.mint("call_"), name, input }))), Effect.map(answered)),
    /** Moves virtual time on by `ms`, every timer due on the way firing at its instant. */
    advance: (ms: number) => runtime.advance(ms).pipe(Effect.andThen(unmodelled)),
    /** The server's event loop stalls for `ms`: nothing runs, then every timer due in it fires late (runtime `stall`). */
    stall: (ms: number) => runtime.stall(ms).pipe(Effect.andThen(unmodelled)),
    until,
  }
}

export type World = ReturnType<typeof make>
