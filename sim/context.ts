// A plugin's context on the simulated host: the domains of OpenCode's
// `Plugin.Context` the world models (OPERATIONS), each onto host.ts. Storage
// and the tool editor are typed by the fork's own interfaces, so the compiler
// holds their shapes to the real ones. Anything else a plugin reaches for is
// unmodelled: the reach is recorded, a call of it dies naming it, and the
// world's next operation fails with its name, so a plugin can never pass on a
// host the world made up.
import type { Plugin } from "@opencode/plugin/effect"
import { Provider } from "@opencode/schema/provider"
import { Array as Arr, Effect, Option, Order, Predicate, Queue, Schema, type Scope, Stream, Struct, type Types } from "effect"
import { type AgentEditor, AutomationCreateInput, AutomationListInput, type Handler, type Hook, type HookInput, type Host, type Login, type Published, SessionArchived, type Subscriber } from "./host.ts"
import { permissionAssert, permissionGet, permissionList, permissionReply } from "./host-permission.ts"
import { makeSkillCatalog } from "./host-skills.ts"
import { type JsonObject, plain } from "./runtime.ts"

/** A plugin as OpenCode loads it: its definition, where, and its options. */
export interface Loaded {
  readonly plugin: Plugin.Plugin
  readonly directory: string
  readonly options: JsonObject
}

type Storage = Plugin.Context["storage"]
type ToolEditor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]
type IntegrationEditor = Parameters<Parameters<Plugin.Context["integration"]["transform"]>[0]>[0]
/** A mark an integration reports on a login: `needs_auth` asks its owner to sign in again. */
interface Mark {
  readonly status: "needs_auth"
  readonly message: string
  readonly url?: string
}
/** A stored value's rev, as the fork's KV.setIf reads it (`$.rev`). */
const decodeRev = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Number }))

type ProviderEditor = Parameters<Parameters<Plugin.Context["provider"]["transform"]>[0]>[0]

/** Where a session stands in a list: its last update, then its id. */
interface ListedAt {
  readonly id: string
  readonly updated: number
}

/** The operations the world's plugin context offers, by path: the static test holds a law to each one. */
export const OPERATIONS = [
  "options",
  "location",
  "storage.get",
  "storage.set",
  "storage.setIf",
  "storage.remove",
  "storage.scan",
  "event.subscribe",
  "tool.transform",
  "tool.list",
  "tool.hook",
  "shell.hook",
  "rpc",
  "rpc.register",
  "session.hook",
  "session.get",
  "session.list",
  "session.context",
  "session.compact",
  "session.synthetic",
  "session.wait",
  "session.create",
  "session.prompt",
  "session.stop",
  "session.interrupt",
  "session.generate",
  "plugin.list",
  "permission.assert",
  "permission.list",
  "permission.get",
  "permission.reply",
  "skill.list",
  "skill.transform",
  "skill.reload",
  "session.update",
  "session.move",
  "session.switchModel",
  "session.switchAgent",
  "model.list",
  "model.default",
  "provider.list",
  "provider.get",
  "agent.list",
  "agent.get",
  "agent.transform",
  "session.remove",
  "provider.transform",
  "integration.get",
  "integration.transform",
  "integration.connection",
  // OpenCode's automation store: its create, list and delete, one domain as `integration.connection` is.
  "experimental.automation",
] as const

/** Property names a runtime probes on any object (a promise check, a JSON or inspect hook): not a plugin's reach. */
const PROBES = new Set(["then", "toJSON", "constructor", "asymmetricMatch", "$$typeof", "nodeType", "tagName", "toString", "valueOf"])

/** The context's plain data, not domains: an absent optional field in them (a location's workspace) reads as absent. */
const DATA = new Set(["options", "location"])

const SessionInput = Schema.Struct({ sessionID: Schema.String })
const CompactInput = Schema.Struct({ sessionID: Schema.String, reason: Schema.optional(Schema.Literals(["auto", "manual"])) })
const SyntheticInput = Schema.Struct({
  sessionID: Schema.String,
  id: Schema.optional(Schema.String),
  text: Schema.String,
  description: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  // Steered, the host's default: taken at the session's next step. A queued one (after the turn) is not modelled.
  delivery: Schema.optional(Schema.Literals(["steer"])),
  resume: Schema.optional(Schema.Boolean),
})
const CreateInput = Schema.Struct({
  id: Schema.optional(Schema.String),
  location: Schema.optional(Schema.Struct({ directory: Schema.String })),
  parentID: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optional(Schema.String) })),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
})
const PromptInput = Schema.Struct({ sessionID: Schema.String, id: Schema.optional(Schema.String), text: Schema.String })
// `archived` archives or unarchives, as the fork's plugin host does since upstream 3c019e9199 (packages/core/src/plugin/host.ts `update`).
const UpdateInput = Schema.Struct({
  sessionID: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  archived: Schema.optional(Schema.Boolean),
})
const MoveInput = Schema.Struct({ sessionID: Schema.String, directory: Schema.String })
const SwitchModelInput = Schema.Struct({
  sessionID: Schema.String,
  model: Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optional(Schema.String) }),
})
const SwitchAgentInput = Schema.Struct({ sessionID: Schema.String, agent: Schema.String })
const ListInput = Schema.Struct({
  parentID: Schema.optional(Schema.NullOr(Schema.String)),
  directory: Schema.optional(Schema.String),
  // true lists only the sessions a client archived, false leaves them out (the fork's store `list`).
  archived: Schema.optional(Schema.Boolean),
  order: Schema.optional(Schema.Literals(["asc", "desc"])),
  limit: Schema.optional(Schema.Number),
  cursor: Schema.optional(Schema.String),
})
/** A list's cursor to its next page, as the fork makes one (session.ts `list`): the list's filter and the last session read. */
const ListCursor = Schema.fromJsonString(
  Schema.Struct({ filter: ListInput.mapFields(Struct.omit(["limit", "cursor"])), after: Schema.Struct({ id: Schema.String, updated: Schema.Number }) }),
)
const GenerateInput = Schema.Struct({ sessionID: Schema.String, prompt: Schema.String })
/** The Location a catalog read names: the plugin's own when absent. */
const At = Schema.optional(Schema.Struct({ directory: Schema.String }))
const ProviderInput = Schema.Struct({ providerID: Schema.String, location: At })
const AgentInput = Schema.Struct({ agentID: Schema.String, location: At })
const LocationInput = Schema.Struct({ location: At })
const SubscribeInput = Schema.Struct({ types: Schema.optional(Schema.Array(Schema.String)) })
const AutomationDeleteInput = Schema.Struct({ automationID: Schema.String })

/**
 * A plugin's input to an operation, parsed as the host's schema would: a malformed one is the plugin's defect. A field
 * the world does not read is refused, not dropped: the host would act on it, so the world would be kinder than it.
 */
const parse =
  <S extends Schema.Codec<unknown, unknown>>(schema: S, operation: string) =>
  <I>(input: I): Effect.Effect<S["Type"]> =>
    Schema.decodeUnknownEffect(schema)(plain(input), { onExcessProperty: "error" }).pipe(
      Effect.catch((error) => Effect.die(new Error(`sim: ${operation} got an input the host refuses: ${error.message}`))),
    )

/** The context for one copy of a plugin. */
export const contextFor = (host: Host, loaded: Loaded, instance: number, plugin: string) => {
  const namespace = host.storage.get(plugin) ?? new Map<string, Schema.Json>()
  host.storage.set(plugin, namespace)
  host.directories.set(instance, loaded.directory)
  host.plugins.set(instance, plugin)

  /** An unmodelled reach: recorded for the world to fail on, and a call of it dies naming it. */
  const unmodelled = (path: string) => {
    host.unmodelled.push(path)
    host.record("unmodelled", { path })
    return () => Effect.die(new Error(`sim: the world does not model ${path}; add it with a law in sim/host-laws.ts`))
  }

  /** A view of `value` whose missing members are unmodelled reaches, and whose domains (one level down) are guarded too. */
  const guarded = <A extends { readonly [key: string]: unknown }>(value: A, path: string, depth: number): A =>
    new Proxy(value, {
      get: (target, key) => {
        if (Predicate.isSymbol(key) || PROBES.has(key)) return Object.getOwnPropertyDescriptor(target, key)?.value
        const found = Object.getOwnPropertyDescriptor(target, key)
        if (found === void 0) return unmodelled(`${path}.${key}`)
        if (depth > 0 && !DATA.has(key) && Predicate.isObject(found.value) && !Predicate.isFunction(found.value) && !Effect.isEffect(found.value))
          return guarded(found.value, `${path}.${key}`, depth - 1)
        return found.value
      },
    })

  const storage: Storage = {
    get: (key) => Effect.sync(() => namespace.get(key)),
    set: (key, value) =>
      Effect.suspend(() => {
        // A write the test made fail (sim/faults.ts): it dies, the value not stored.
        if (host.faults.takeWrite(plugin)) {
          host.record("store-set-failed", { plugin, key })
          return Effect.die(new Error(`sim: a write of ${plugin}'s storage failed`))
        }
        namespace.set(key, plain(value))
        host.record("store-set", { plugin, key, value })
        return Effect.void
      }),
    // The fork's KV.setIf: written only over the rev read (a stored value without one counts as 0), or with no rev
    // only into an absent key; a write the test made fail dies, as `set`'s does.
    setIf: (key, value, rev) =>
      Effect.suspend(() => {
        const stored = Option.fromUndefinedOr(namespace.get(key))
        const storedRev = Option.getOrElse(Option.map(Option.flatMap(stored, decodeRev), (each) => each.rev), () => 0)
        const matches = Option.match(Option.fromUndefinedOr(rev), { onNone: () => Option.isNone(stored), onSome: (want) => Option.isSome(stored) && storedRev === want })
        if (!matches) {
          host.record("store-set-if-lost", { plugin, key, rev: Option.getOrElse(Option.fromUndefinedOr(rev), () => -1) })
          return Effect.succeed(false)
        }
        if (host.faults.takeWrite(plugin)) {
          host.record("store-set-failed", { plugin, key })
          return Effect.die(new Error(`sim: a write of ${plugin}'s storage failed`))
        }
        namespace.set(key, plain(value))
        host.record("store-set", { plugin, key, value })
        return Effect.succeed(true)
      }),
    remove: (key) =>
      Effect.sync(() => {
        if (namespace.delete(key)) host.record("store-remove", { plugin, key })
      }),
    scan: (input) =>
      Effect.sync(() => {
        const matching = [...namespace.entries()]
          .filter(([key]) => key.startsWith(input.prefix) && key > (input.after ?? ""))
          .toSorted(([left], [right]) => Order.String(left, right))
        const entries = matching.slice(0, input.limit ?? matching.length).map(([key, value]) => ({ key, value }))
        if (entries.length < matching.length) return { entries, next: entries.at(-1)?.key }
        return { entries }
      }),
  }

  const own = host.tools.get(instance) ?? new Map()
  const gone = host.removed.get(instance) ?? new Set<string>()
  const edits = host.updates.get(instance) ?? []
  const editor: ToolEditor = {
    list: () => [...own.values()].map((tool) => ({ ...tool, id: tool.name })),
    get: (id) => Option.getOrUndefined(Option.map(Option.fromNullishOr(own.get(id)), (tool) => ({ ...tool, id }))),
    namespace: () => void unmodelled("ctx.tool.transform: editor.namespace"),
    add: (tool) => {
      own.set(tool.name, tool)
      host.record("tool-added", { name: tool.name, instance })
    },
    update: (id, change) => {
      edits.push({ id, change })
      host.record("tool-updated", { name: id, instance })
    },
    remove: (id) => {
      gone.add(id)
      host.record("tool-removed", { name: id, instance })
    },
  }

  /** A registration that ends with the copy's scope. */
  const registration = <A>(acquire: () => A, release: (value: A) => void): Effect.Effect<{ readonly dispose: Effect.Effect<void> }, never, Scope.Scope> =>
    Effect.acquireRelease(Effect.sync(acquire), (value) => Effect.sync(() => release(value))).pipe(Effect.as({ dispose: Effect.void }))

  const subscribe = (input: typeof SubscribeInput.Type) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const subscriber: Subscriber = {
            directory: loaded.directory,
            types: Option.map(Option.fromNullishOr(input.types), (types) => new Set(types)),
            queue: yield* Queue.unbounded<Published>(),
          }
          host.subscribers.add(subscriber)
          return subscriber
        }),
        (subscriber) => Effect.sync(() => void host.subscribers.delete(subscriber)),
      ).pipe(Effect.map((subscriber) => Stream.fromQueue(subscriber.queue))),
    )

  const register = <A>(definition: { readonly id: string }, handlers: { readonly [method: string]: Handler } & A) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const entry = { directory: loaded.directory, methods: handlers }
        host.rpcs.set(definition.id, [...(host.rpcs.get(definition.id) ?? []), entry])
        host.record("rpc-registered", { id: definition.id, instance })
        /** An event of the RPC: every client subscribed to its name gets its data, as JSON across the wire. */
        const emit = <D>(name: string, data: D) =>
          Effect.gen(function* () {
            host.record("rpc-event", { id: definition.id, name })
            for (const subscriber of host.rpcEvents.get(definition.id) ?? []) if (subscriber.name === name) yield* Queue.offer(subscriber.queue, plain(data))
          })
        const dispose = Effect.sync(() => {
          const remaining = (host.rpcs.get(definition.id) ?? []).filter((current) => current !== entry)
          if (remaining.length > 0) host.rpcs.set(definition.id, remaining)
          else host.rpcs.delete(definition.id)
        })
        return { dispose, events: { emit } }
      }),
      ({ dispose }) => dispose,
    )

  /** A client's subscription to one of an RPC's events: its data as they are emitted, for the subscription's life. */
  const rpcEvents = (id: string) => ({
    subscribe: (name: string) =>
      Stream.unwrap(
        Effect.acquireRelease(
          Effect.gen(function* () {
            const subscriber = { name, queue: yield* Queue.unbounded<Schema.Json>() }
            const all = host.rpcEvents.get(id) ?? new Set()
            host.rpcEvents.set(id, all)
            all.add(subscriber)
            return subscriber
          }),
          (subscriber) => Effect.sync(() => void host.rpcEvents.get(id)?.delete(subscriber)),
        ).pipe(Effect.map((subscriber) => Stream.fromQueue(subscriber.queue))),
      ),
  })

  /** A client of an RPC: any method name, answered as the host answers it (a method no plugin registered fails), and its events. */
  const client = (definition: { readonly id: string }) =>
    new Proxy(
      {},
      {
        get: (_target, method) => {
          if (Predicate.isSymbol(method) || PROBES.has(method)) return void 0
          if (method === "events") return rpcEvents(definition.id)
          return <I>(input: I) => host.callRpc(definition.id, method, plain(input), loaded.directory)
        },
      },
    )

  /** A login as the integration lists it. */
  const connectionOf = (marks: ReadonlyMap<string, Schema.Json>) => (login: Login) => ({
    type: "credential" as const,
    id: login.id,
    label: login.label,
    method: login.method ?? ("oauth" as const),
    ...Option.match(Option.fromNullishOr(marks.get(login.id)), { onNone: () => ({}), onSome: (status) => ({ status }) }),
  })

  const IntegrationInput = Schema.Struct({ integrationID: Schema.String })
  const integrationOf = (integrationID: string) =>
    Effect.fromOption(Option.fromNullishOr(host.integrations.get(integrationID))).pipe(Effect.mapError(() => host.catalogNotFound("integration")))

  const integration = {
    get: <I>(input: I) =>
      parse(
        IntegrationInput,
        "integration.get",
      )(input).pipe(
        Effect.flatMap(({ integrationID }) =>
          integrationOf(integrationID).pipe(
            Effect.map((held) => ({ data: { id: integrationID, name: integrationID, methods: [], connections: held.logins.map(connectionOf(held.marks)) } })),
          ),
        ),
      ),
    transform: (callback: (editor: IntegrationEditor) => void) =>
      registration(
        () =>
          callback({
            list: () => [...host.integrations.keys()].map((id) => ({ id, name: id })),
            get: (id) => Option.getOrUndefined(Option.map(Option.fromNullishOr(host.integrations.get(id)), () => ({ id, name: id }))),
            update: (id) => void unmodelled(`ctx.integration.transform: editor.update(${id})`),
            remove: (id) => void unmodelled(`ctx.integration.transform: editor.remove(${id})`),
            method: {
              list: () => [],
              update: (method) => host.record("integration-method", { integrationID: method.integrationID, method: method.method.type, instance }),
              remove: (integrationID) => void unmodelled(`ctx.integration.transform: editor.method.remove(${integrationID})`),
            },
          }),
        () => void 0,
      ),
    connection: {
      active: (integrationID: string) =>
        Effect.sync(() =>
          Option.getOrUndefined(
            Option.flatMap(Option.fromNullishOr(host.integrations.get(integrationID)), (held) =>
              Option.flatMap(held.active, (id) => Option.map(Option.fromNullishOr(held.logins.find((login) => login.id === id)), connectionOf(held.marks))),
            ),
          ),
        ),
      resolve: (connection: { readonly type: string; readonly id?: string }) =>
        Effect.sync(() => {
          for (const held of host.integrations.values())
            for (const login of held.logins)
              if (connection.type === "credential" && login.id === connection.id && login.method === "key")
                return { type: "key" as const, key: login.access }
              else if (connection.type === "credential" && login.id === connection.id)
                return {
                  type: "oauth" as const,
                  methodID: Option.getOrElse(Option.fromNullishOr(login.methodID), () => "claude-max"),
                  access: login.access,
                  refresh: login.refresh,
                  expires: login.expires,
                  ...Option.match(Option.fromNullishOr(login.metadata), { onNone: () => ({}), onSome: (metadata) => ({ metadata }) }),
                }
          return void 0
        }),
      /** A mark on a login, or its clearing: the integration lists it on the connection until it is cleared. */
      status: (input: { readonly integrationID: string; readonly connection: { readonly type: string; readonly id?: string }; readonly status?: Mark }) =>
        Effect.sync(() => {
          const id = input.connection.id ?? ""
          const mark = Option.fromNullishOr(input.status)
          host.record("connection-status", { integrationID: input.integrationID, credentialID: id, status: Option.match(mark, { onNone: () => "", onSome: (set) => set.status }) })
          const held = host.integrations.get(input.integrationID)
          Option.match(mark, { onNone: () => held?.marks.delete(id), onSome: (set) => held?.marks.set(id, plain(set)) })
        }),
    },
  }

  /** A provider as the catalog records it: its activation, no models of its own. */
  const recordOf = (id: string) => ({
    provider: { ...Provider.Info.empty(Provider.ID.make(id)), activation: host.activations.get(id) ?? "auto" },
    models: new Map(),
  })

  /**
   * The catalog's transform: a plugin may turn a provider on (`activation`); nothing else is modelled. A change
   * publishes `provider.updated`, then `model.updated` (the fork's model catalog follows the providers'), for the
   * copy's Location.
   */
  const providerTransform = (callback: (editor: ProviderEditor) => void) =>
    Effect.gen(function* () {
      const before = host.providers().map((provider) => provider.id).join(",")
      const registered = yield* providerRegistration(callback)
      if (host.providers().map((provider) => provider.id).join(",") === before) return registered
      yield* changed("provider.updated")
      yield* changed("model.updated")
      return registered
    })

  const providerRegistration = (callback: (editor: ProviderEditor) => void) =>
    registration(
      () =>
        callback({
          list: () => [...host.activations.keys()].map(recordOf),
          get: (id) => Option.getOrUndefined(Option.map(Option.fromNullishOr(host.activations.get(id)), () => recordOf(id))),
          update: (id, change) => {
            const provider: Types.DeepMutable<Provider.Info> = { ...recordOf(id).provider }
            change(provider)
            host.activations.set(id, provider.activation)
            host.record("provider-updated", { id, activation: provider.activation, instance })
          },
          add: (input) => void unmodelled(`ctx.provider.transform: editor.add(${input.info.id})`),
          remove: (id) => void unmodelled(`ctx.provider.transform: editor.remove(${id})`),
          models: {
            set: (id) => void unmodelled(`ctx.provider.transform: editor.models.set(${id})`),
            update: (id, model) => void unmodelled(`ctx.provider.transform: editor.models.update(${id}, ${model})`),
            remove: (id, model) => void unmodelled(`ctx.provider.transform: editor.models.remove(${id}, ${model})`),
          },
        }),
      () => void 0,
    )

  const list = (asked: typeof ListInput.Type) => {
    // A cursor carries the filter and order of the list that made it: what the call names beside it is ignored.
    const from = Option.map(Option.fromUndefinedOr(asked.cursor), Schema.decodeUnknownSync(ListCursor))
    const { limit: _limit, cursor: _cursor, ...named } = asked
    const input = Option.match(from, { onNone: () => named, onSome: (cursor) => cursor.filter })
    const matching = [...host.sessions.values()].filter((session) => {
      const parent = Option.getOrElse(session.parentID, () => "")
      const parentMatches = input.parentID === void 0 || parent === (input.parentID ?? "")
      const archiveMatches = input.archived === void 0 || host.archived.has(session.id) === input.archived
      return parentMatches && archiveMatches && (input.directory === void 0 || session.directory === input.directory)
    })
    // As the fork's store (packages/core/src/session/store.ts `list`): by last update, newest first unless
    // `order: "asc"`, the id string breaking a tie the same way; then `limit`.
    const ascending = Order.combine(
      Order.mapInput(Order.Number, (session: ListedAt) => session.updated),
      Order.mapInput(Order.String, (session: ListedAt) => session.id),
    )
    const orders = { asc: ascending, desc: Order.flip(ascending) }
    const order = orders[input.order ?? "desc"]
    const ordered = matching.toSorted(order)
    const rest = Option.match(from, { onNone: () => ordered, onSome: ({ after }) => ordered.filter((session) => order(session, after) > 0) })
    const page = rest.slice(0, asked.limit ?? rest.length)
    // As the fork: a page that holds anything names the next one, which may be empty; an empty page names none.
    const next = Option.map(Arr.last(page), (last) => Schema.encodeSync(ListCursor)({ filter: input, after: { id: last.id, updated: last.updated } }))
    return { data: page.map(host.infoOf), cursor: Option.match(next, { onNone: () => ({}), onSome: (cursor) => ({ next: cursor }) }) }
  }

  /** A hook of the copy's location, by its domain-qualified name (a session hook's is its own), for the copy's life. */
  const hookOf = (name: string, callback: (input: HookInput) => Effect.Effect<void, unknown>) =>
    registration(
      (): Hook => {
        const hook = { instance, directory: loaded.directory, name, callback }
        host.hooks.push(hook)
        return hook
      },
      (hook) => void host.hooks.splice(host.hooks.indexOf(hook), 1),
    )

  /**
   * A hook of another domain than the session's, kept in the host's hooks under `prefix:name`: only the names the
   * world runs (`modelled`); registering any other is an unmodelled reach.
   */
  const domainHook =
    (prefix: string, modelled: ReadonlySet<string>) =>
    (name: string, callback: (input: HookInput) => Effect.Effect<void, unknown>): Effect.Effect<{ readonly dispose: Effect.Effect<void> }, never, Scope.Scope> => {
      if (!modelled.has(name)) return unmodelled(`ctx.${prefix}.hook(${name})`)()
      return hookOf(`${prefix}:${name}`, callback)
    }

  const session = {
    hook: hookOf,
    get: <I>(input: I) =>
      parse(
        SessionInput,
        "session.get",
      )(input).pipe(
        Effect.flatMap(({ sessionID }) => host.sessionOr(sessionID)),
        Effect.map(host.infoOf),
      ),
    wait: <I>(input: I) => parse(SessionInput, "session.wait")(input).pipe(Effect.flatMap(({ sessionID }) => host.sessionOr(sessionID)), Effect.flatMap(host.settled)),
    // No member at all on a host without it, where a probe finds nothing.
    ...Option.match(host.awaitedOf, {
      onNone: () => ({}),
      onSome: (read) => ({
        awaited: <I>(input: I) => parse(SessionInput, "session.awaited")(input).pipe(Effect.flatMap(({ sessionID }) => host.sessionOr(sessionID)), Effect.map(read)),
      }),
    }),
    remove: <I>(input: I) =>
      parse(
        SessionInput,
        "session.remove",
      )(input).pipe(
        Effect.flatMap(({ sessionID }) => host.sessionOr(sessionID)),
        Effect.flatMap(host.removeSession),
      ),
    interrupt: <I>(input: I) =>
      parse(SessionInput, "session.interrupt")(input).pipe(
        Effect.flatMap(({ sessionID }) => host.sessionOr(sessionID)),
        Effect.flatMap(host.interrupt),
        Effect.map((interrupted) => ({ interrupted })),
      ),
    generate: <I>(input: I) =>
      parse(GenerateInput, "session.generate")(input).pipe(Effect.flatMap((parsed) => host.sessionOr(parsed.sessionID).pipe(Effect.flatMap((found) => host.generate(found, parsed.prompt))))),
    stop: <I>(input: I) =>
      parse(SessionInput, "session.stop")(input).pipe(
        Effect.flatMap(({ sessionID }) => host.sessionOr(sessionID)),
        Effect.flatMap(host.stopSession),
      ),
    list: <I>(input: I) => parse(ListInput, "session.list")(input).pipe(Effect.map(list)),
    context: <I>(input: I) =>
      parse(
        SessionInput,
        "session.context",
      )(input).pipe(
        Effect.flatMap(({ sessionID }) => host.sessionOr(sessionID)),
        Effect.map((found) => host.viewsOf(found, host.contextOf(found))),
      ),
    compact: <I>(input: I) =>
      parse(
        CompactInput,
        "session.compact",
      )(input).pipe(
        Effect.flatMap(({ sessionID, reason }) => host.sessionOr(sessionID).pipe(Effect.flatMap((found) => host.compact(found, Option.fromNullishOr(reason))))),
      ),
    synthetic: <I>(input: I) =>
      parse(
        SyntheticInput,
        "session.synthetic",
      )(input).pipe(
        Effect.flatMap((parsed) =>
          host.sessionOr(parsed.sessionID).pipe(
            // A plugin's synthetic message keeps its input, so an archived session refuses it, typed, and admits nothing (the fork's SessionAdmission.typed).
            Effect.filterOrFail(
              (found) => !host.archived.has(found.id),
              (found) => new SessionArchived({ sessionID: found.id, message: `Session ${found.id} is archived` }),
            ),
            Effect.flatMap((found) =>
              host.admit(found, {
                id: parsed.id ?? host.mint("msg_"),
                type: "synthetic",
                text: parsed.text,
                description: parsed.description ?? "",
                metadata: parsed.metadata ?? {},
                resume: parsed.resume !== false,
              }),
            ),
          ),
        ),
      ),
    create: <I>(input: I) =>
      parse(
        CreateInput,
        "session.create",
      )(input).pipe(
        Effect.flatMap((parsed) => host.createSession({ ...parsed, directory: parsed.location?.directory ?? loaded.directory })),
        Effect.map(host.infoOf),
      ),
    prompt: <I>(input: I) =>
      parse(
        PromptInput,
        "session.prompt",
      )(input).pipe(
        Effect.flatMap((parsed) =>
          host
            .sessionOr(parsed.sessionID)
            .pipe(Effect.flatMap((found) => host.admit(found, { id: parsed.id ?? host.mint("msg_"), type: "prompt", text: parsed.text, resume: true }))),
        ),
      ),
    update: <I>(input: I) =>
      parse(
        UpdateInput,
        "session.update",
      )(input).pipe(
        Effect.flatMap((parsed) =>
          host.sessionOr(parsed.sessionID).pipe(
            Effect.flatMap((found) => {
              // An update sets only what the input names: the fork's sets metadata, then archives or unarchives.
              if (parsed.metadata !== void 0) {
                found.metadata = { ...parsed.metadata }
                host.touch(found)
                host.record("session-updated", { sessionID: found.id, metadata: found.metadata })
              }
              const told = Effect.when(host.publish({ type: "session.metadata.updated", data: { sessionID: found.id, metadata: found.metadata } }), Effect.succeed(parsed.metadata !== void 0))
              const archiving = Option.match(Option.fromUndefinedOr(parsed.archived), {
                onNone: () => Effect.void,
                onSome: (archived) =>
                  Effect.asVoid(Effect.all([Effect.when(host.archive(found), Effect.succeed(archived)), Effect.when(host.unarchive(found), Effect.succeed(!archived))])),
              })
              return told.pipe(Effect.andThen(archiving), Effect.map(() => host.infoOf(found)))
            }),
          ),
        ),
      ),
    move: <I>(input: I) =>
      parse(
        MoveInput,
        "session.move",
      )(input).pipe(Effect.flatMap((parsed) => host.sessionOr(parsed.sessionID).pipe(Effect.flatMap((found) => host.move(found, parsed.directory))))),
    switchModel: <I>(input: I) =>
      parse(
        SwitchModelInput,
        "session.switchModel",
      )(input).pipe(Effect.flatMap((parsed) => host.sessionOr(parsed.sessionID).pipe(Effect.flatMap((found) => host.switchModel(found, parsed.model))))),
    switchAgent: <I>(input: I) =>
      parse(
        SwitchAgentInput,
        "session.switchAgent",
      )(input).pipe(Effect.flatMap((parsed) => host.sessionOr(parsed.sessionID).pipe(Effect.flatMap((found) => host.switchAgent(found, parsed.agent))))),
  }

  /** The directory a catalog read is of: the one it names, else the plugin's. */
  const directoryOf = (at: typeof At.Type) => Option.getOrElse(Option.map(Option.fromNullishOr(at), (place) => place.directory), () => loaded.directory)

  /** A catalog change of this copy's Location, as the fork's state publishes one: tagged with the Location. */
  const changed = (type: string) => host.publish({ type, data: {}, location: { directory: loaded.directory } }, loaded.directory)

  /** The agents of a location, as the agent domain answers them. */
  const agentsAt = (input: typeof LocationInput.Type) => [...host.agentsOf(directoryOf(input.location)).values()]
  /** The catalog's models, as the model domain answers them: each with its variants. */
  const catalog = () => host.models.map((entry) => ({ ...entry, variants: entry.variants ?? [] }))

  /**
   * A copy's agents transform, run on the location's agents at each read, in load order, for the copy's life. One that
   * adds an agent changes its Location's catalog, which publishes `agent.updated`.
   */
  const agentTransform = (callback: (editor: AgentEditor) => void) =>
    Effect.gen(function* () {
      const before = host.agentsOf(loaded.directory).size
      const registered = yield* registration(
        () => {
          const transform = { instance, callback }
          host.agentTransforms.push(transform)
          host.record("agent-transform", { instance })
          return transform
        },
        (transform) => void host.agentTransforms.splice(host.agentTransforms.indexOf(transform), 1),
      )
      if (host.agentsOf(loaded.directory).size !== before) yield* changed("agent.updated")
      return registered
    })

  const skill = Option.getOrElse(Option.fromUndefinedOr(host.skills.get(loaded.directory)), () => makeSkillCatalog(loaded.directory))
  host.skills.set(loaded.directory, skill)
  // OpenCode's automation store, as a plugin reaches it on the pin: create, list and delete (host.ts `createAutomation`).
  // Its other experimental domains are unmodelled reaches.
  const experimental = {
    automation: {
      create: <I>(input: I) => parse(AutomationCreateInput, "experimental.automation.create")(input).pipe(Effect.flatMap(host.createAutomation)),
      list: <I>(input?: I) => parse(AutomationListInput, "experimental.automation.list")(input ?? {}).pipe(Effect.flatMap(host.listAutomations)),
      delete: <I>(input: I) => parse(AutomationDeleteInput, "experimental.automation.delete")(input).pipe(Effect.flatMap(({ automationID }) => host.deleteAutomation(automationID))),
    },
  }
  const modelled = {
    experimental: guarded(experimental, "ctx.experimental", 0),
    options: loaded.options,
    location: { directory: loaded.directory },
    storage,
    event: { subscribe: <I>(input: I) => Stream.unwrap(parse(SubscribeInput, "event.subscribe")(input ?? {}).pipe(Effect.map(subscribe))) },
    tool: {
      transform: (callback: (input: ToolEditor) => void) =>
        registration(
          () => {
            host.tools.set(instance, own)
            host.removed.set(instance, gone)
            host.updates.set(instance, edits)
            callback(editor)
          },
          () => {
            host.tools.delete(instance)
            host.removed.delete(instance)
            host.updates.delete(instance)
          },
        ),
      // As the host lists them: a plugin's tool as it registered it; a built-in by its name, its words the host's own.
      list: () =>
        Effect.sync(() =>
          [...host.toolsOf(loaded.directory)].map(([name, info]) =>
            Option.match(info, { onNone: () => ({ id: name, name, description: "" }), onSome: (tool) => ({ ...tool, id: name }) }),
          ),
        ),
      hook: domainHook("tool", new Set(["execute.before", "execute.after"])),
    },
    plugin: { list: () => Effect.sync(() => ({ data: host.pluginsAt(loaded.directory).map((id) => ({ id })) })) },
    shell: { hook: domainHook("shell", new Set(["create.before"])) },
    rpc: Object.assign(client, { register }),
    session,
    skill,
    permission: { assert: permissionAssert(host, unmodelled), list: permissionList(host), get: permissionGet(host), reply: permissionReply(host) },
    model: {
      list: () => Effect.sync(() => ({ data: catalog() })),
      // The model a session with no selection runs on: the host's, as the catalog has it.
      default: () =>
        Effect.sync(() => ({
          data: catalog().find((entry) => entry.providerID === host.model.providerID && entry.id === host.model.id) ?? { ...host.model, variants: [] },
        })),
    },
    integration,
    provider: {
      transform: providerTransform,
      list: () => Effect.sync(() => ({ data: host.providers() })),
      get: <I>(input: I) =>
        parse(
          ProviderInput,
          "provider.get",
        )(input).pipe(
          Effect.flatMap(({ providerID }) => Effect.fromOption(Option.fromNullishOr(host.providers().find((provider) => provider.id === providerID)))),
          Effect.map((data) => ({ data })),
          Effect.mapError(() => host.catalogNotFound("provider")),
        ),
    },
    agent: {
      transform: agentTransform,
      list: <I>(input: I) => parse(LocationInput, "agent.list")(input ?? {}).pipe(Effect.map((parsed) => ({ data: agentsAt(parsed) }))),
      get: <I>(input: I) =>
        parse(
          AgentInput,
          "agent.get",
        )(input).pipe(
          Effect.flatMap((parsed) => Effect.fromOption(Option.fromNullishOr(agentsAt(parsed).find((agent) => agent.id === parsed.agentID)))),
          Effect.map((data) => ({ data })),
          Effect.mapError(() => host.catalogNotFound("agent")),
        ),
    },
  }
  return guarded(modelled, "ctx", 1)
}

export type Modelled = ReturnType<typeof contextFor>

/** Whether the world's context holds every operation it claims: then it stands in for OpenCode's, its other domains unmodelled reaches. */
export const isContext = (value: Modelled): value is Modelled & Plugin.Context =>
  OPERATIONS.every((path) => {
    const [domain = "", operation] = path.split(".")
    const found = Object.getOwnPropertyDescriptor(value, domain)?.value
    if (operation === void 0) return found !== void 0
    const inner: unknown = Object.getOwnPropertyDescriptor(found, operation)?.value
    // `integration.connection` is a domain of its own: its operations are the integration's.
    return Predicate.isFunction(inner) || Predicate.isObject(inner)
  })
