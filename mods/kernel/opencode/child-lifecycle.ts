import type { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, DateTime, Effect, Match, Option, Order, Predicate, Ref, Result, Schema, Semaphore, Stream, type Types } from "effect"
import { Diagnostic, Fact, Hold, Phase, Terminal, Undetermined, decide, evolve, executionActive, forIncarnation, initial, endsHold, markEndsHold, needsPositions, present, Projection, workEvidence, type Cause, type Snapshot, type WorkEvidence } from "../child-lifecycle.ts"
import { RowFact } from "../child-row.ts"
import { Observation } from "../child-lifecycle.ts"
import { readMark, MarkRead } from "../../wake/latch.ts"
import { HOLD_ENDED_KEY, holdEndedOf } from "@dotfiles/decider/child-hold"
import { noteOf } from "@dotfiles/decider/child-note"
import { CHILD_ROWS } from "./child-row.ts"
import { lifecycleEventTypes } from "../lifecycle-event-types.ts"

type Info = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>
type Location = Pick<Info["location"], "directory" | "workspaceID">

// The close does not carry its admission generation. Keep every visible
// session aggregate position, including events that have no lifecycle effect.
const eventsOf = (ctx: Plugin.Context) => ctx.event.subscribe()
export { eventsOf }
export type Subscribe = (ctx: Plugin.Context) => Stream.Stream<unknown, unknown>

const Position = {
  id: Schema.String,
  created: Schema.Finite,
  // In-process ephemeral events can have an explicit undefined workspaceID;
  // the SDK's JSON stream omits it.
  location: Schema.optional(Schema.Struct({ directory: Schema.String, workspaceID: Schema.optional(Schema.String) })),
}
const Coordinates = { aggregateID: Schema.String, seq: Schema.Int }
const Durable = { ...Position, durable: Schema.Struct({ ...Coordinates, version: Schema.Literal(1) }) }
const Session = { sessionID: Schema.String }
const ErrorType = Schema.Struct({ type: Schema.String, message: Schema.optionalKey(Schema.String) })
const ExecutionEvent = Schema.Union([
  Schema.Struct({ ...Durable, type: Schema.Literal("session.execution.started"), data: Schema.Struct(Session) }),
  Schema.Struct({ ...Durable, type: Schema.Literal("session.execution.succeeded"), data: Schema.Struct(Session) }),
  Schema.Struct({ ...Durable, type: Schema.Literal("session.execution.failed"), data: Schema.Struct({ ...Session, error: ErrorType }) }),
  Schema.Struct({ ...Durable, type: Schema.Literal("session.execution.interrupted"), data: Schema.Struct({ ...Session, reason: Schema.Literals(["user", "shutdown", "superseded", "inactivity"]) }) }),
  Schema.Struct({ ...Durable, type: Schema.Literal("session.step.failed"), data: Schema.Struct({ ...Session, error: ErrorType }) }),
  Schema.Struct({ ...Durable, type: Schema.Literal("session.retry.scheduled"), data: Schema.Struct({ ...Session, error: ErrorType, attempt: Schema.Int, at: Schema.Finite }) }),
])
const InboxRef = { ...Session, inboxID: Schema.String }
const InboxEvent = Schema.Union([
  Schema.Struct({ ...Durable, type: Schema.Literal("session.inbox.enqueued"), data: Schema.Struct({
    ...InboxRef, item: Schema.Struct({
      type: Schema.String,
      payload: Schema.Unknown,
    }),
  }) }),
  Schema.Struct({ ...Durable, type: Schema.Literals(["session.inbox.delivered", "session.inbox.cancelled"]), data: Schema.Struct(InboxRef) }),
])
type InboxEvent = typeof InboxEvent.Type
const AttentionEvent = Schema.Union([
  Schema.Struct({ ...Position, type: Schema.Literal("permission.asked"), data: Schema.Struct({ ...Session, id: Schema.String }) }),
  Schema.Struct({ ...Position, type: Schema.Literal("permission.replied"), data: Schema.Struct({ ...Session, requestID: Schema.String }) }),
  Schema.Struct({ ...Position, type: Schema.Literal("form.created"), data: Schema.Struct({ form: Schema.Struct({ ...Session, id: Schema.String }) }) }),
  Schema.Struct({ ...Position, type: Schema.Literals(["form.replied", "form.cancelled"]), data: Schema.Struct({ ...Session, id: Schema.String }) }),
])
type AttentionEvent = typeof AttentionEvent.Type
const Event = Schema.Union([
  ExecutionEvent,
  InboxEvent,
  AttentionEvent,
  Schema.Struct({ ...Durable, type: Schema.Literal("session.created"), data: Schema.Struct(Session) }),
  Schema.Struct({
    ...Position, type: Schema.Literal("session.deleted"), data: Schema.Struct(Session),
    durable: Schema.Struct({ ...Coordinates, version: Schema.Literal(2) }),
  }),
  Schema.Struct({ ...Durable, type: Schema.Literal("session.revert.committed"), data: Schema.Struct(Session) }),
  Schema.Struct({ ...Position, type: Schema.Literals(["shell.exited", "shell.deleted"]), data: Schema.Struct({ id: Schema.String }) }),
  Schema.Struct({ ...Position, type: Schema.Literal("shell.created"), data: Schema.Struct({ info: Schema.Struct({
    id: Schema.String,
    status: Schema.String,
    metadata: Schema.Struct({ sessionID: Schema.optionalKey(Schema.String), background: Schema.optionalKey(Schema.Boolean), detached: Schema.optionalKey(Schema.Boolean) }),
    time: Schema.Struct({ started: Schema.Finite }),
  }) }) }),
  Schema.Struct({ ...Position, type: Schema.Literal("experimental.job.updated"), data: Schema.Struct({ info: Schema.Struct({
    id: Schema.String, sessionID: Schema.String, kind: Schema.String, status: Schema.String,
    shellID: Schema.optionalKey(Schema.String),
    time: Schema.Struct({ started: Schema.Finite }),
  }) }) }),
])
type Event = typeof Event.Type
export const decodeEvent = Schema.decodeUnknownResult(Event)
const Known = new Set<string>(lifecycleEventTypes)
const PublicPosition = Schema.Struct({
  ...Position, type: Schema.String,
  durable: Schema.Struct({ aggregateID: Schema.String, seq: Schema.Int, version: Schema.Int }),
  data: Schema.Struct({ ...Session, metadata: Schema.optionalKey(Schema.Struct({ [HOLD_ENDED_KEY]: Schema.optionalKey(Schema.Json) })) }),
})
/** The events that can give a session another parent or place, or end it. */
const REPLACES = new Set(["session.created", "session.moved", "session.deleted"])
/** The little of an event that says whether it can matter here. */
const readGlance = Schema.decodeUnknownOption(Schema.Struct({
  type: Schema.String,
  durable: Schema.optional(Schema.Unknown),
  location: Schema.optional(Schema.Struct({ directory: Schema.String, workspaceID: Schema.optional(Schema.String) })),
  data: Schema.optional(Schema.Struct({ sessionID: Schema.optional(Schema.String) })),
}))
const readPosition = Schema.decodeUnknownOption(PublicPosition)
const shellPayload = Schema.decodeUnknownOption(Schema.Struct({
  metadata: Schema.Struct({ source: Schema.Literal("shell"), shellID: Schema.String }),
}))
const isInboxEvent = (event: Event): event is InboxEvent =>
  event.type === "session.inbox.enqueued" || event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled"
const isBoundary = (event: Event): event is Extract<Event, { readonly type: "session.created" | "session.deleted" | "session.revert.committed" }> =>
  event.type === "session.created" || event.type === "session.deleted" || event.type === "session.revert.committed"

const toAttention = (event: AttentionEvent) => {
  const at = event.created
  switch (event.type) {
    case "permission.asked": return { child: event.data.sessionID, id: event.data.id, kind: "permission" as const, at, open: true }
    case "permission.replied": return { child: event.data.sessionID, id: event.data.requestID, kind: "permission" as const, at, open: false }
    case "form.created": return { child: event.data.form.sessionID, id: event.data.form.id, kind: "question" as const, at, open: true }
    default: return { child: event.data.sessionID, id: event.data.id, kind: "question" as const, at, open: false }
  }
}

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const sessionID = Schema.decodeUnknownOption(SessionID)
const readProjection = Schema.decodeUnknownOption(Projection)
const markerOf = ({ time }: Info) => Option.map(Option.fromUndefinedOr(time.created), DateTime.toEpochMillis)
const prefix = "child-lifecycle:"
/** The small per-location index key: beside the location's prefix, so a value scan never returns it. */
const indexPrefix = "child-lifecycle-index:"
const IndexSummary = Schema.Struct({
  child: Schema.String,
  parent: Schema.String,
  live: Schema.Boolean,
  shells: Schema.Array(Schema.String),
})
type IndexSummary = Schema.Schema.Type<typeof IndexSummary>
const readIndex = Schema.decodeUnknownOption(Schema.Array(IndexSummary))
/** How many stored projections a location keeps in memory (each a few hundred bytes to a few KB). */
const STORED_KEPT = 4096
const sampleKey = Schema.encodeSync(Schema.fromJsonString(Schema.Struct({
  view: Observation.mapFields(({ version, child, started, phase, diagnostic, basis }) => ({ version, child, started, phase, diagnostic, basis })),
  mark: MarkRead, at: Schema.Finite, attention: Schema.optionalKey(Schema.Literals(["permission", "question"])),
})))

const holdOf = (hold: "pace" | "sabbath"): Hold => {
  if (hold === "pace") return Hold.cases.Pace.make({})
  return Hold.cases.Sabbath.make({})
}

const causeOf = (type: string): Cause => {
  switch (type) {
    case "provider.content-filter": return "PolicyDenied"
    case "permission.rejected": return "PermissionDenied"
    case "provider.quota":
    case "provider.free-limit":
    case "provider.budget-limit":
    case "provider.model-budget-limit":
    case "provider.go-limit":
    case "provider.chatgpt-limit":
    case "provider.chatgpt-workspace-limit": return "Quota"
    case "provider.rate-limit":
    case "provider.transport":
    case "provider.timeout":
    case "provider.unreachable": return "Transient"
    case "provider.auth":
    case "provider.internal":
    case "provider.invalid-output":
    case "provider.invalid-request": return "ProviderFailure"
    case "provider.unsupported-operation": return "UnsupportedCapability"
    default: return "Unknown"
  }
}

export const executionFact = (
  event: typeof ExecutionEvent.Type,
  parent: string,
): Fact => {
  const child = event.data.sessionID
  const point = { id: event.id, seq: event.durable.seq, at: event.created }
  const execution = (terminal?: typeof Terminal.Type) => {
    if (terminal) return Fact.cases.Execution.make({ child, parent, segment: { point, terminal } })
    return Fact.cases.Execution.make({ child, parent, segment: { point } })
  }
  const note = (diagnostic: typeof Diagnostic.Type) => Fact.cases.Diagnostic.make({ child, parent, note: { point, diagnostic } })
  return Match.value(event).pipe(Match.discriminatorsExhaustive("type")({
    "session.step.failed": ({ data }) => note(Diagnostic.cases.StepError.make({ cause: causeOf(data.error.type) })),
    // A Step the host holds unsent on a plugin's word (the pool's hold) is a hold with its reason, not a retry of a failure.
    "session.retry.scheduled": ({ data }) => note(Match.value(data.error.type).pipe(
      Match.when("route.deferred", () => Diagnostic.cases.Held.make({ reason: Option.getOrElse(Option.fromUndefinedOr(data.error.message), () => ""), at: data.at })),
      Match.orElse(() => Diagnostic.cases.RetryScheduled.make({ at: data.at, attempt: data.attempt, cause: causeOf(data.error.type) })),
    )),
    "session.execution.started": () => execution(),
    "session.execution.succeeded": () => execution(Terminal.cases.Ended.make({ outcome: "succeeded", cause: "Unknown" })),
    "session.execution.failed": ({ data }) => execution(Terminal.cases.Ended.make({ outcome: "failed", cause: causeOf(data.error.type) })),
    "session.execution.interrupted": ({ data }) => execution(interrupted(data.reason)),
  }))
}

export const inboxFact = (event: InboxEvent, parent: string): Fact =>
  Fact.cases.Inbox.make({
    child: event.data.sessionID, parent, id: event.data.inboxID, seq: event.durable.seq,
    ...inboxShell(event),
  })
const inboxShell = (event: InboxEvent) => {
  if (event.type === "session.inbox.enqueued") {
    if (event.data.item.type !== "synthetic") return {}
    return Option.getOrElse(Option.map(shellPayload(event.data.item.payload), ({ metadata }) => ({ shellID: metadata.shellID })), () => ({}))
  }
  if (event.type === "session.inbox.cancelled") return { disposition: "cancelled" as const }
  return { disposition: "delivered" as const }
}

export const durableFact = (event: Event, parent: string): Option.Option<Fact> => {
  if (!("durable" in event) || event.durable.aggregateID !== event.data.sessionID || isBoundary(event)) return Option.none()
  if (isInboxEvent(event)) return Option.some(inboxFact(event, parent))
  return Option.some(executionFact(event, parent))
}

const interrupted = (reason: string): typeof Terminal.Type => {
  if (reason === "shutdown") return Terminal.cases.Shutdown.make({})
  if (reason === "user") return Terminal.cases.Ended.make({ outcome: "interrupted", cause: "UserStop" })
  return Terminal.cases.Ended.make({ outcome: "interrupted", cause: "Unknown" })
}

const snapshotOf = (info: Info, mark: MarkRead): Snapshot => {
  const millis = (time: Info["time"]["busy"]) => Option.map(Option.fromUndefinedOr(time), DateTime.toEpochMillis)
  const busyAt = millis(info.time.busy)
  const idleAt = millis(info.time.idle)
  const running = Option.exists(busyAt, (at) => Option.isNone(idleAt) || at > idleAt.value)
  const value: Types.Mutable<Snapshot> = { running }
  if (info.outcome) value.outcome = info.outcome
  if (Option.isSome(busyAt)) value.busyAt = busyAt.value
  if (Option.isSome(idleAt)) value.idleAt = idleAt.value
  if (mark._tag === "Readable") {
    const { hold, opensAt, recheckAt, cancelledAt, failed } = mark.mark
    value.latchCancelled = Option.isSome(Option.fromUndefinedOr(cancelledAt))
    value.latchFailed = Option.isSome(Option.fromUndefinedOr(failed))
    if (!value.latchCancelled && Option.isNone(Option.fromUndefinedOr(failed))) {
      const times = { opensAt, hold: holdOf(hold) }
      const checked = Option.fromUndefinedOr(recheckAt)
      if (Option.isSome(checked)) value.latch = Phase.cases.Latched.make({ ...times, recheckAt: checked.value })
      else value.latch = Phase.cases.Latched.make(times)
      value.latchAt = mark.mark.at
    }
  }
  return value
}

const sameLocation = (actual: { readonly directory: string; readonly workspaceID?: string }, owner: Location) =>
  actual.directory === owner.directory && actual.workspaceID === owner.workspaceID

type Work = typeof Fact.cases.Work.Type.work

/** A stored projection that may be a live descendant's: an open execution or work evidence. */
const liveable = (state: Projection) => executionActive(state) || Option.isSome(workEvidence(state))
/** The shells a stored projection answers for: those it runs, and those it owns. */
const shellsOf = (state: Projection) => new Set([
  ...Object.entries(state.work ?? {}).flatMap(([id, item]) => Option.toArray(Option.liftPredicate(id, () => item.running))),
  ...Object.keys(state.shellOwners ?? {}),
])

const oldFact = (view: Observation) => {
  const { phase } = view
  if (phase._tag === "Unknown" && phase.reason)
    return RowFact.cases.ShellResultUndetermined.make({ at: phase.reason.exit.at })
  if (view.basis === "current" && phase._tag === "Settled" && phase.outcome === "failed" && phase.terminal)
    return RowFact.cases.Failed.make({ at: phase.terminal.at })
  return RowFact.cases.NoFact.make({})
}

const rowAt = (view: Observation, snapshot: Snapshot, mark: MarkRead, created: number) => {
  const { phase } = view
  if (phase._tag === "Latched" && mark._tag === "Readable") return mark.mark.at
  if (phase._tag === "Unknown" && phase.reason) return phase.reason.exit.at
  if (phase._tag === "Settled") {
    if (phase.terminal) return phase.terminal.at
    return Option.getOrElse(Option.orElse(
      Option.flatMap(Option.liftPredicate(mark, (mark) => mark._tag === "Readable"), ({ mark }) => Option.fromUndefinedOr(mark.cancelledAt)),
      () => Option.fromUndefinedOr(snapshot.idleAt),
    ), () => created)
  }
  if (phase._tag === "Continuing") return Option.getOrElse(Option.fromUndefinedOr(snapshot.idleAt), () => created)
  return Option.getOrElse(Option.fromUndefinedOr(snapshot.busyAt), () => created)
}

export const ownerAnswer = (view: Observation, mark: MarkRead, at: number, revision: number) => ({
  child: view.child, mark, at, fact: oldFact(view),
  observation: { ...view, revision, basis: Option.getOrElse(Option.fromUndefinedOr(view.basis), () => "current" as const) },
})

/** One location-bound subscriber and persisted projection; neither schedules work nor sends notices. */
export const make = Effect.fn("ChildLifecycle.make")(function* (ctx: Plugin.Context, subscribe: Subscribe) {
  const lock = yield* Semaphore.make(1)
  const announce = yield* Ref.make<(child: string, revision?: number) => Effect.Effect<void>>(() => Effect.void)
  const { directory, workspaceID } = ctx.location
  const workspace = Option.getOrElse(Option.map(Option.fromUndefinedOr(workspaceID), String), () => "")
  const locationPrefix = `${prefix}${directory.length}:${directory}:${workspace}:`
  const keyOf = (child: string) => `${locationPrefix}${child}`
  const indexKey = `${indexPrefix}${locationPrefix}`
  const epoch = `${locationPrefix}activation`
  const lastEpoch = yield* ctx.storage.get(epoch)
  const readEpoch = Schema.decodeUnknownOption(Schema.Int)
  const activation = 1 + Option.getOrElse(readEpoch(lastEpoch), () => 0)
  yield* ctx.storage.set(epoch, activation)

  // Every stored projection this location read or wrote, the newest STORED_KEPT of them: this subscriber is the only
  // writer of its location's records (as the index below already holds), so the value it last read or wrote is the
  // stored one, and a host event's position, a row's read and a record's fold read memory, not the store. A write
  // another writer raced is refused by `setIf` and read again (`save`).
  const kept = new Map<string, Option.Option<Projection>>()
  const keep = (key: string, value: Option.Option<Projection>) => {
    kept.delete(key)
    kept.set(key, value)
    if (kept.size > STORED_KEPT) kept.delete(kept.keys().next().value!)
  }
  const fresh = (child: string) =>
    ctx.storage.get(keyOf(child)).pipe(Effect.map(readProjection), Effect.tap((value) => Effect.sync(() => keep(keyOf(child), value))))
  const stored = (child: string) =>
    Option.match(Option.fromUndefinedOr(kept.get(keyOf(child))), { onNone: () => fresh(child), onSome: Effect.succeed })
  const load = (child: string, parent: string, info: Info) =>
    stored(child).pipe(
      Effect.map((value) => forIncarnation(Option.getOrElse(value, () => initial(child, parent)), parent, markerOf(info))),
    )
  // The stored projections a read can draw on beside its own, kept by every
  // save, so a row never scans the location's records: `shells` holds the keys
  // that answer for each shell, `lineage` the liveable keys under each stored
  // parent. A finished child is in neither, so it costs a read nothing. The
  // same summaries live in the location's small index key, written on save or
  // after the one scan of an earlier store, so a new subscriber reads only it.
  const summaries = new Map<string, IndexSummary>()
  const shells = new Map<string, Set<string>>()
  const lineage = new Map<string, Set<string>>()
  const loaded = new Map<string, Projection>()
  // Each session's parent ("" for a root), as its last read here said it, so a walk up the tree reads no session twice.
  // A session's parent and place change only by the three events of REPLACES, which drop its link before anything folds.
  // A session of another location is none; one that cannot be read is not kept.
  const links = new Map<string, Option.Option<string>>()
  const built = yield* Ref.make(false)
  let indexChecked = false
  let indexReady = false
  const forget = (key: string) => {
    const prior = Option.fromUndefinedOr(summaries.get(key))
    if (Option.isNone(prior)) return
    summaries.delete(key)
    for (const id of prior.value.shells) {
      const keys = shells.get(id)
      keys?.delete(key)
      if (keys?.size === 0) shells.delete(id)
    }
    const kin = lineage.get(prior.value.parent)
    kin?.delete(key)
    if (kin?.size === 0) lineage.delete(prior.value.parent)
    loaded.delete(key)
  }
  const rememberSummary = (key: string, summary: IndexSummary, state: Option.Option<Projection>) => {
    summaries.set(key, summary)
    for (const id of summary.shells) shells.set(id, (shells.get(id) ?? new Set<string>()).add(key))
    if (summary.live) lineage.set(summary.parent, (lineage.get(summary.parent) ?? new Set<string>()).add(key))
    if (Option.isSome(state)) loaded.set(key, state.value)
  }
  const childOf = (key: string, state: Projection) => {
    if (key.startsWith(locationPrefix)) return key.slice(locationPrefix.length)
    return state.child
  }
  const remember = (key: string, state: Projection) => {
    const owned = shellsOf(state)
    const live = liveable(state)
    forget(key)
    if (!live && owned.size === 0) return
    rememberSummary(key, {
      child: childOf(key, state),
      parent: state.parent,
      live,
      shells: [...owned].toSorted(),
    }, Option.some(state))
  }
  const note = (key: string, state: Option.Option<Projection>) => Effect.sync(() => {
    forget(key)
    if (Option.isSome(state)) remember(key, state.value)
  })
  const persistIndex = Effect.gen(function* () {
    if (!indexReady) return
    const entries = [...summaries.entries()]
      .toSorted(([left], [right]) => Order.String(left, right))
      .map(([, summary]): IndexSummary => summary)
    yield* ctx.storage.set(indexKey, entries)
  })
  const loadIndex = Effect.fn("ChildLifecycle.loadIndex")(function* () {
    if (indexChecked) return
    indexChecked = true
    const storedIndex = yield* ctx.storage.scan({ prefix: indexKey, limit: 1 }).pipe(
      Effect.map((page) => Option.fromUndefinedOr(page.entries.find((each) => each.key === indexKey))),
      Effect.catchCause(() => Effect.succeedNone),
    )
    const decoded = Option.flatMap(storedIndex, (entry) => readIndex(entry.value))
    if (Option.isNone(decoded)) return
    for (const summary of decoded.value) {
      const key = keyOf(summary.child)
      if (summaries.has(key)) continue
      if (summary.live || summary.shells.length > 0) rememberSummary(key, summary, Option.none())
    }
    indexReady = true
  })
  const indexed = Effect.fn("ChildLifecycle.indexed")(function* () {
    if (yield* Ref.get(built)) return
    yield* loadIndex()
    if (!indexReady) {
      let page = yield* ctx.storage.scan({ prefix: locationPrefix, limit: 128 })
      while (true) {
        for (const entry of page.entries) yield* note(entry.key, readProjection(entry.value))
        const after = Option.fromUndefinedOr(page.next)
        if (Option.isNone(after)) break
        page = yield* ctx.storage.scan({ prefix: locationPrefix, after: after.value, limit: 128 })
      }
      indexReady = true
      yield* persistIndex
    }
    yield* Ref.set(built, true)
  })
  const save = (current: Projection, next: Projection) =>
    Option.match(Option.filter(Option.some(current.rev), (rev) => rev > 0), {
      onNone: () => ctx.storage.setIf(keyOf(current.child), next),
      onSome: (rev) => ctx.storage.setIf(keyOf(current.child), next, rev),
    }).pipe(Effect.tap((written) => Effect.gen(function* () {
      yield* indexed()
      if (written) {
        yield* Effect.sync(() => keep(keyOf(next.child), Option.some(next)))
        yield* note(keyOf(next.child), Option.some(next))
        yield* persistIndex
        return
      }
      yield* fresh(current.child).pipe(Effect.flatMap((state) => note(keyOf(current.child), state)))
      yield* persistIndex
    })))
  const infoOf = Effect.fn("ChildLifecycle.info")(function* (child: string) {
    const id = yield* Effect.fromOption(sessionID(child))
    const info = yield* ctx.session.get({ sessionID: id })
    if (!sameLocation(info.location, ctx.location)) {
      links.set(child, Option.none())
      return yield* Effect.fail("unowned location")
    }
    links.set(child, Option.some(Option.getOrElse(Option.fromUndefinedOr(info.parentID), () => "")))
    return info
  })
  /** `child`'s parent, "" for a root; none for a session this location cannot read. */
  const linkOf = (child: string, read: (child: string) => Effect.Effect<Option.Option<Info>> = (id) => Effect.option(infoOf(id))) =>
    Option.match(Option.fromUndefinedOr(links.get(child)), {
      onSome: Effect.succeed,
      onNone: () => Effect.map(read(child), Option.map((info) => Option.getOrElse(Option.fromUndefinedOr(info.parentID), () => ""))),
    })

  const fullOf = (key: string) =>
    Option.match(Option.fromUndefinedOr(loaded.get(key)), {
      onSome: (state) => Effect.succeedSome(state),
      onNone: () => ctx.storage.get(key).pipe(
        Effect.map((value) => Option.flatMap(Option.fromUndefinedOr(value), readProjection)),
        Effect.catchCause(() => Effect.succeedNone),
        Effect.tap((state) => Effect.sync(() => {
          if (Option.isSome(state)) loaded.set(key, state.value)
        })),
      ),
    })
  /** The first stored projection, in key order, that runs or owns the shell `id`. */
  const ownerOfShell = (id: string) => indexed().pipe(Effect.flatMap(() => {
    const key = Option.flatMap(Option.fromUndefinedOr(shells.get(id)), (keys) => Arr.head([...keys].toSorted()))
    return Option.match(key, { onNone: () => Effect.succeedNone, onSome: (key) => fullOf(key) })
  }))

  const isLive = Predicate.or(Predicate.isTagged("Running"), Predicate.isTagged("Continuing"))
  /**
   * The first liveable projection in key order whose session runs or continues and whose stored parent's
   * ancestry (32 deep) reaches `child`. Ancestry comes first, once per stored parent, so a child's
   * finished siblings and cousins cost no read; each session is read at most once per `read`, which the rows of one
   * request share: a request for every child of a long root reads each live one once, not once per finished child.
   */
  const childWork = Effect.fn("ChildLifecycle.childWork")(function* (child: string, read: Map<string, Option.Option<Info>>) {
    yield* indexed()
    const info = (id: string) => Option.match(Option.fromUndefinedOr(read.get(id)), {
      onSome: Effect.succeed,
      onNone: () => infoOf(id).pipe(Effect.option, Effect.tap((found) => Effect.sync(() => void read.set(id, found)))),
    })
    // Up to the root at any depth (subagents nest as deep as the pool allows); a cycle no host makes ends the walk.
    const ownedBy = Effect.fn("ChildLifecycle.ownedBy")(function* (parent: string) {
      const seen = new Set<string>()
      let id = parent
      while (!seen.has(id)) {
        if (id === child) return true
        seen.add(id)
        const parent = yield* linkOf(id, info)
        if (Option.isNone(parent) || parent.value === "") return false
        id = parent.value
      }
      return false
    })
    const candidates: Array<readonly [string, Projection]> = []
    for (const [parent, kin] of lineage) if (yield* ownedBy(parent)) for (const key of kin) {
      const state = yield* fullOf(key)
      if (Option.isSome(state)) candidates.push([key, state.value])
    }
    for (const [, candidate] of candidates.toSorted(([left], [right]) => Order.String(left, right))) {
      if (candidate.child === child) continue
      const found = yield* info(candidate.child)
      if (Option.isNone(found) || !found.value.parentID) continue
      const current = forIncarnation(candidate, found.value.parentID, markerOf(found.value))
      const choice = decide(current, snapshotOf(found.value, readMark(found.value.metadata)), activation)
      if (isLive(choice.phase)) return Option.some<WorkEvidence>({ kind: "Child", facts: choice.facts })
    }
    return Option.none<WorkEvidence>()
  })

  const shellExit = Effect.fn("ChildLifecycle.shellExit")(function* (shellID: string, id: string, at: number) {
    const owner = yield* ownerOfShell(shellID)
    if (Option.isNone(owner)) return
    const { child, shellOwners } = owner.value
    const info = yield* infoOf(child).pipe(Effect.option)
    if (Option.isNone(info) || !info.value.parentID) return
    const parent = info.value.parentID
    if (shellOwners && Object.hasOwn(shellOwners, shellID)) {
      const reason = Undetermined.make({ shellID, exit: { id, at } })
      yield* record(child, parent, Fact.cases.Exit.make({ child, parent, reason }))
    } else yield* record(child, parent, Fact.cases.ShellRemoved.make({ child, parent, id: shellID }))
  })

  const registerWork = Effect.fn("ChildLifecycle.registerWork")(function* (child: string, id: string, work: Work) {
    const info = yield* infoOf(child).pipe(Effect.option)
    if (Option.isNone(info) || !info.value.parentID) return
    const parent = info.value.parentID
    yield* record(child, parent, Fact.cases.Work.make({ child, parent, id, work }))
  })

  const deleteShell = Effect.fn("ChildLifecycle.deleteShell")(function* (id: string) {
    const owner = yield* ownerOfShell(id)
    if (Option.isNone(owner)) return
    const { child } = owner.value
    const found = yield* infoOf(child).pipe(Effect.option)
    if (Option.isNone(found) || !found.value.parentID) return
    const parent = found.value.parentID
    yield* record(child, parent, Fact.cases.ShellRemoved.make({ child, parent, id }))
  })

  const reset = Effect.fn("ChildLifecycle.reset")(function* (child: string, created: Option.Option<Info>) {
    const prior = yield* stored(child)
    if (Option.isNone(prior)) return
    const parent = Option.getOrElse(Option.flatMap(created, (info) => Option.fromUndefinedOr(info.parentID)), () => prior.value.parent)
    const next = forIncarnation(prior.value, parent, Option.flatMap(created, markerOf), true)
    const rev = next.rev + 1
    if (!(yield* save(prior.value, { ...next, rev }))) return
    const publish = yield* Ref.get(announce)
    yield* publish(child, rev)
    yield* invalidate(prior.value.parent)
  })

  const boundary = Effect.fn("ChildLifecycle.boundary")(function* (event: Extract<Event, { readonly type: "session.created" | "session.deleted" | "session.revert.committed" }>) {
    const { sessionID: child } = event.data
    if (event.durable.aggregateID !== child) return
    if (event.type === "session.deleted") return yield* reset(child, Option.none())
    // Revert may silently delete persisted admissions. Do not let it serve
    // as evidence of continuity across any such admission.
    if (event.type === "session.revert.committed") return
    const found = yield* infoOf(child).pipe(Effect.option)
    if (Option.isSome(found)) return yield* reset(child, found)
  })

  const absorb = Effect.fn("ChildLifecycle.absorb")(function* (event: typeof ExecutionEvent.Type) {
    const child = event.data.sessionID
    if (event.durable.aggregateID !== child) return
    const found = yield* infoOf(child).pipe(Effect.option)
    if (Option.isNone(found) || !found.value.parentID) return
    const parent = found.value.parentID
    yield* record(child, parent, executionFact(event, parent), found.value)
  })

  const position = Effect.fn("ChildLifecycle.position")(function* ({ type, data, durable, location }: typeof PublicPosition.Type) {
    if (!type.startsWith("session.") || Known.has(type) || data.sessionID !== durable.aggregateID) return
    if (location && !sameLocation(location, ctx.location)) return
    const prior = yield* stored(data.sessionID)
    if (Option.isNone(prior)) return
    const { child, parent } = prior.value
    // The host started a Step after one it held: the hold is over, and the rows say so (`record` announces it).
    if (type === "session.step.started" && endsHold(prior.value, durable.seq)) return yield* record(child, parent, Fact.cases.Stepped.make({ child, parent, seq: durable.seq }))
    // The plugin that held the child's turn itself (an external agent) marked its hold over: no next Step comes.
    const ended = Option.filter(holdEndedOf(data.metadata), () => type === "session.metadata.updated")
    if (Option.exists(ended, (at) => markEndsHold(prior.value, durable.seq, at))) return yield* record(child, parent, Fact.cases.Stepped.make({ child, parent, seq: durable.seq }))
    if (!needsPositions(prior.value)) return
    const next = evolve(prior.value, Fact.cases.Position.make({ child, parent, seq: durable.seq }))
    if (next !== prior.value) yield* save(prior.value, next)
  })

  const updateInbox = Effect.fn("ChildLifecycle.updateInbox")(function* (event: InboxEvent) {
    const { sessionID: child } = event.data
    const { aggregateID } = event.durable
    if (aggregateID !== child) return
    const found = yield* infoOf(child).pipe(Effect.option)
    if (Option.isNone(found) || !found.value.parentID) return
    const parent = found.value.parentID
    yield* record(child, parent, inboxFact(event, parent), found.value)
  })
  const attention = Effect.fn("ChildLifecycle.attention")(function* (event: AttentionEvent) {
    const request = toAttention(event)
    const found = yield* infoOf(request.child).pipe(Effect.option)
    if (Option.isNone(found) || !found.value.parentID) return
    const parent = found.value.parentID
    yield* record(request.child, parent, Fact.cases.Attention.make({ ...request, event: event.id, parent }), found.value)
  })

  const job = (event: Extract<Event, { readonly type: "experimental.job.updated" }>) => {
    const item = event.data.info
    const running = item.status === "running"
    const at = item.time.started
    if (item.kind === "shell") {
      if (!item.shellID) return Effect.void
      return registerWork(item.sessionID, item.shellID, { kind: "Shell", running, at, native: false, backgrounded: true, cancelled: item.status === "cancelled" })
    }
    const work = { kind: "Child" as const, running, at, native: false, backgrounded: false }
    if (running) return registerWork(item.sessionID, item.id, { ...work, startEvent: event.id })
    return registerWork(item.sessionID, item.id, work)
  }

  const fold = Effect.fn("ChildLifecycle.fold")(function* (event: Event) {
    if (event.location && !sameLocation(event.location, ctx.location)) {
      if (event.type === "session.deleted")
        yield* Effect.logDebug("subagents: ignored deletion with foreign location").pipe(
          Effect.annotateLogs({ child: event.data.sessionID, event: event.id }),
        )
      return
    }
    if (isBoundary(event)) return yield* boundary(event)
    if (isInboxEvent(event)) return yield* updateInbox(event)
    if ("durable" in event) return yield* absorb(event)
    switch (event.type) {
      case "permission.asked":
      case "permission.replied":
      case "form.created":
      case "form.replied":
      case "form.cancelled":
        return yield* attention(event)
      case "shell.created": {
        const { id, time, metadata, status } = event.data.info
        // A native shell can publish globally from its process scope. Its
        // host-issued session ID is revalidated in this location before use.
        if (!metadata.sessionID) return
        return yield* registerWork(metadata.sessionID, id, { kind: "Shell", running: status === "running", at: time.started, native: true, backgrounded: metadata.background === true, detached: metadata.detached === true })
      }
      case "shell.exited":
        return yield* shellExit(event.data.id, event.id, event.created)
      case "shell.deleted":
        return yield* deleteShell(event.data.id)
      case "experimental.job.updated":
        return yield* job(event)
    }
  })

  const record = Effect.fn("ChildLifecycle.record")(function* (child: string, parent: string, fact: Fact, info?: Info) {
    const found = yield* Option.match(Option.fromUndefinedOr(info), { onSome: Effect.succeed, onNone: () => infoOf(child) }).pipe(Effect.option)
    if (Option.isNone(found)) return
    const state = yield* load(child, parent, found.value)
    const next = evolve(state, { ...fact, seenIn: activation })
    if (next === state) return
    const written = yield* save(state, next)
    if (!written) return
    const publish = yield* Ref.get(announce)
    yield* publish(child, next.rev)
    yield* invalidate(parent)
  })

  const invalidate = Effect.fn("ChildLifecycle.invalidate")(function* (ancestor: string) {
    const publish = yield* Ref.get(announce)
    const seen = new Set<string>()
    while (!seen.has(ancestor)) {
      seen.add(ancestor)
      const parent = yield* linkOf(ancestor)
      if (Option.isNone(parent) || parent.value === "") return
      yield* publish(ancestor)
      ancestor = parent.value
    }
  })

  const sample = Effect.fn("ChildLifecycle.sample")(function* (state: Projection, view: Observation, mark: MarkRead, at: number, attention?: "permission" | "question") {
    const sampled = sampleKey({ view, mark, at, ...Option.match(Option.fromUndefinedOr(attention), { onNone: () => ({}), onSome: (attention) => ({ attention }) }) })
    if (sampled === state.sampled) return state.rev
    const rev = state.rev + 1
    if (yield* save(state, { ...state, rev, sampled })) return rev
    return yield* Effect.fail("lifecycle revision changed")
  })

  const readOwner = Effect.fn("ChildLifecycle.readOwner")(function* (child: string, sessions: Map<string, Option.Option<Info>>) {
    const info = yield* infoOf(child)
    if (!info.parentID) return { info, answer: Option.none() }
    const state = yield* load(child, info.parentID, info)
    let background = workEvidence(state, Option.some(activation))
    if (Option.isNone(background) && !executionActive(state)) background = yield* childWork(child, sessions)
    const mark = readMark(info.metadata)
    const snapshot = snapshotOf(info, mark)
    const presented = present(state, { ...snapshot, stopUncertain: Option.isSome(Option.fromUndefinedOr(state.stopAfter)) }, activation, background)
    const observed = Option.match(noteOf(info.metadata), { onNone: () => presented, onSome: (note) => ({ ...presented, note }) })
    const created = Option.getOrElse(Option.map(Option.fromUndefinedOr(info.time.created), DateTime.toEpochMillis), () => 0)
    const at = rowAt(observed, snapshot, mark, created)
    const requests = Object.values(Option.getOrElse(Option.fromUndefinedOr(state.attention), () => ({})))
    const waiting = Option.map(Option.fromUndefinedOr(requests.find((item) => item.open)), ({ kind }) => kind)
    const revision = yield* sample(state, observed, mark, at, Option.getOrUndefined(waiting))
    const value = ownerAnswer(observed, mark, at, revision)
    const answer = Option.map(Option.some(value), (value) => ({
      ...value,
      ...Option.match(waiting, { onNone: () => ({}), onSome: (attention) => ({ attention }) }),
    }))
    return { info, answer }
  })

  const read = Effect.fn("ChildLifecycle.read")((child: string) => lock.withPermits(1)(Effect.suspend(() => readOwner(child, new Map()))).pipe(
    Effect.map(({ info, answer }) => ({ info, observation: Option.map(answer, ({ observation }) => observation) })),
    Effect.option,
  ))
  const rows = yield* ctx.rpc.register(CHILD_ROWS, {
    read: ({ children }) => lock.withPermits(1)(Effect.suspend(() => {
      const sessions = new Map<string, Option.Option<Info>>()
      return Effect.forEach(children, (child) => readOwner(child, sessions).pipe(
        Effect.map(({ answer }) => answer),
        Effect.orElseSucceed(() => Option.none()),
      )).pipe(Effect.map((rows) => ({ rows: Arr.getSomes(rows) })))
    })),
  }).pipe(Effect.orDie)
  yield* Ref.set(announce, (child, revision) => rows.events.emit("changed", {
    child, ...Option.match(Option.fromUndefinedOr(revision), { onNone: () => ({}), onSome: (revision) => ({ revision }) }),
  }).pipe(Effect.ignore))
  // Every location's lifecycle hears every event of the host, each token of every session among them: one that folds to
  // nothing here is let go before it is decoded, and never waits on the lock.
  const heeded = (raw: unknown) => {
    const glance = readGlance(raw)
    if (Option.isNone(glance)) return false
    const { type, durable, location, data } = glance.value
    if (REPLACES.has(type)) Option.map(Option.fromUndefinedOr(data?.sessionID), (id) => links.delete(id))
    if (type === "session.deleted") return true
    if (location && !sameLocation(location, ctx.location)) return false
    return Known.has(type) || durable !== undefined
  }
  const stream = subscribe(ctx).pipe(
    Stream.filter(heeded),
    Stream.runForEach((raw) => lock.withPermits(1)(Result.match(decodeEvent(raw), {
      onSuccess: fold, onFailure: () => Option.match(readPosition(raw), { onNone: () => Effect.void, onSome: position }),
    }))),
    Effect.catchCause(() => Effect.logWarning("subagents: lifecycle subscriber stopped; retaining the last observed host facts")),
  )
  yield* Effect.forkScoped(stream, { startImmediately: true })

  return {
    read,
    parent: (child: string) => Effect.map(linkOf(child), Option.map(Option.liftPredicate((parent) => parent !== ""))),
    stopUncertain: (child: string, seq: number) =>
      lock.withPermits(1)(Effect.gen(function* () {
        const found = yield* infoOf(child).pipe(Effect.option)
        if (Option.isNone(found) || !found.value.parentID) return
        yield* record(child, found.value.parentID, Fact.cases.StopRequested.make({ child, parent: found.value.parentID, seq }))
      })),
  }
})

export type ChildLifecycle = Effect.Success<ReturnType<typeof make>>
