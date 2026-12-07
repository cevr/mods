// RetentionHost through OpenCode's plugin context. `layer` works through a plain view of the host, so its test runs it
// over a stand-in; `fromContext` takes the view from the plugin context.
//
// Where each fact comes from, in the fork (packages/schema/src, core/src):
// - sessions: `session.list` with no directory (every location's, core session/store.ts `list`), oldest first, a page
//   at a time through `cursor.next`; a tree's sessions again by `session.list({ parentID })`, level by level.
// - activity: the newest of `time.created`, `updated`, `busy`, `idle` and `viewed` (schema session.ts `Info`);
//   running: `busy` later than `idle`; archived: `time.archived` (the owner's archive). The fork has no pin.
// - gone: `session.get` fails with `Session.NotFoundError`.
// - remove: `session.remove` (core session.ts `remove`: the HTTP `DELETE /api/session/:id` and the TUI's delete), which
//   interrupts the session, cancels its jobs and deletes it and then its children.
// - markers, through the context's `rpc(definition)` client, from plugins `plugin.list` lists active, each source an
//   entry of `SOURCES` (the registry) whose answer must say `complete: true`:
//   the wakes' `pending` (alarms and monitors: wake; latches: latch, on the asking session and the held child) and
//   `jobs` (a starting or running job), the questions' `open` (the asking session and the one a question is put to),
//   the queue's `get` (an item not done: its session and the subagent it names), and orchestrate's `lost` on the
//   root (a lost unit, lane or open commitment). A call that fails or times out, an answer not complete, or a
//   neighbour not active (still loading after a start, or failed), guards every session of the tree: retention removes nothing it cannot vouch for.
// - not read: a running shell a session started (the registry is the TUI's, `Session.shells`, not the plugin's); an
//   idle session with one has been active within its shell's life.
//
// Like the queue's host (mods/queue/opencode/host.ts), it imports `@opencode/schema` for types only and brands a
// session id itself, and keeps its own copy of each neighbour's RPC definition.
import type { Plugin } from "@opencode/plugin/effect"
import type { SessionID as HostSessionID } from "@opencode/schema/session-id"
import { Array as Arr, Boolean as Bool, DateTime, Record as Rec, type Duration, Effect, Layer, Match, Option, Schema } from "effect"
import type { Guard, SessionFact, Tree } from "../retention.ts"
import { RetentionHost, RetentionHostFailed } from "../service.ts"

/** A session as the host's `session.get` and `session.list` give it: the fields read here. */
export interface SessionRecord {
  readonly id: string
  readonly parentID?: string
  /** The location the session was opened in: its project, as a source's `covers` names one. */
  readonly location: { readonly directory: string }
  readonly time: {
    readonly created: DateTime.Utc
    readonly updated: DateTime.Utc
    readonly busy?: DateTime.Utc
    readonly idle?: DateTime.Utc
    readonly viewed?: DateTime.Utc
    readonly archived?: DateTime.Utc
  }
}

/** One page of `session.list`, and the host's cursor to the next. */
export interface Page<C> {
  readonly data: ReadonlyArray<SessionRecord>
  readonly next: Option.Option<C>
}

/** The host, plainly. Each read fails with whatever the host fails with. */
export interface Host<C> {
  /** A page of every session (`parent` none) or of one session's children, oldest first, from `cursor`. */
  readonly page: (parent: Option.Option<string>, cursor: Option.Option<C>) => Effect.Effect<Page<C>, unknown>
  readonly get: (sessionID: string) => Effect.Effect<SessionRecord, unknown>
  readonly remove: (sessionID: string) => Effect.Effect<unknown, unknown>
  /** The ids of the active plugins. */
  readonly plugins: Effect.Effect<ReadonlyArray<string>, unknown>
  /** A protection source's answer to one ask, undecoded. */
  readonly ask: (source: SourceName, ask: Ask) => Effect.Effect<unknown, unknown>
}

/** One ask of a source: the sessions it is about (`sessionIDs`), and the one session a per-session method takes. */
export interface Ask {
  readonly sessionIDs: ReadonlyArray<string>
  readonly sessionID: string
  /** The locations of `sessionIDs`: an answer must cover each. */
  readonly locations: ReadonlyArray<string>
}

interface Field {
  readonly type: string
  readonly items?: Field
}
const object = (properties: Record<string, Field>, required: ReadonlyArray<string>) => ({ type: "object", properties, required }) as const
const text = { type: "string" } as const
const BY_SESSIONS = object({ sessionIDs: { type: "array", items: text } }, ["sessionIDs"])
const BY_SESSION = object({ sessionID: text }, ["sessionID"])

/** The methods of each neighbour's RPC read here, as it defines them (mods/wake/wake.ts `WAKES`, mods/questions/question.ts `QUESTIONS`, mods/queue/queue.ts `QUEUE`, mods/orchestrate/retention-index.ts `INDEX`). */
export const WAKES = { id: "dotfiles-opencode.wake", methods: { pending: { input: BY_SESSIONS, output: { type: "object" } }, jobs: { input: BY_SESSION, output: { type: "object" } } }, events: {} } as const
export const QUESTIONS = { id: "dotfiles-opencode.questions", methods: { open: { input: BY_SESSIONS, output: { type: "object" } } }, events: {} } as const
export const QUEUE = { id: "dotfiles-opencode.queue", methods: { get: { input: BY_SESSION, output: { type: "object" } } }, events: {} } as const
export const INDEX = {
  id: "dotfiles-opencode.orchestrate.index",
  methods: { index: { input: object({}, []), output: { type: "object" } } },
  events: {},
} as const

/**
 * Orchestrate's archive (mods/log-view/scanner.ts `ARCHIVE`, row LV-3): asked just before a tree's root is removed,
 * while its log can still be read, it scans the log and keeps the tree's live units (and a summary of its closed
 * ones) in a tombstone. A copy that does not answer keeps nothing, and the remove goes on as before.
 */
export const ARCHIVE = {
  id: "dotfiles-opencode.orchestrate.archive",
  methods: { archive: { input: BY_SESSION, output: { type: "object" } } },
  events: {},
} as const

/** The plugin each RPC belongs to, by its id. */
export const PLUGINS = { wake: WAKES.id, questions: QUESTIONS.id, queue: QUEUE.id, orchestrate: "dotfiles-opencode.orchestrate" } as const

/**
 * Every answer read here carries `complete: true`, which its neighbour sets only when every read behind it succeeded
 * (mods/wake/wake.ts `Pending`, `Board`; mods/questions/question.ts `Open`; cmd/queue/server.ts; mods/orchestrate
 * lost-now.ts `LostAnswer`). An answer without it (a neighbour starting, failing inside, or older than this rule) does
 * not decode, so it guards every session of the tree: no source is ever read as "nothing protects" on its word alone.
 */
/**
 * What an answer covers (`covers`): "host", every session of this host (a store kept once per host: the plugin
 * storage, a state dir), one location (an answer read from one checkout's own record), or some locations (orchestrate's
 * index: the locations whose entry is fresh). An answer covers a session only when it is "host" or names the
 * session's location; one that does not cover a session says nothing of it, so the session is kept as `uncovered`
 * (its project is not indexed). An answer that does not say what it covers does not decode.
 */
const Covers = Schema.Union([Schema.Literal("host"), Schema.Struct({ location: Schema.String }), Schema.Struct({ locations: Schema.Array(Schema.String) })])
const COMPLETE = { complete: Schema.Literal(true), covers: Covers }
const Pending = Schema.Struct({ entries: Schema.Array(Schema.Struct({ kind: Schema.String, sessionID: Schema.String, child: Schema.optional(Schema.String) })), ...COMPLETE })
const Jobs = Schema.Struct({ jobs: Schema.Array(Schema.Struct({ sessionID: Schema.String, state: Schema.String })), ...COMPLETE })
const Asked = Schema.Struct({ sessionID: Schema.String, to: Schema.optional(Schema.String) })
const Open = Schema.Struct({ questions: Schema.Array(Asked), held: Schema.optional(Schema.Array(Asked)), ...COMPLETE })
const Queue = Schema.Struct({ items: Schema.Array(Schema.Struct({ state: Schema.String, session: Schema.optional(Schema.String) })), ...COMPLETE })
const Index = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ location: Schema.String, sessions: Schema.Array(Schema.String), unread: Schema.Array(Schema.String), ledgerUnread: Schema.optional(Schema.String), noProject: Schema.optional(Schema.String), fresh: Schema.Boolean })),
  /** The roots that started a step, read from the ledger when the pass asked; with `ledgerUnread` when it did not read. */
  steps: Schema.optional(Schema.Array(Schema.String)),
  ledgerUnread: Schema.optional(Schema.String),
  ...COMPLETE,
})
const NotFound = Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") })

/** How many sessions one page reads. */
export const PAGE = 500

/** How long one call to the host may take before it counts as failed. */
export const CALL_TIMEOUT: Duration.Input = "30 seconds"

type Marks = ReadonlyArray<readonly [string, Guard]>

/** A protection source: one method of a neighbour's RPC whose complete answer names the sessions it protects. */
export interface Source {
  /** The plugin that answers it, by id: while that plugin is not active the source guards every session. */
  readonly plugin: string
  /** Its asks for one tree, each session's location known. */
  readonly asks: (tree: Pick<Tree, "root" | "ids">, where: ReadonlyMap<string, string>) => ReadonlyArray<Ask>
  /** The guards one ask's answer (`call`) gives, decoded; fails with the call, or on an answer that does not decode (`complete` missing included). */
  readonly marks: (call: Effect.Effect<unknown, unknown>, ask: Ask) => Effect.Effect<Marks, unknown>
}

/** Whether `covers` covers every one of `locations`. */
const covering = (covers: typeof Covers.Type, locations: ReadonlyArray<string>) =>
  Match.value(covers).pipe(
    Match.when("host", () => true),
    Match.when({ location: Match.string }, (one) => locations.every((location) => location === one.location)),
    Match.orElse((some) => locations.every((location) => some.locations.includes(location))),
  )

const sourceOf = <S extends Schema.Codec<{ readonly covers: typeof Covers.Type }, unknown>>(plugin: string, answer: S, asks: Source["asks"], marks: (answer: S["Type"], ask: Ask) => Marks): Source => ({
  plugin,
  asks,
  marks: (call, ask) =>
    call.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(answer)),
      Effect.map((decoded) =>
        Bool.match(covering(decoded.covers, ask.locations), {
          onTrue: () => marks(decoded, ask),
          onFalse: (): Marks => ask.sessionIDs.map((id) => [id, "uncovered"] as const),
        }),
      ),
    ),
})
/** Each session's location, by id. */
type Where = ReadonlyMap<string, string>
const at = (where: Where, ids: ReadonlyArray<string>) => ids.flatMap((id) => Option.toArray(Option.fromNullishOr(where.get(id))))
const wholeTree: Source["asks"] = (tree, where) => [{ sessionIDs: tree.ids, sessionID: tree.root, locations: at(where, tree.ids) }]
const eachSession: Source["asks"] = (tree, where) => tree.ids.map((id) => ({ sessionIDs: [id], sessionID: id, locations: at(where, [id]) }))
const also = (id: Option.Option<string>, guard: Guard): Marks => Option.toArray(Option.map(id, (named) => [named, guard] as const))

/**
 * Every protection source retention reads, by name: the registry. A source added here is read by every pass and
 * dry run, under the same rule (`marksOf`), and `fromContext`'s `ASKS` must name its call (the compiler holds it).
 */
export const SOURCES = {
  "wake.pending": sourceOf(PLUGINS.wake, Pending, wholeTree, (answer) =>
    answer.entries.flatMap((entry): Marks =>
      Match.value(entry.kind).pipe(
        Match.when("latch", (): Marks => [[entry.sessionID, "latch"], ...also(Option.fromNullishOr(entry.child), "latch")]),
        Match.orElse((): Marks => [[entry.sessionID, "wake"]]),
      ),
    ),
  ),
  "wake.jobs": sourceOf(PLUGINS.wake, Jobs, eachSession, (answer) => answer.jobs.filter((job) => job.state === "starting" || job.state === "running").map((job) => [job.sessionID, "job"] as const)),
  "questions.open": sourceOf(PLUGINS.questions, Open, wholeTree, (answer) =>
    [...answer.questions, ...(answer.held ?? [])].flatMap((asked): Marks => [[asked.sessionID, "question"], ...also(Option.fromNullishOr(asked.to), "question")]),
  ),
  "queue.get": sourceOf(PLUGINS.queue, Queue, eachSession, (answer, ask) =>
    answer.items.filter((item) => item.state !== "done").flatMap((item): Marks => [[ask.sessionID, "queue"], ...also(Option.fromNullishOr(item.session), "queue")]),
  ),
  // Orchestrate's index (mods/orchestrate/retention-index.ts): every location's entry on the host, whichever copy
  // answers; it covers the locations whose entry is fresh. A session its entry names is kept as a commitment, one
  // whose lost work did not read whole as unread, and every session of a location whose entry was written while the
  // ledger could not be read as ledger-unread (which of them started a step is not known).
  "orchestrate.index": sourceOf(PLUGINS.orchestrate, Index, wholeTree, (answer, ask) => {
    const fresh = answer.entries.filter((entry) => entry.fresh)
    const held = new Set(fresh.flatMap((entry) => entry.sessions))
    const unread = new Set(fresh.flatMap((entry) => entry.unread))
    const blind = new Set(fresh.flatMap((entry) => Option.toArray(Option.as(Option.fromUndefinedOr(entry.ledgerUnread), entry.location))))
    const homeless = new Set(fresh.flatMap((entry) => Option.toArray(Option.as(Option.fromUndefinedOr(entry.noProject), entry.location))))
    // The steps are read when the pass asks: a ledger that did not answer then vouches for no tree, whatever entry.
    const ledgerUnread = Option.isSome(Option.fromUndefinedOr(answer.ledgerUnread)) || ask.locations.some((location) => blind.has(location))
    const noProject = ask.locations.some((location) => homeless.has(location))
    const stepped = new Set(answer.steps ?? [])
    return ask.sessionIDs.flatMap((id): Marks => [
      ...Option.toArray(Option.liftPredicate([id, "step"] as const, () => stepped.has(id))),
      ...Option.toArray(Option.liftPredicate([id, "ledger-unread"] as const, () => ledgerUnread)),
      ...Option.toArray(Option.liftPredicate([id, "no-project"] as const, () => noProject)),
      ...Option.toArray(Option.liftPredicate([id, "commitment"] as const, () => held.has(id))),
      ...Option.toArray(Option.liftPredicate([id, "unread"] as const, () => unread.has(id))),
    ])
  }),
} satisfies Record<string, Source>

export type SourceName = keyof typeof SOURCES
export const SOURCE_NAMES: ReadonlyArray<SourceName> = Rec.keys(SOURCES)

const millis = (time: Option.Option<DateTime.Utc>) => Option.map(time, DateTime.toEpochMillis)

export const factOf = (session: SessionRecord): SessionFact => {
  const busy = millis(Option.fromNullishOr(session.time.busy))
  const idle = millis(Option.fromNullishOr(session.time.idle))
  const times = [session.time.created, session.time.updated, session.time.busy, session.time.idle, session.time.viewed].flatMap((time) => Option.toArray(millis(Option.fromNullishOr(time))))
  return {
    id: session.id,
    parentID: Option.fromNullishOr(session.parentID),
    activity: Math.max(...times),
    running: Option.isSome(busy) && Option.match(idle, { onNone: () => true, onSome: (end) => end < busy.value }),
    archived: Option.isSome(Option.fromNullishOr(session.time.archived)),
  }
}

const failed = (message: string) => (cause: unknown) => new RetentionHostFailed({ message: `${message}: ${String(cause)}` })

export const layer = <C>(host: Host<C>, callTimeout: Duration.Input = CALL_TIMEOUT) => {
  const cut = <A>(call: Effect.Effect<A, unknown>) => Effect.timeout(call, callTimeout)

  /** Every page from the first, oldest first. */
  const all = (parent: Option.Option<string>) =>
    Effect.gen(function* () {
      const found: Array<SessionRecord> = []
      let cursor = Option.none<C>()
      for (;;) {
        const page = yield* cut(host.page(parent, cursor))
        found.push(...page.data)
        if (page.data.length < PAGE || Option.isNone(page.next)) return found
        cursor = page.next
      }
    })

  const session = (sessionID: string) =>
    cut(host.get(sessionID)).pipe(
      Effect.map((found) => Option.some(factOf(found))),
      Effect.catchIf(Schema.is(NotFound), () => Effect.succeedNone),
      Effect.mapError(failed(`read ${sessionID}`)),
    )

  const unread = (tree: Pick<Tree, "ids">): Marks => tree.ids.map((id) => [id, "unread"] as const)

  /**
   * One source's marks over a tree: every session of the tree unless its plugin is active and each ask is answered in
   * time with an answer that decodes, `complete: true` included. A plugin still loading after a start, one that failed,
   * a slow, failing or incomplete answer: each keeps the tree.
   */
  const marksOf = (active: ReadonlyArray<string>, name: SourceName, tree: Pick<Tree, "root" | "ids">, where: Where) => {
    const source = SOURCES[name]
    return Option.match(Option.liftPredicate(source.plugin, (id) => active.includes(id)), {
      onNone: () => Effect.succeed(unread(tree)),
      onSome: () =>
        Effect.map(
          Effect.forEach(source.asks(tree, where), (ask) => source.marks(cut(host.ask(name, ask)), ask).pipe(Effect.catchCause(() => Effect.succeed(unread(tree)))), {
            concurrency: 4,
          }),
          (each) => each.flat(),
        ),
    })
  }

  const guardsOf = (tree: Pick<Tree, "root" | "ids">) =>
    Effect.gen(function* () {
      const active = yield* cut(host.plugins).pipe(Effect.option)
      if (Option.isNone(active)) return unread(tree)
      // Each session's location, read now: an answer counts for a session only when it covers that location.
      const where = yield* Effect.forEach(tree.ids, (id) => Effect.map(cut(host.get(id)), (found) => [id, found.location.directory] as const), { concurrency: 4 }).pipe(Effect.option)
      if (Option.isNone(where)) return unread(tree)
      const located = new Map(where.value)
      const parts = yield* Effect.forEach(SOURCE_NAMES, (name) => marksOf(active.value, name, tree, located), { concurrency: 2 })
      return parts.flat()
    }).pipe(
      Effect.map((marks): ReadonlyMap<string, ReadonlyArray<Guard>> => {
        const guards = new Map<string, Array<Guard>>()
        for (const [id, guard] of marks) if (tree.ids.includes(id)) guards.set(id, Arr.dedupe([...(guards.get(id) ?? []), guard]))
        return guards
      }),
    )

  /** A root and its descendants as the host has them now, level by level. */
  const treeOf = (root: string) =>
    Effect.gen(function* () {
      const top = yield* session(root)
      if (Option.isNone(top)) return []
      const found: Array<SessionFact> = [top.value]
      let level = [root]
      while (level.length > 0) {
        const children = yield* Effect.forEach(level, (id) => all(Option.some(id)), { concurrency: 4 }).pipe(Effect.mapError(failed(`list under ${root}`)))
        const facts = children.flat().map(factOf).filter((fact) => !found.some((seen) => seen.id === fact.id))
        found.push(...facts)
        level = facts.map((fact) => fact.id)
      }
      return found
    })

  return Layer.succeed(
    RetentionHost,
    RetentionHost.of({
      sessions: all(Option.none()).pipe(
        Effect.map((found) => found.map(factOf)),
        Effect.mapError(failed("list the sessions")),
      ),
      session,
      tree: treeOf,
      guards: guardsOf,
      remove: (sessionID) => cut(host.remove(sessionID)).pipe(Effect.asVoid, Effect.mapError(failed(`remove ${sessionID}`))),
    }),
  )
}

/** A session id as the host's calls take it, branded here (see the header). */
const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const sessionIDOf = (sessionID: string): HostSessionID => SessionID.make(sessionID)

type ListInput = NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>
type Cursor = NonNullable<ListInput["cursor"]>

/** The host through the plugin context, read lazily: nothing of the context is touched until a pass or a dry run reads it. */
export const fromContext = (ctx: Plugin.Context) =>
  layer<Cursor>({
    page: (parent, cursor) =>
      Effect.suspend(() => {
        const first: ListInput = Option.match(parent, {
          onNone: (): ListInput => ({ order: "asc", limit: PAGE }),
          onSome: (id): ListInput => ({ parentID: sessionIDOf(id), order: "asc", limit: PAGE }),
        })
        return ctx.session.list(Option.match(cursor, { onNone: () => first, onSome: (at): ListInput => ({ cursor: at, limit: PAGE }) }))
      }).pipe(Effect.map((page) => ({ data: page.data, next: Option.fromNullishOr(page.cursor.next) }))),
    get: (sessionID) => Effect.suspend(() => ctx.session.get({ sessionID: sessionIDOf(sessionID) })),
    remove: (sessionID) =>
      Effect.suspend(() =>
        Effect.andThen(
          ctx.rpc(ARCHIVE).archive({ sessionID }).pipe(Effect.catchCause((cause) => Effect.logWarning("memory: orchestrate kept no tombstone before the sweep", { sessionID, cause }))),
          ctx.session.remove({ sessionID: sessionIDOf(sessionID) }),
        ),
      ),
    plugins: Effect.suspend(() => ctx.plugin.list()).pipe(
      Effect.map((plugins) => plugins.data.filter((plugin) => plugin.state.status === "active").flatMap((plugin) => Option.toArray(Option.fromNullishOr(plugin.id)))),
    ),
    ask: (name, ask) => Effect.suspend(() => ASKS[name](ctx, ask)),
  })

/** Each source's call through the plugin context's RPC client: one entry per `SOURCES` name. */
const ASKS: Record<SourceName, (ctx: Plugin.Context, ask: Ask) => Effect.Effect<unknown, unknown>> = {
  "wake.pending": (ctx, ask) => ctx.rpc(WAKES).pending({ sessionIDs: [...ask.sessionIDs] }),
  "wake.jobs": (ctx, ask) => ctx.rpc(WAKES).jobs({ sessionID: ask.sessionID }),
  "questions.open": (ctx, ask) => ctx.rpc(QUESTIONS).open({ sessionIDs: [...ask.sessionIDs] }),
  "queue.get": (ctx, ask) => ctx.rpc(QUEUE).get({ sessionID: ask.sessionID }),
  "orchestrate.index": (ctx) => ctx.rpc(INDEX).index({}),
}
