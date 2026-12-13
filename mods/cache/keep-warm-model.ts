// Keep-warm's handlers: each session's schedule kept durably, a timer per
// session armed from it, and at the timer the decision (keep-warm.ts) asked
// again on what the host says now. The plugin calls these from its hooks and
// events and nothing else.
//
// - A real primary request goes out (`requested`): a new window, no pings yet.
//   No timer while its turn runs; the turn's end arms it.
// - The step ends (`stepEnded`): the prefix the cache now holds.
// - A turn begins (`began`): its timer and a ping under way are cancelled, and
//   the parent of a subagent is armed (it now waits on running work).
// - A turn ends (`ended`): its timer is armed, and its parent's.
// - A tool call starts (`toolCalled`): its timer is armed inside the turn, for
//   no request renews the cache until the call settles; the request after it
//   (`requested`) cancels the timer, and a call that settled first finds the
//   turn at the timer and sends nothing.
// - At the timer: a lapsed cache's schedule ends; with the decision's ping due,
//   a session the pool would move off its login has its schedule end (the
//   cache went with the login), else the next window is written first and the
//   ping leaves; a failed ping, or one that wrote more than it read (the cache
//   was gone), ends the schedule. Its cost is told to the pool.
// - The plugin starts (`start`): every kept schedule is armed again.
//
// KeepWarm.tla models the schedule against turns, login moves, stops and two
// sessions.
import { Clock, Context, Effect, FiberMap, Layer, Option, type Scope } from "effect"
import { keepWarm } from "./keep-warm.ts"
import { WarmHost, type WarmSchedule, WarmSchedules } from "./service.ts"

export class KeepWarm extends Context.Service<
  KeepWarm,
  {
    readonly requested: (request: Pick<WarmSchedule, "sessionID" | "at" | "ttlMs" | "model" | "agent" | "login">) => Effect.Effect<void>
    readonly stepEnded: (sessionID: string, cachedTokens: number) => Effect.Effect<void>
    readonly began: (sessionID: string) => Effect.Effect<void>
    readonly ended: (sessionID: string) => Effect.Effect<void>
    /** A tool call of the session started: the turn's request has gone and the call holds it until it settles. */
    readonly toolCalled: (sessionID: string) => Effect.Effect<void>
    readonly removed: (sessionID: string) => Effect.Effect<void>
    readonly start: Effect.Effect<void>
    /** Whether a ping of the session is under way: its request is keep-warm's, not a turn's. */
    readonly pinging: (sessionID: string) => boolean
  }
>()("dotfiles-opencode/cache/KeepWarm") {}

/** Keep-warm for the plugin copy at `here` (its location): it keeps only the schedules its own hooks recorded. */
export const layer = (here: string): Layer.Layer<KeepWarm, never, WarmSchedules | WarmHost | Scope.Scope> => Layer.effect(
  KeepWarm,
  Effect.gen(function* () {
    const schedules = yield* WarmSchedules
    const host = yield* WarmHost
    const timers = yield* FiberMap.make<string>()
    const pinging = new Set<string>()

    const end = (sessionID: string, why: string) =>
      schedules.remove(sessionID).pipe(Effect.andThen(Effect.logDebug("keep-warm: schedule ends", { sessionID, why })))

    /** One ping of the window `schedule` opened: the next window written first, then the request. */
    const ping = (schedule: WarmSchedule, now: number) =>
      Effect.gen(function* () {
        if (yield* host.moved(schedule)) return yield* end(schedule.sessionID, "login moved")
        yield* schedules.put({ ...schedule, at: now, pings: schedule.pings + 1 })
        pinging.add(schedule.sessionID)
        const usage = yield* host.ping(schedule.sessionID).pipe(Effect.ensuring(Effect.sync(() => pinging.delete(schedule.sessionID))))
        if (Option.isNone(usage)) return yield* end(schedule.sessionID, "ping failed")
        yield* host.spent(schedule.sessionID, usage.value, schedule.login)
        if (usage.value.write > usage.value.read) return yield* end(schedule.sessionID, "ping missed the cache")
        return yield* run(schedule.sessionID)
      })

    /** Decide on the session's schedule now; sleep to a ping's due time and decide again then. */
    const run = (sessionID: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const kept = yield* schedules.get(sessionID)
        if (Option.isNone(kept) || kept.value.location !== here) return
        const schedule = kept.value
        const now = yield* Clock.currentTimeMillis
        if (now >= schedule.at + schedule.ttlMs) return yield* end(sessionID, "cold")
        const prices = yield* host.prices(schedule.model, schedule.ttlMs, schedule.cachedTokens)
        if (Option.isNone(prices)) return
        const decision = keepWarm({
          now,
          lastRequestAt: schedule.at,
          lifetimeMs: schedule.ttlMs,
          cachedTokens: schedule.cachedTokens,
          prices: prices.value,
          waitingOn: yield* host.waiting(sessionID),
          pings: schedule.pings,
          // Nothing tells keep-warm yet when a running subagent ends.
          expectedResumeAt: Option.none(),
        })
        if (decision._tag !== "PingAt") return
        if (decision.at > now) {
          yield* Effect.sleep(decision.at - now)
          return yield* run(sessionID)
        }
        return yield* ping(schedule, now)
      })

    const arm = (sessionID: string) => FiberMap.run(timers, sessionID, run(sessionID)).pipe(Effect.asVoid)
    const armParent = (sessionID: string) =>
      host.parentOf(sessionID).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: arm })))

    return KeepWarm.of({
      requested: (request) =>
        Effect.gen(function* () {
          yield* FiberMap.remove(timers, request.sessionID)
          const before = yield* schedules.get(request.sessionID)
          yield* schedules.put({
            sessionID: request.sessionID,
            location: here,
            at: request.at,
            ttlMs: request.ttlMs,
            model: request.model,
            agent: request.agent,
            login: request.login,
            cachedTokens: Option.match(before, { onNone: () => 0, onSome: (kept) => kept.cachedTokens }),
            pings: 0,
          })
        }),
      stepEnded: (sessionID, cachedTokens) =>
        schedules.get(sessionID).pipe(
          Effect.map(Option.filter((kept) => kept.location === here)),
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (kept) => schedules.put({ ...kept, cachedTokens }) })),
        ),
      began: (sessionID) => FiberMap.remove(timers, sessionID).pipe(Effect.andThen(armParent(sessionID))),
      ended: (sessionID) => arm(sessionID).pipe(Effect.andThen(armParent(sessionID))),
      // A timer already armed (another call of the step, a ping under way) is the same window's: it is kept.
      toolCalled: (sessionID) => FiberMap.run(timers, sessionID, run(sessionID), { onlyIfMissing: true }).pipe(Effect.asVoid),
      removed: (sessionID) => FiberMap.remove(timers, sessionID).pipe(Effect.andThen(schedules.remove(sessionID))),
      start: schedules.list.pipe(Effect.flatMap((all) => Effect.forEach(all, (schedule) => arm(schedule.sessionID), { discard: true }))),
      pinging: (sessionID) => pinging.has(sessionID),
    })
  }),
)
