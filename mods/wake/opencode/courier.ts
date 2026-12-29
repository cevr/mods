// The way into a session, through OpenCode's plugin context. `layer` works
// through a plain view of the host's sessions, so the laws run it over a
// stand-in host; `fromContext` takes the view from the plugin context.
//
// Where each fact comes from, in the fork:
// - delivery: `ctx.session.synthetic` (packages/core/src/session/session.ts:287-327)
//   admits a synthetic inbox item under the given `id` and wakes the session
//   unless `resume: false`; then it waits for the session's next turn. A wake is
//   a background result (`metadata.background`): a running root reads it when its
//   turn ends (in one digest with the others), a running subagent at its next step.
// - one message per id: admission reconciles by id, first admission wins
//   (packages/core/src/session/inbox.ts:177-222), for a synthetic message and a
//   prompt alike (session.ts:161 `admission.reconcile`).
// - ids: a message id is `msg_` and an ascending identifier, a session id
//   `ses_` and a descending one (packages/schema/src/identifier.ts `create`,
//   packages/schema/src/session-id.ts:9): twelve hex digits of
//   `timestamp * 0x1000 + counter` (bitwise not for descending), then fourteen
//   base62 characters.
// - a fresh session: `Session.create` with an id returns the session already
//   recorded under it (packages/core/src/session.ts:290-292), so a resent start
//   makes one session; its location is `{ directory }` (Location.PublicRef).
// - no such session: the host fails with `Session.NotFoundError`
//   (packages/core/src/session/error.ts:10).
// - a latch's child: `Session.create` with `parentID`, `title`, `agent` and
//   `model` makes the child the subagent tool would, and no turn starts until
//   a prompt. A child takes its parent's metadata unless the creator gives its
//   own, so the mark is written over the parent's. `session.update` replaces
//   the metadata whole, so a mark is merged into what the session has; the TUI
//   reads the change from `session.metadata.updated`.
import { Model, type Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Cause, Clock, DateTime, Effect, Layer, Match, Option, Predicate, Random } from "effect"
import { MARK_KEY, type Mark } from "../latch.ts"
import type { Letter } from "../message.ts"
import { type CallAnswer, type Child, Courier, DeliveryRefused, type Start } from "../service.ts"

/** A synthetic message, as the host's `session.synthetic` takes it. */
export interface Synthetic {
  readonly sessionID: string
  readonly id: string
  readonly text: string
  readonly description: string
  readonly metadata: Record<string, unknown>
  readonly delivery?: "steer"
  readonly resume: boolean
}

/** The host's sessions. Each fails with a `Session.NotFoundError` for a session it does not have. */
export interface Host {
  readonly synthetic: (input: Synthetic) => Effect.Effect<unknown, unknown>
  readonly create: (input: Created) => Effect.Effect<unknown, unknown>
  readonly prompt: (input: { readonly sessionID: string; readonly id: string; readonly text: string }) => Effect.Effect<unknown, unknown>
  readonly get: (sessionID: string) => Effect.Effect<{
    readonly parentID?: string | undefined
    readonly metadata?: Readonly<Record<string, unknown>> | undefined
    readonly time?: { readonly busy?: DateTime.Utc; readonly idle?: DateTime.Utc }
  }, unknown>
  /** Over once nothing of the session runs, the end of its turn included. */
  readonly wait: (sessionID: string) => Effect.Effect<unknown, unknown>
  readonly update: (input: { readonly sessionID: string; readonly metadata: Record<string, unknown> }) => Effect.Effect<unknown, unknown>
}

/** A session as the host's `session.create` takes it: a fire's fresh session, or a latch's child. */
export interface Created {
  readonly id: string
  readonly directory: string
  readonly parentID?: string
  readonly title?: string
  readonly agent?: string
  /** `provider/id#variant`. */
  readonly model?: string
  readonly metadata?: Record<string, unknown>
}

export const messageOf = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message
  if (typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string") return cause.message
  if (typeof cause === "object" && cause !== null && "_tag" in cause && typeof cause._tag === "string") return cause._tag
  return String(cause)
}

/** Whether the host's failure says it has no such session. */
export const notFound = (cause: unknown): boolean => Option.contains(tagOf(cause), "Session.NotFoundError")

/** The tag of a host failure, when it has one. */
const tagOf = (cause: unknown): Option.Option<string> =>
  Option.flatMap(Option.liftPredicate(cause, (value) => Predicate.hasProperty(value, "_tag")), (tagged) => Option.liftPredicate(tagged._tag, Predicate.isString))

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

/** An id minter in the host's format: ids from one minter ascend, or descend with `descending`. */
export const minter = (
  prefix: string,
  descending = false,
  now: () => number = Date.now,
  random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
) => {
  let last = 0
  let counter = 0
  return (): string => {
    const timestamp = now()
    if (timestamp !== last) {
      last = timestamp
      counter = 0
    }
    counter += 1
    const current = BigInt(timestamp) * 0x1000n + BigInt(counter)
    const value = descending ? ~current : current
    const time = Array.from({ length: 6 }, (_, index) =>
      Number((value >> BigInt(40 - 8 * index)) & 0xffn)
        .toString(16)
        .padStart(2, "0"),
    ).join("")
    return `${prefix}${time}${Array.from(random(new Uint8Array(14)), (byte) => BASE62[byte % 62]).join("")}`
  }
}

/**
 * The minter on Effect's `Clock` and `Random`: the same ids, its time and its
 * letters read through the services, so a seeded clock and random replay them.
 */
export const minted = (prefix: string, descending = false): Effect.Effect<string> => {
  let now = 0
  let bytes: ReadonlyArray<number> = []
  const mint = minter(prefix, descending, () => now, (target) => {
    target.set(bytes)
    return target
  })
  return Effect.gen(function* () {
    now = yield* Clock.currentTimeMillis
    bytes = yield* Effect.forEach(Array.from({ length: 14 }), () => Random.nextIntBetween(0, 255))
    return mint()
  })
}

/** The host's refusal of a delivery: no such session (`gone`), an archived one (`archived`: nothing admitted), or another failure. */
const refusal = (sessionID: string) => (cause: unknown): DeliveryRefused =>
  Match.value(Option.getOrElse(tagOf(cause), () => "")).pipe(
    Match.when("Session.NotFoundError", () => new DeliveryRefused({ sessionID, message: "no such session", gone: true })),
    Match.when("Session.ArchivedError", () => new DeliveryRefused({ sessionID, message: messageOf(cause), gone: false, archived: true })),
    Match.orElse(() => new DeliveryRefused({ sessionID, message: messageOf(cause), gone: false })),
  )

/** How the host is to place a letter: as a background result, or at the start of the turn that starts now or next. */
const placed = (letter: Letter, joins: boolean): Pick<Synthetic, "metadata" | "delivery"> => {
  if (joins) return { metadata: { ...letter.metadata }, delivery: "steer" }
  return { metadata: { ...letter.metadata, background: true } }
}

export const layer = (host: Host, mintMessage: Effect.Effect<string> = minted("msg_"), mintSession: Effect.Effect<string> = minted("ses_", true)) =>
  Layer.succeed(Courier, {
    newDelivery: mintMessage,
    busy: (sessionID: string) =>
      host.get(sessionID).pipe(
        Effect.map((session) =>
          Option.exists(Option.map(Option.fromNullishOr(session.time?.busy), DateTime.toEpochMillis), (busy) =>
            Option.match(Option.map(Option.fromNullishOr(session.time?.idle), DateTime.toEpochMillis), { onNone: () => true, onSome: (idle) => busy > idle }),
          ),
        ),
        Effect.orElseSucceed(() => false),
      ),
    settled: (sessionID: string) => host.wait(sessionID).pipe(Effect.ignoreCause),
    newSession: mintSession,
    deliver: (sessionID: string, delivery: string, letter: Letter, resume: boolean, joins = false) =>
      host
        // A background result: the host decides its delivery (it waits for a root's turn to end, steers a subagent's),
        // but for one that joins the turn starting now or next, which is no background result there.
        .synthetic({ sessionID, id: delivery, text: letter.text, description: letter.description, resume, ...placed(letter, joins) })
        .pipe(Effect.asVoid, Effect.mapError(refusal(sessionID))),
    start: (start: Start) =>
      host.create({ id: start.sessionID, directory: start.directory }).pipe(
        Effect.andThen(host.prompt({ sessionID: start.sessionID, id: start.delivery, text: start.text })),
        Effect.asVoid,
        // A session the fire just made is not gone: a failure here goes again.
        Effect.mapError((cause) => new DeliveryRefused({ sessionID: start.sessionID, message: messageOf(cause), gone: false })),
      ),
    parentOf: (sessionID: string) =>
      host.get(sessionID).pipe(
        Effect.map((session) => session.parentID),
        Effect.orElseSucceed(() => undefined),
      ),
    child: (child: Child) =>
      host.get(child.parentID).pipe(
        Effect.mapError(refusal(child.parentID)),
        Effect.flatMap((parent) =>
          host
            .create({
              id: child.sessionID,
              directory: child.directory,
              parentID: child.parentID,
              title: child.title,
              agent: child.agent,
              ...(child.model === undefined ? {} : { model: child.model }),
              metadata: { ...parent.metadata, [MARK_KEY]: { ...child.mark } },
            })
            .pipe(Effect.mapError((cause) => new DeliveryRefused({ sessionID: child.sessionID, message: messageOf(cause), gone: false }))),
        ),
        Effect.asVoid,
      ),
    mark: (sessionID: string, mark: Mark | undefined) =>
      host.get(sessionID).pipe(
        Effect.flatMap((session) => {
          const { [MARK_KEY]: _, ...rest } = session.metadata ?? {}
          return host.update({ sessionID, metadata: mark === undefined ? rest : { ...rest, [MARK_KEY]: { ...mark } } })
        }),
        Effect.mapError(refusal(sessionID)),
        Effect.asVoid,
      ),
  })

type StoredContext = Effect.Success<ReturnType<Plugin.Context["session"]["context"]>>

/**
 * How the host's call `call` went, read from its session's context (`session.context`: the messages from the newest
 * compaction on): its part `completed` is committed, `error` failed, any other state running. No such part is
 * `missing` only if the window covers the call, otherwise `unknown`; no such session `gone`; a context that
 * could not be read is `unreadable`, regardless of the process's liveness.
 */
export const callAnswer =
  (context: (sessionID: string) => Effect.Effect<StoredContext, unknown>) =>
  (sessionID: string, call: string, message?: string): Effect.Effect<CallAnswer> =>
    readCalls(context(sessionID)).pipe(Effect.map((answer) => answer(call, message)))

/** Read stored parts once, not the provider request (which can rewrite or omit them). In a compaction hook this runs before the window changes. */
const readCalls = (context: Effect.Effect<StoredContext, unknown>) => {
  type Answer = (call: string, message?: string) => CallAnswer
  return context.pipe(
    Effect.map((messages): Answer => {
      const calls = messages.flatMap((entry) =>
        Match.value(entry).pipe(
          Match.when({ type: "assistant" }, ({ content, id }) => content.filter((part) => part.type === "tool").map((part) => ({ message: id, part }))),
          Match.orElse(() => []),
        ),
      )
      const boundary = Arr.findLast(messages, (entry) => entry.type === "compaction" && entry.status === "completed")
      return (call, message) =>
        Option.match(Arr.findLast(calls, ({ part, message: carrier }) => part.id === call && !Option.exists(Option.fromUndefinedOr(message), (id) => id !== carrier)), {
          onSome: ({ part }) => answerOf(part.state.status),
          onNone: () =>
            Match.value(Option.match(boundary, { onNone: () => true, onSome: ({ id }) => Option.exists(Option.fromUndefinedOr(message), (carrier) => carrier > id) })).pipe(
              Match.when(true, (): CallAnswer => "missing"),
              Match.orElse((): CallAnswer => "unknown"),
            ),
        })
    }),
    Effect.catchCause((cause) =>
      Match.value(Option.exists(Cause.findErrorOption(cause), notFound)).pipe(
        Match.when(true, () => Effect.succeed<Answer>(() => "gone")),
        Match.orElse(() => Effect.succeed<Answer>(() => "unreadable")),
      ),
    ),
  )
}

/** What a call part's state says of its answer; any state not named is still running. */
const answerOf = (status: string): CallAnswer =>
  Match.value(status).pipe(
    Match.when("completed", (): CallAnswer => "committed"),
    Match.when("error", (): CallAnswer => "failed"),
    Match.orElse((): CallAnswer => "running"),
  )

type Ids = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type Create = NonNullable<Parameters<Plugin.Context["session"]["create"]>[0]>
type Directory = NonNullable<Create["location"]>["directory"]
type Agent = NonNullable<Create["agent"]>
type Metadata = NonNullable<Create["metadata"]>

/** A session id as the host types it. */
const sessionOf = (id: string) => id as Ids["sessionID"]

/** The host's sessions through the plugin context. */
export const fromContext = (ctx: Plugin.Context) =>
  layer({
    synthetic: (input) => ctx.session.synthetic({ ...input, sessionID: input.sessionID as Ids["sessionID"], id: input.id as Ids["id"] }),
    create: (input) =>
      Effect.try(() => (input.model === undefined ? undefined : Model.Ref.parse(input.model))).pipe(Effect.flatMap((model) =>
        ctx.session.create({
          id: input.id as Ids["sessionID"],
          location: { directory: input.directory as Directory },
          ...(input.parentID === undefined ? {} : { parentID: input.parentID as Ids["sessionID"] }),
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.agent === undefined ? {} : { agent: input.agent as Agent }),
          ...(model === undefined ? {} : { model }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata as Metadata }),
        }),
      )),
    prompt: (input) => ctx.session.prompt({ sessionID: input.sessionID as Ids["sessionID"], id: input.id as Ids["id"], text: input.text }),
    get: (sessionID) => ctx.session.get({ sessionID: sessionOf(sessionID) }),
    wait: (sessionID) => ctx.session.wait({ sessionID: sessionOf(sessionID) }),
    update: (input) => ctx.session.update({ sessionID: sessionOf(input.sessionID), metadata: input.metadata as Metadata }),
  })

/** How a host call went, through the plugin context's `session.context`. */
export const answeredOf = (ctx: Plugin.Context) => callAnswer((sessionID) => ctx.session.context({ sessionID: sessionOf(sessionID) }))

/** The authoritative view before a compaction changes which stored parts `context` returns. */
export const beforeCompaction = (ctx: Plugin.Context, sessionID: Ids["sessionID"]) => readCalls(ctx.session.context({ sessionID }))

/** A move changes location, not the session id or the history it refers to. */
export const ownerHere = (ctx: Plugin.Context) => (sessionID: string) =>
  ctx.session.get({ sessionID: sessionOf(sessionID) }).pipe(
    Effect.map((session) => session.location.directory === ctx.location.directory),
    Effect.orElseSucceed(() => false),
  )

/** When the session's running turn started (its last busy time, after its last idle one); none when no turn runs or it cannot be read. */
export const turnOf = (ctx: Plugin.Context) => (sessionID: string) =>
  ctx.session.get({ sessionID: sessionOf(sessionID) }).pipe(
    Effect.map((session) =>
      Option.filter(Option.map(Option.fromNullishOr(session.time.busy), DateTime.toEpochMillis), (busy) =>
        Option.match(Option.map(Option.fromNullishOr(session.time.idle), DateTime.toEpochMillis), { onNone: () => true, onSome: (idle) => busy > idle }),
      ),
    ),
    Effect.orElseSucceed(() => Option.none<number>()),
  )

/**
 * Whether a turn of the session runs now: its last busy time is after its last idle one (`session.time`, as the
 * host keeps them). A session that cannot be read is not busy: its letter then waits the window and wakes it.
 */
export const busyOf = (ctx: Plugin.Context) => (sessionID: string) =>
  ctx.session.get({ sessionID: sessionOf(sessionID) }).pipe(
    Effect.map((session) =>
      Option.exists(Option.map(Option.fromNullishOr(session.time.busy), DateTime.toEpochMillis), (busy) =>
        Option.match(Option.map(Option.fromNullishOr(session.time.idle), DateTime.toEpochMillis), { onNone: () => true, onSome: (idle) => busy > idle }),
      ),
    ),
    Effect.orElseSucceed(() => false),
  )
