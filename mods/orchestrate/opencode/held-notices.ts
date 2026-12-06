// The held notice (held-notice.ts) over the host: the events of a child session that tell its hold (the host's held
// step, `session.retry.scheduled` with a `route.deferred` error: the pool's hold of a model request, the agy
// admission's pace, width or sign-in hold of an external turn), its release (the step's next attempt, or the plugin's
// `childHoldEnded` mark, decider/child-hold.ts) and its run again (a step's output, its turn's end); the notice as
// a steered synthetic message to the parent that wakes it, as a child's hand-back reaches it. The plugin's storage
// keeps which holds were told (`held/<child>`, removed once the child runs again) and when each parent last heard
// (`parent/<parent>`), so a restart that sees a held child again tells nothing twice.
import type { Plugin } from "@opencode/plugin/effect"
import { Clock, Effect, Option, Queue, Ref, Schema, Semaphore, Stream } from "effect"
import { HOLD_ENDED_KEY } from "@dotfiles/decider/child-hold"
import { rest, type Place } from "@dotfiles/decider/sabbath"
import { Fact, HELD_NOTICE, SOURCE, decide, empty, evolve, render, type Notice, type State, type Timing } from "../held-notice.ts"

export interface Options {
  readonly place: Place
  /** A fixed time for the Sabbath clock (tests), epoch ms, as orchestrate's own option. */
  readonly now: Option.Option<number>
  readonly timing: Timing
}

/** The events that tell of a child's hold. */
const TYPES = [
  "session.step.started", "session.retry.scheduled", "session.metadata.updated",
  "session.step.first-token", "session.step.ended", "session.step.failed", "session.text.started", "session.reasoning.started", "session.tool.called",
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted",
] as const
/** The ones that say the child ran again, or ended. */
const RAN: ReadonlySet<string> = new Set(TYPES.slice(3))

const Stepped = Schema.Struct({
  type: Schema.Literal("session.step.started"),
  data: Schema.Struct({ sessionID: Schema.String, model: Schema.Struct({ providerID: Schema.String, id: Schema.String }) }),
})
const Deferred = Schema.Struct({
  type: Schema.Literal("session.retry.scheduled"),
  data: Schema.Struct({ sessionID: Schema.String, at: Schema.optionalKey(Schema.Finite), error: Schema.Struct({ type: Schema.Literal("route.deferred"), message: Schema.optionalKey(Schema.String) }) }),
})
const Marked = Schema.Struct({
  type: Schema.Literal("session.metadata.updated"),
  data: Schema.Struct({ sessionID: Schema.String, metadata: Schema.Struct({ [HOLD_ENDED_KEY]: Schema.Finite }) }),
})
/**
 * An agy worker's session (acp-agent's Sessions.runsOn): the host's step names a stand-in model, so the route is agy's,
 * its model the one agy reported (none yet: unknown), as the dock reads it.
 */
const AgyRun = Schema.Struct({ agy: Schema.Literal(true), agyModel: Schema.optionalKey(Schema.String) })
const decodeAgyRun = Schema.decodeUnknownOption(AgyRun)
const AGY_PROVIDER = "antigravity"
const OfSession = Schema.Struct({ type: Schema.String, data: Schema.Struct({ sessionID: Schema.String }) })
/** An event as the host publishes it, read here by the schemas above. */
type Event = Stream.Success<ReturnType<Plugin.Context["event"]["subscribe"]>>
const decodeStepped = Schema.decodeUnknownOption(Stepped)
const decodeDeferred = Schema.decodeUnknownOption(Deferred)
const decodeMarked = Schema.decodeUnknownOption(Marked)
const decodeOfSession = Schema.decodeUnknownOption(OfSession)

const heldKey = (child: string) => `held/${child}`
const parentKey = (parent: string) => `parent/${parent}`
const Stamp = Schema.Struct({ at: Schema.Finite })
const decodeStamp = Schema.decodeUnknownOption(Stamp)

/** The host's session id, branded as the host brands it (@opencode/schema session-id). */
const SessionIDBrand = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))

export const defaults = (place: Place): Options => ({ place, now: Option.none(), timing: HELD_NOTICE })

export const run = Effect.fn("HeldNotices.run")(function* (ctx: Plugin.Context, options: Options) {
  const state = yield* Ref.make<State>(empty)
  const lock = yield* Semaphore.make(1)
  const kicks = yield* Queue.unbounded<void>()
  const next = yield* Ref.make(Option.none<number>())
  const apply = (fact: Fact) => Ref.update(state, (was) => evolve(was, fact))
  const sessionID = (id: string) => SessionIDBrand.make(id)

  const resting = (now: number) => {
    const span = rest(Option.getOrElse(options.now, () => now), options.place)
    return Option.as(Option.liftPredicate(span, (each) => each.on), span.end)
  }

  const stamp = (key: string) => ctx.storage.get(key).pipe(Effect.map((value) => Option.map(decodeStamp(value), ({ at }) => at)))

  /** One notice to its parent; a parent gone, archived or refusing it gets nothing, and nothing fails. */
  const send = Effect.fn("HeldNotices.send")(function* (notice: Notice) {
    yield* apply(Fact.cases.Sent.make({ parent: notice.parent, at: notice.at, children: notice.holds.map((hold) => hold.child) }))
    const said = render(notice, options.place.timeZone, options.timing.afterMs)
    const delivered = yield* ctx.session.get({ sessionID: sessionID(notice.parent) }).pipe(
      Effect.andThen(ctx.session.synthetic({
        sessionID: sessionID(notice.parent),
        text: said.text,
        description: said.description,
        metadata: { source: SOURCE, childIDs: notice.holds.map((hold) => hold.child) },
        delivery: "steer",
        resume: true,
      })),
      Effect.as(true),
      Effect.catchCause((cause) => Effect.as(Effect.logInfo("orchestrate: a held notice was not delivered (its parent is gone or refused it)", cause), false)),
    )
    if (!delivered) return
    yield* ctx.storage.set(parentKey(notice.parent), { at: notice.at })
    yield* Effect.forEach(notice.holds, (hold) => ctx.storage.set(heldKey(hold.child), { at: notice.at }), { discard: true })
  })

  /** Sends what is due now; how long until something may come due, when a time can (else only a new fact). */
  const tick = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const decision = decide(yield* Ref.get(state), now, resting(now), options.timing)
    yield* Effect.forEach(decision.notices, send, { discard: true })
    return Option.map(Option.filter(decision.next, (at) => at > now), (at) => at - now)
  })
  // One timer: it decides at the next due time, or at once after a fact; a fact while it waits wakes it.
  const timer = Effect.gen(function* () {
    const wait = yield* Ref.get(next)
    yield* Option.match(wait, { onNone: () => Queue.take(kicks), onSome: (ms) => Effect.raceFirst(Queue.take(kicks), Effect.sleep(ms)) })
    yield* Queue.clear(kicks)
    yield* Ref.set(next, yield* lock.withPermits(1)(tick))
  }).pipe(Effect.forever)

  /** A child's hold seen: its parent and description read from the host; a session with no parent is no one's child. */
  const opened = Effect.fn("HeldNotices.opened")(function* (child: string, reason: string, until: Option.Option<number>) {
    const info = yield* ctx.session.get({ sessionID: sessionID(child) })
    const parent = Option.map(Option.fromNullishOr(info.parentID), String)
    if (Option.isNone(parent)) return
    const known = yield* Ref.get(state)
    const told = Option.isNone(Option.fromUndefinedOr(known.holds.get(child))) && Option.isSome(yield* stamp(heldKey(child)))
    if (!known.sent.has(parent.value))
      yield* Effect.forEach(Option.toArray(yield* stamp(parentKey(parent.value))), (at) => apply(Fact.cases.Sent.make({ parent: parent.value, at, children: [] })), { discard: true })
    const at = yield* Clock.currentTimeMillis
    const description = Option.getOrElse(Option.fromNullishOr(info.title), () => child)
    const agy = Option.map(decodeAgyRun(info.metadata), (run) => ({ provider: AGY_PROVIDER, model: Option.getOrElse(Option.fromUndefinedOr(run.agyModel), () => "model not reported yet") }))
    yield* apply(Fact.cases.Held.make({
      child, parent: parent.value, description, at, reason, noticed: told,
      ...Option.match(until, { onNone: () => ({}), onSome: (value) => ({ until: value }) }),
      ...Option.match(agy, { onNone: () => ({}), onSome: (route) => ({ route }) }),
    }))
  })

  const ran = Effect.fn("HeldNotices.ran")(function* (child: string) {
    const was = Option.fromUndefinedOr((yield* Ref.get(state)).holds.get(child))
    if (Option.isNone(was)) return
    yield* apply(Fact.cases.Ran.make({ child }))
    if (was.value.noticed) yield* ctx.storage.remove(heldKey(child))
  })

  const fold = (event: Event): Effect.Effect<void> => {
    const stepped = decodeStepped(event)
    if (Option.isSome(stepped))
      return apply(Fact.cases.Stepped.make({ child: stepped.value.data.sessionID, route: { provider: stepped.value.data.model.providerID, model: stepped.value.data.model.id } }))
    const deferred = decodeDeferred(event)
    if (Option.isSome(deferred)) {
      const { sessionID: child, at, error } = deferred.value.data
      return opened(child, Option.getOrElse(Option.fromUndefinedOr(error.message), () => ""), Option.fromUndefinedOr(at)).pipe(
        Effect.catchCause((cause) => Effect.logInfo("orchestrate: a held child could not be read", cause)),
      )
    }
    const marked = decodeMarked(event)
    if (Option.isSome(marked)) return apply(Fact.cases.Released.make({ child: marked.value.data.sessionID }))
    return Option.match(Option.filter(decodeOfSession(event), (seen) => RAN.has(seen.type)), {
      onNone: () => Effect.void,
      onSome: (seen) => ran(seen.data.sessionID),
    })
  }

  yield* Effect.forkScoped(timer, { startImmediately: true })
  yield* Effect.forkScoped(
    ctx.event.subscribe({ types: [...TYPES] }).pipe(
      Stream.runForEach((event) => Effect.andThen(lock.withPermits(1)(fold(event)), Queue.offer(kicks, void 0))),
      Effect.catchCause((cause) => Effect.logWarning("orchestrate: the held notices stopped", cause)),
    ),
    { startImmediately: true },
  )
})
