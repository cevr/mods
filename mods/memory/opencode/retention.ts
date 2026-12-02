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
// - markers, through the context's `rpc(definition)` client, from plugins `plugin.list` lists active:
//   the wakes' `pending` (alarms and monitors: wake; latches: latch, on the asking session and the held child) and
//   `jobs` (a starting or running job), the questions' `open` (the asking session and the one a question is put to),
//   the queue's `get` (an item not done: its session and the subagent it names), and orchestrate's `lost` on the
//   root (a lost unit, lane or open commitment). A call that fails or times out, or a neighbour not active (still
//   loading after a start, or failed), guards every session of the tree: retention removes nothing it cannot vouch for.
// - not read: a running shell a session started (the registry is the TUI's, `Session.shells`, not the plugin's); an
//   idle session with one has been active within its shell's life.
//
// Like the queue's host (mods/queue/opencode/host.ts), it imports `@opencode/schema` for types only and brands a
// session id itself, and keeps its own copy of each neighbour's RPC definition.
import type { Plugin } from "@opencode/plugin/effect"
import type { SessionID as HostSessionID } from "@opencode/schema/session-id"
import { Array as Arr, DateTime, type Duration, Effect, Layer, Match, Option, Schema } from "effect"
import type { Guard, SessionFact, Tree } from "../retention.ts"
import { RetentionHost, RetentionHostFailed } from "../service.ts"

/** A session as the host's `session.get` and `session.list` give it: the fields read here. */
export interface SessionRecord {
  readonly id: string
  readonly parentID?: string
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
  /** Each neighbour's answer, undecoded. */
  readonly pending: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<unknown, unknown>
  readonly jobs: (sessionID: string) => Effect.Effect<unknown, unknown>
  readonly open: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<unknown, unknown>
  readonly queue: (sessionID: string) => Effect.Effect<unknown, unknown>
  readonly lost: (sessionID: string) => Effect.Effect<unknown, unknown>
}

interface Field {
  readonly type: string
  readonly items?: Field
}
const object = (properties: Record<string, Field>, required: ReadonlyArray<string>) => ({ type: "object", properties, required }) as const
const text = { type: "string" } as const
const BY_SESSIONS = object({ sessionIDs: { type: "array", items: text } }, ["sessionIDs"])
const BY_SESSION = object({ sessionID: text }, ["sessionID"])

/** The methods of each neighbour's RPC read here, as it defines them (mods/wake/wake.ts `WAKES`, mods/questions/question.ts `QUESTIONS`, mods/queue/queue.ts `QUEUE`, mods/orchestrate/lost-now.ts `LOST`). */
export const WAKES = { id: "dotfiles-opencode.wake", methods: { pending: { input: BY_SESSIONS, output: { type: "object" } }, jobs: { input: BY_SESSION, output: { type: "object" } } }, events: {} } as const
export const QUESTIONS = { id: "dotfiles-opencode.questions", methods: { open: { input: BY_SESSIONS, output: { type: "object" } } }, events: {} } as const
export const QUEUE = { id: "dotfiles-opencode.queue", methods: { get: { input: BY_SESSION, output: { type: "object" } } }, events: {} } as const
export const LOST = {
  id: "dotfiles-opencode.orchestrate.lost",
  methods: { lost: { input: object({ sessionID: text, hashes: { type: "array", items: text } }, ["sessionID", "hashes"]), output: { type: "object" } } },
  events: {},
} as const

/** The plugin each RPC belongs to, by its id. */
export const PLUGINS = { wake: WAKES.id, questions: QUESTIONS.id, queue: QUEUE.id, orchestrate: "dotfiles-opencode.orchestrate" } as const

const Pending = Schema.Struct({ entries: Schema.Array(Schema.Struct({ kind: Schema.String, sessionID: Schema.String, child: Schema.optional(Schema.String) })) })
const Jobs = Schema.Struct({ jobs: Schema.Array(Schema.Struct({ sessionID: Schema.String, state: Schema.String })) })
const Asked = Schema.Struct({ sessionID: Schema.String, to: Schema.optional(Schema.String) })
const Open = Schema.Struct({ questions: Schema.Array(Asked), held: Schema.optional(Schema.Array(Asked)) })
const Queue = Schema.Struct({ items: Schema.Array(Schema.Struct({ state: Schema.String, session: Schema.optional(Schema.String) })) })
const Lost = Schema.Struct({ lines: Schema.Array(Schema.String), keys: Schema.Array(Schema.String) })
const NotFound = Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") })

/** How many sessions one page reads. */
export const PAGE = 500

/** How long one call to the host may take before it counts as failed. */
export const CALL_TIMEOUT: Duration.Input = "30 seconds"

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

type Marks = ReadonlyArray<readonly [string, Guard]>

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

  /**
   * One source's marks, decoded; every session of the tree when it fails or its plugin is not active: a plugin still
   * loading after a start, or one that failed, may hold markers it cannot answer for yet.
   */
  const source = <S extends Schema.Top>(active: ReadonlyArray<string>, plugin: string, tree: Pick<Tree, "ids">, schema: S, call: Effect.Effect<unknown, unknown>, marks: (answer: S["Type"]) => Marks) =>
    Option.match(Option.liftPredicate(plugin, (id) => active.includes(id)), {
      onNone: () => Effect.succeed<Marks>(tree.ids.map((id) => [id, "unread"] as const)),
      onSome: () =>
        cut(call).pipe(
          Effect.flatMap((answer) => Schema.decodeUnknownEffect(schema)(answer)),
          Effect.map(marks),
          Effect.catchCause(() => Effect.succeed<Marks>(tree.ids.map((id) => [id, "unread"] as const))),
        ),
    })

  const guardsOf = (tree: Pick<Tree, "root" | "ids">) =>
    Effect.gen(function* () {
      const active = yield* cut(host.plugins).pipe(Effect.option)
      if (Option.isNone(active)) return tree.ids.map((id) => [id, "unread"] as const)
      const on = active.value
      const ids = tree.ids
      const perSession = <S extends Schema.Top>(plugin: string, schema: S, call: (id: string) => Effect.Effect<unknown, unknown>, marks: (answer: S["Type"], id: string) => Marks) =>
        Effect.map(
          Effect.forEach(ids, (id) => source(on, plugin, tree, schema, call(id), (answer) => marks(answer, id)), { concurrency: 4 }),
          (each) => each.flat(),
        )
      const parts = yield* Effect.all(
        [
          source(on, PLUGINS.wake, tree, Pending, host.pending(ids), (answer) =>
            answer.entries.flatMap((entry): Marks =>
              Match.value(entry.kind).pipe(
                Match.when("latch", (): Marks => [[entry.sessionID, "latch"], ...Option.toArray(Option.map(Option.fromNullishOr(entry.child), (child) => [child, "latch"] as const))]),
                Match.orElse((): Marks => [[entry.sessionID, "wake"]]),
              ),
            ),
          ),
          perSession(PLUGINS.wake, Jobs, host.jobs, (answer) =>
            answer.jobs.filter((job) => job.state === "starting" || job.state === "running").map((job) => [job.sessionID, "job"] as const),
          ),
          source(on, PLUGINS.questions, tree, Open, host.open(ids), (answer) =>
            [...answer.questions, ...(answer.held ?? [])].flatMap((asked): Marks => [[asked.sessionID, "question"], ...Option.toArray(Option.map(Option.fromNullishOr(asked.to), (to) => [to, "question"] as const))]),
          ),
          perSession(PLUGINS.queue, Queue, host.queue, (answer, id) =>
            answer.items
              .filter((item) => item.state !== "done")
              .flatMap((item): Marks => [[id, "queue"], ...Option.toArray(Option.map(Option.fromNullishOr(item.session), (named) => [named, "queue"] as const))]),
          ),
          source(on, PLUGINS.orchestrate, tree, Lost, host.lost(tree.root), (answer) => Arr.match(answer.keys, { onEmpty: (): Marks => [], onNonEmpty: (): Marks => [[tree.root, "commitment"]] })),
        ],
        { concurrency: 2 },
      )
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
    remove: (sessionID) => Effect.suspend(() => ctx.session.remove({ sessionID: sessionIDOf(sessionID) })),
    plugins: Effect.suspend(() => ctx.plugin.list()).pipe(
      Effect.map((plugins) => plugins.data.filter((plugin) => plugin.state.status === "active").flatMap((plugin) => Option.toArray(Option.fromNullishOr(plugin.id)))),
    ),
    pending: (ids) => Effect.suspend(() => ctx.rpc(WAKES).pending({ sessionIDs: [...ids] })),
    jobs: (sessionID) => Effect.suspend(() => ctx.rpc(WAKES).jobs({ sessionID })),
    open: (ids) => Effect.suspend(() => ctx.rpc(QUESTIONS).open({ sessionIDs: [...ids] })),
    queue: (sessionID) => Effect.suspend(() => ctx.rpc(QUEUE).get({ sessionID })),
    lost: (sessionID) => Effect.suspend(() => ctx.rpc(LOST).lost({ sessionID, hashes: [] })),
  })
