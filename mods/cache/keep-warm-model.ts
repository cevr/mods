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
// - At the timer: a lapsed cache's schedule ends, and so does one whose session
//   waits on nothing (a lane's worker done, any session over the Sabbath's
//   rest): nothing will ping it, so nothing of it is kept; with the decision's ping due,
//   a session the pool would move off its login has its schedule end (the
//   cache went with the login), else the next window is written first and the
//   ping leaves; a failed ping, or one that wrote more than it read (the cache
//   was gone), ends the schedule. Its cost is told to the pool.
// - The plugin starts (`start`): every kept schedule is armed again.
// - The Sabbath's rest begins (`rests`, told when each rest starts and ends):
//   every schedule of this copy ends at once, its timer with it.
// - A step's cached prefix is kept in memory too, so a turn after a schedule
//   ended still knows the prefix its first call waits with.
//
// KeepWarm.tla models the schedule against turns, login moves, stops and two
// sessions; KeepWarmVerify.tla models an implementor's hand-back while its unit
// is in verify (the per-hand-back cap, the verdict/turn/unknown/hold checks and
// the send-step recheck).
import { Clock, Context, Effect, FiberMap, Layer, Option, type Scope } from "effect"
import { keepWarm, type Verification, WaitingOn } from "./keep-warm.ts"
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
    /** Ends every schedule of this copy as each rest starts, `restOf(t)` telling whether `t` is in one and the current or next one's span; it runs until interrupted. */
    readonly rests: (restOf: (t: number) => { readonly on: boolean; readonly start: number; readonly end: number }) => Effect.Effect<void>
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
    const prefixes = new Map<string, number>()
    // Windows whose stored schedule ended for nothing pending, kept in memory: work that starts after (a subagent the
    // session's turn did not start) brings one back while its cache lives.
    const lapsed = new Map<string, WarmSchedule>()

    const end = (sessionID: string, why: string) =>
      schedules.remove(sessionID).pipe(Effect.andThen(Effect.logDebug("keep-warm: schedule ends", { sessionID, why })))

    /** The hand-back whose unit awaits verification; unknown when the host cannot read it or has no verifier. */
    const verifyOf = (sessionID: string): Effect.Effect<Option.Option<Verification>> =>
      Option.match(Option.fromUndefinedOr(host.verifying), {
        onNone: () => Effect.succeed(Option.none<Verification>()),
        onSome: (read) => read(sessionID),
      }).pipe(Effect.orElseSucceed(() => Option.none<Verification>()))

    /** Whether the pool's existing admission rules hold this session's next send. */
    const heldOf = (sessionID: string): Effect.Effect<boolean> =>
      Option.match(Option.fromUndefinedOr(host.held), {
        onNone: () => Effect.succeed(false),
        onSome: (read) => read(sessionID),
      }).pipe(Effect.orElseSucceed(() => false))

    /** Tells the host a request or ping used the session's cache for `ttlMs` (a held hour runs to its expiry). */
    const cacheUsed = (sessionID: string, at: number, ttlMs: number): Effect.Effect<void> =>
      Option.match(Option.fromUndefinedOr(host.cacheUsed), {
        onNone: () => Effect.void,
        onSome: (used) => used(sessionID, at, ttlMs),
      })

    /** The schedule with no verification hand-back counted (a waiting wait's pings clear the round's fields). */
    const withoutVerify = (schedule: WarmSchedule): WarmSchedule => ({
      sessionID: schedule.sessionID,
      location: schedule.location,
      at: schedule.at,
      ttlMs: schedule.ttlMs,
      model: schedule.model,
      agent: schedule.agent,
      login: schedule.login,
      cachedTokens: schedule.cachedTokens,
      pings: schedule.pings,
    })

    /** One ping of the window `schedule` opened: the next window written first, then the request. */
    const ping = (schedule: WarmSchedule, now: number) =>
      Effect.gen(function* () {
        // A held call is dropped, not queued behind the pool's hold.
        if (yield* heldOf(schedule.sessionID)) return yield* end(schedule.sessionID, "pool holds the call")
        if (yield* host.moved(schedule)) return yield* end(schedule.sessionID, "login moved")
        // The send step re-reads the unit state after the sleep (KeepWarmVerify.tla's Send): the verdict, a close, a
        // drop, an unreadable ledger or a new round during the wait drops the ping and ends the schedule.
        const verifyRound = Option.fromUndefinedOr(schedule.verifyRound)
        if (Option.isSome(verifyRound)) {
          const still = yield* verifyOf(schedule.sessionID)
          const same = Option.match(still, { onNone: () => false, onSome: (each) => each.round === verifyRound.value })
          if (!same) return yield* end(schedule.sessionID, "verification ended")
        }
        yield* schedules.put({ ...schedule, at: now, pings: schedule.pings + 1 })
        pinging.add(schedule.sessionID)
        const usage = yield* host.ping(schedule.sessionID).pipe(Effect.ensuring(Effect.sync(() => pinging.delete(schedule.sessionID))))
        if (Option.isNone(usage)) return yield* end(schedule.sessionID, "ping failed")
        yield* host.spent(schedule.sessionID, usage.value, schedule.login)
        if (usage.value.write > usage.value.read) return yield* end(schedule.sessionID, "ping missed the cache")
        yield* cacheUsed(schedule.sessionID, now, schedule.ttlMs)
        return yield* run(schedule.sessionID)
      })

    /** Decide on the session's schedule now; sleep to a ping's due time and decide again then. */
    const run = (sessionID: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const kept = yield* schedules.get(sessionID)
        if (Option.isSome(kept) && kept.value.location !== here) return
        const stored = Option.isSome(kept)
        const held = Option.orElse(kept, () => Option.fromUndefinedOr(lapsed.get(sessionID)))
        if (Option.isNone(held)) return
        const schedule = held.value
        const now = yield* Clock.currentTimeMillis
        if (now >= schedule.at + schedule.ttlMs) {
          lapsed.delete(sessionID)
          return yield* Effect.when(end(sessionID, "cold"), Effect.succeed(stored)).pipe(Effect.asVoid)
        }
        const prices = yield* host.prices(schedule.model, schedule.ttlMs, schedule.cachedTokens)
        if (Option.isNone(prices)) return
        const waited = yield* host.waiting(sessionID)
        let verification = Option.none<Verification>()
        if (waited._tag === "Nothing") verification = yield* verifyOf(sessionID)
        const waitingOn: WaitingOn = Option.match(verification, {
          onNone: () => waited,
          onSome: (each) => WaitingOn.cases.Verify.make({ round: each.round }),
        })
        const verifyPings = Option.match(verification, {
          onNone: () => 0,
          onSome: (each) =>
            Option.match(Option.filter(Option.fromUndefinedOr(schedule.verifyPings), () => schedule.verifyRound === each.round), {
              onNone: () => 0,
              onSome: (sent) => sent,
            }),
        })
        const decision = keepWarm({
          now,
          lastRequestAt: schedule.at,
          lifetimeMs: schedule.ttlMs,
          cachedTokens: schedule.cachedTokens,
          prices: prices.value,
          waitingOn,
          pings: schedule.pings,
          verifyPings,
          // Nothing tells keep-warm yet when a running subagent ends.
          expectedResumeAt: Option.none(),
        })
        if (decision._tag === "LetLapse" && decision.reason === "nothing-pending" && stored) {
          lapsed.set(sessionID, schedule)
          return yield* end(sessionID, "nothing pending")
        }
        if (decision._tag === "LetLapse" && decision.reason === "verify-cap") {
          lapsed.delete(sessionID)
          return yield* end(sessionID, "verification ping cap")
        }
        if (decision._tag !== "PingAt") return
        const marked = Option.match(verification, {
          onNone: () => withoutVerify(schedule),
          onSome: (each) => ({ ...schedule, verifyRound: each.round, verifyPings }),
        })
        if (!stored) {
          lapsed.delete(sessionID)
          yield* schedules.put(marked)
        }
        if (decision.at > now) {
          yield* Effect.sleep(decision.at - now)
          return yield* run(sessionID)
        }
        const send = Option.match(verification, {
          onNone: () => withoutVerify(schedule),
          onSome: (each) => ({ ...schedule, verifyRound: each.round, verifyPings: verifyPings + 1 }),
        })
        return yield* ping(send, now)
      })

    const arm = (sessionID: string) => FiberMap.run(timers, sessionID, run(sessionID)).pipe(Effect.asVoid)
    const armParent = (sessionID: string) =>
      host.parentOf(sessionID).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: arm })))

    return KeepWarm.of({
      requested: (request) =>
        Effect.gen(function* () {
          yield* FiberMap.remove(timers, request.sessionID)
          lapsed.delete(request.sessionID)
          const before = yield* schedules.get(request.sessionID)
          yield* schedules.put({
            sessionID: request.sessionID,
            location: here,
            at: request.at,
            ttlMs: request.ttlMs,
            model: request.model,
            agent: request.agent,
            login: request.login,
            cachedTokens: Option.match(before, { onNone: () => prefixes.get(request.sessionID) ?? 0, onSome: (kept) => kept.cachedTokens }),
            pings: 0,
          })
          yield* cacheUsed(request.sessionID, request.at, request.ttlMs)
        }),
      stepEnded: (sessionID, cachedTokens) =>
        Effect.sync(() => void prefixes.set(sessionID, cachedTokens)).pipe(
          Effect.andThen(schedules.get(sessionID)),
          Effect.map(Option.filter((kept) => kept.location === here)),
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (kept) => schedules.put({ ...kept, cachedTokens }) })),
        ),
      began: (sessionID) => FiberMap.remove(timers, sessionID).pipe(Effect.andThen(armParent(sessionID))),
      ended: (sessionID) => arm(sessionID).pipe(Effect.andThen(armParent(sessionID))),
      // A timer already armed (another call of the step, a ping under way) is the same window's: it is kept.
      toolCalled: (sessionID) => FiberMap.run(timers, sessionID, run(sessionID), { onlyIfMissing: true }).pipe(Effect.asVoid),
      removed: (sessionID) =>
        Effect.sync(() => {
          prefixes.delete(sessionID)
          lapsed.delete(sessionID)
        }).pipe(Effect.andThen(FiberMap.remove(timers, sessionID)), Effect.andThen(schedules.remove(sessionID))),
      start: schedules.list.pipe(Effect.flatMap((all) => Effect.forEach(all, (schedule) => arm(schedule.sessionID), { discard: true }))),
      pinging: (sessionID) => pinging.has(sessionID),
      rests: (restOf) =>
        Effect.gen(function* () {
          while (true) {
            const now = yield* Clock.currentTimeMillis
            const span = restOf(now)
            if (!span.on) {
              yield* Effect.sleep(Math.max(0, span.start - now))
              continue
            }
            lapsed.clear()
            const mine = (yield* schedules.list).filter((schedule) => schedule.location === here)
            yield* Effect.forEach(mine, (schedule) => FiberMap.remove(timers, schedule.sessionID).pipe(Effect.andThen(end(schedule.sessionID, "the Sabbath's rest"))), { discard: true })
            yield* Effect.sleep(Math.max(1, span.end - now))
          }
        }),
    })
  }),
)
