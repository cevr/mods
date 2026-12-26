// The idle compactor's handlers: one timer per session, set for the moment
// `due` names, and the compaction when it fires and the session's facts still
// say so. The plugin calls these from the host's hooks and events and nothing
// else.
//
// - A request starts (`requestStarted`): the timer is cancelled, and the time
//   is kept as the cache's last refresh.
// - Input arrives or an execution starts (`woke`): the timer is cancelled.
// - An execution ends (`settled`), or the recent sessions are looked at again
//   (`resume`: once the plugin starts, and when the catalog changes): the
//   facts are read and the timer set. A catalog change looks again only when
//   what the decisions read of it (`Sessions.catalog`) differs from the last
//   look's: the host publishes every Location's catalog again whenever
//   another Location opens.
// - A decision reads the session's record first (`Sessions.standing`): a
//   subagent's session (unless the policy says so) or one that runs is skipped
//   at debug there, without reading its context or children, the costly
//   reads an orchestrator's hundreds of subagent ends would each make.
// - The timer fires: the facts are read again, and the session compacts only
//   if nothing woke it while they were read.
// - Background work of its own as the session goes idle (`background`) is what
//   it waits on: no timer is set while it runs (idle.ts). Its notice wakes the
//   session (`woke`), and the settle after decides again.
//
// Each decision is one line: scheduled (in how long, the lifetime, the
// prompt's tokens), compacting, or not compacting and why, with the trigger,
// the background work still running, and the price check: what compacting
// costs, what it avoids, the verdict and the break-even prompt (price.ts).
// Scheduled, compacting, and not compacting a session above the threshold are
// at info; not compacting one that never could (no request, too small,
// uncached), or one at or below the threshold, is at debug, so a resume over
// every recent session logs only the ones that matter.
//
// A cache compacts once: the start of the request that wrote it is kept, and
// a second decision for it reads as already compacted.
//
// One copy decides: the host runs a copy of the plugin per location, and every
// copy hears every session's events. Each decision first asks whether the
// session is this copy's (`Sessions.standing`); one of another location is
// dropped without a word, so a session's idle window gets one decision, one
// line and at most one compaction, from the copy its hooks reach.
import { Clock, Context, Duration, Effect, Fiber, Layer, Match, Option, Result, Scope } from "effect"
import { atResume, beforeMove, billFor, Decision, due, expiredFor, type Facts, lifeOf, MoveDecision, type Policy, type Reason, ResumeDecision, ruledOut, thresholdOf, wayOf } from "./idle.ts"
import type { CacheEnd, NoCacheReason } from "./cache-end.ts"
import type { Bill } from "./price.ts"
import { CheckpointUnavailable, type DerivedCheckpoint, type MoveQuestion, Moves, Sessions } from "./service.ts"

export class IdleCompactor extends Context.Service<
  IdleCompactor,
  {
    /** A model request of the session starts on `route`: it refreshes the cache. */
    readonly requestStarted: (sessionID: string, route: Route) => Effect.Effect<void>
    /**
     * A compaction request of the session starts: it reads the prefix from cache, so it refreshes it, but it wakes
     * nothing. The host's background summary of an idle session is one, outside any execution, so no settle follows
     * it: a timer set before it is set again from it.
     */
    readonly refreshed: (sessionID: string) => Effect.Effect<void>
    /** Input was queued for the session or an execution started: no compaction now. */
    readonly woke: (sessionID: string) => Effect.Effect<void>
    /** The session's background work as it went idle, described; empty when none runs. */
    readonly background: (sessionID: string, jobs: ReadonlyArray<string>) => Effect.Effect<void>
    /**
     * An execution of the session starts on input, before its first request is built (`experimental.wake`): when the
     * pool would send that request to another login than the one its cache lives on, and compacting first is worth it
     * (`beforeMove`), the session compacts now, ahead of the input, so the moved request carries the summary. A
     * session whose cache has expired starts from its derived checkpoint instead (`atResume`).
     */
    readonly waking: (sessionID: string) => Effect.Effect<void>
    /** Answers once the session's cache has expired, a request made meanwhile waited past; at once when it has none that ends. */
    readonly cacheEnded: (sessionID: string) => Effect.Effect<CacheEnd>
    /** The host compacts the session: the derived checkpoint it takes, when this compaction is a cold resume's. */
    readonly compacting: (sessionID: string) => Effect.Effect<Option.Option<DerivedCheckpoint>>
    /**
     * A runner Step of the session resolves its model (`experimental.model.resolve`, a primary request with a step):
     * when the pool would send it to another login than the one its cache lives on (inside a turn: its login was
     * held, left the pace, or refused it) and compacting first is worth it (`beforeMove`), true: the host compacts
     * before the request and routes the Step again. At most once per Step.
     */
    readonly resolving: (sessionID: string, stepID: string, route: Route) => Effect.Effect<boolean>
    /**
     * The host would send a request of the session again after a failure (`retry`): while the summary of a compaction
     * asked for ahead of a move is out, it is decided again on the pool's quote now, never left to wait on a hold of
     * the login it was decided for. Some(true): send it again at once (the pool places it on a login not held for the
     * model); some(false): give the compaction up, so the turn moves uncompacted; none: the host's retry stands.
     */
    readonly summaryRefused: (sessionID: string) => Effect.Effect<Option.Option<boolean>>
    /** An execution of the session ended: decide, and set the timer. */
    readonly settled: (sessionID: string) => Effect.Effect<void>
    /** The session is gone. */
    readonly forget: (sessionID: string) => Effect.Effect<void>
    /**
     * Decide for the recent sessions, which may have gone idle before the plugin ran (`resume`), or whose lifetimes
     * the catalog may have changed (`catalog`).
     */
    readonly resume: (trigger: "resume" | "catalog") => Effect.Effect<void>
  }
>()("dotfiles-opencode/idle-compact/IdleCompactor") {}

/** What the plugin saw of one session. */
interface Watch {
  /** Counts every wake, so a decision that read the facts across one is dropped. */
  generation: number
  timer: Fiber.Fiber<void> | undefined
  /** Start of the last model request it saw, in epoch ms. */
  startedAt: number | undefined
  jobs: ReadonlyArray<string>
  /** The provider, model and agent of the last model request it saw: what the pool is asked about at a wake. */
  route: Option.Option<Route>
  /** The last runner Step it asked to compact first: never twice in one. */
  compactedStep: Option.Option<string>
  /**
   * The compaction it asked for ahead of a move, from the decision until the session's next model request or settle:
   * a refusal of its summary request is decided again (`summaryRefused`), once on the new login at most.
   */
  summary: Option.Option<Summary>
  /**
   * The derived checkpoint of a compaction asked for at a cold resume, from the decision until the session's next
   * model request or settle: the compaction takes it, so no model writes one.
   */
  checkpoint: Option.Option<DerivedCheckpoint>
}

/** A compaction asked for ahead of a move, while its summary request is out. */
interface Summary {
  readonly route: Route
  readonly trigger: "wake" | "step"
  /** It already went again on the new login after a refusal: a second refusal gives it up. */
  readonly again: boolean
}

/** Where a session's request goes: the pool's question about it, less the session. */
export type Route = Omit<MoveQuestion, "sessionID">

const seconds = (ms: number) => Math.round(ms / 1_000)
/** How long a cold resume waits for its derived checkpoint view before it keeps the transcript (the view's own budget). */
const VIEW_BUDGET = Duration.seconds(5)
/** What a cold resume did: asked the host to compact, left the request to resume on its transcript, or kept it past a fold that could not take it. */
type ResumeOutcome = "asked" | "send" | "keep"
/** USD to a hundredth of a cent. */
const usd = (amount: number) => Math.round(amount * 10_000) / 10_000

/** A decision's price check, for its log line: the verdict, what compacting costs and avoids, and the break-even prompt. */
const priced = (bill: Option.Option<Bill>) =>
  Option.match(bill, {
    onNone: () => ({ verdict: "unpriced" }),
    onSome: ({ avoided, cost, breakEven }) => ({
      verdict: cost < avoided ? "pays" : "costs-more",
      avoidedUsd: usd(avoided),
      costUsd: usd(cost),
      breakEvenTokens: Option.getOrUndefined(breakEven),
    }),
  })

/** What made the compactor decide. */
type Trigger = "settled" | "timer" | "resume" | "catalog" | "refresh"

/** Skips of a session that could not compact whatever its cache: logged at debug. */
const QUIET: ReadonlySet<Reason> = new Set<Reason>(["no-request", "too-small", "no-cache"])

export const layer = (policy: Policy) =>
  Layer.effect(
    IdleCompactor,
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const moves = yield* Moves
      const scope = yield* Scope.Scope
      const watches = new Map<string, Watch>()
      /** The caches already compacted: session id and the start of the request that wrote it. */
      const compacted = new Set<string>()

      const watch = (sessionID: string): Watch => {
        const found = watches.get(sessionID)
        if (found !== undefined) return found
        const made: Watch = { generation: 0, timer: undefined, startedAt: undefined, jobs: [], route: Option.none(), compactedStep: Option.none(), summary: Option.none(), checkpoint: Option.none() }
        watches.set(sessionID, made)
        return made
      }

      const cancel = Effect.fn("IdleCompactor.cancel")(function* (state: Watch) {
        const timer = state.timer
        state.timer = undefined
        if (timer !== undefined) yield* Fiber.interrupt(timer)
      })

      const wake = (sessionID: string) =>
        Effect.suspend(() => {
          const state = watch(sessionID)
          state.generation += 1
          // The next time it goes idle says what still runs.
          state.jobs = []
          return cancel(state)
        })

      /** The data's facts with what the plugin saw on top. */
      const merge = (sessionID: string, state: Watch, read: Facts): Facts => {
        const last = Option.map(read.last, (request) => ({ ...request, startedAt: state.startedAt ?? request.startedAt }))
        const key = Option.map(last, (request) => `${sessionID}@${request.startedAt}`)
        return {
          ...read,
          last,
          busy: [...read.busy, ...state.jobs],
          compacted: read.compacted || (Option.isSome(key) && compacted.has(key.value)),
        }
      }

      /** The session is not this copy's to decide, or not at all: its timer ends and it is forgotten. */
      const drop = (sessionID: string) =>
        Effect.suspend(() => {
          const state = watches.get(sessionID)
          watches.delete(sessionID)
          return state === undefined ? Effect.void : cancel(state)
        })

      const decide: (sessionID: string, trigger: Trigger) => Effect.Effect<void> = Effect.fn("IdleCompactor.decide")(
        function* (sessionID, trigger) {
          // Another location's session is its own copy's to decide.
          const standing = yield* Effect.result(sessions.standing(sessionID))
          // Every copy reads this: at debug, so the info log keeps one line per decision.
          if (standing._tag === "Failure")
            return yield* cancel(watch(sessionID)).pipe(
              Effect.andThen(
                Effect.logDebug("idle-compact: not compacting").pipe(
                  Effect.annotateLogs({ sessionID, trigger, reason: "unreadable", error: standing.failure.message }),
                ),
              ),
            )
          if (!standing.success.serves) return yield* drop(sessionID)
          const state = watch(sessionID)
          // A subagent's session, or one that runs, is told by its record: its context and children are not read.
          const out = ruledOut(standing.success, policy)
          if (Option.isSome(out))
            return yield* cancel(state).pipe(
              Effect.andThen(
                Effect.logDebug("idle-compact: not compacting").pipe(Effect.annotateLogs({ sessionID, trigger, reason: out.value })),
              ),
            )
          const generation = state.generation
          const read = yield* Effect.result(sessions.facts(sessionID))
          // Something woke the session while its facts were read: the next settle decides.
          if (watch(sessionID).generation !== generation) return
          if (read._tag === "Failure") {
            yield* cancel(state)
            return yield* Effect.logInfo("idle-compact: not compacting").pipe(
              Effect.annotateLogs({ sessionID, trigger, reason: "unreadable", error: read.failure.message }),
            )
          }
          const facts = merge(sessionID, state, read.success)
          const now = yield* Clock.currentTimeMillis
          const decision = due(facts, now, policy)
          // One line per decision, at info, so a missed compaction can be explained from the log.
          const seen = {
            sessionID,
            trigger,
            tokens: Option.match(facts.last, { onNone: () => 0, onSome: (request) => request.prompt }),
            cacheAgeSeconds: Option.match(facts.last, { onNone: () => undefined, onSome: (request) => seconds(now - request.startedAt) }),
            busy: facts.busy.length === 0 ? undefined : facts.busy.join("; "),
            ...priced(Option.flatMap(facts.last, (last) => billFor(last, policy, facts.checkpoint))),
            checkpoint: wayOf(facts.checkpoint),
          }
          const unresolved = Option.match(facts.last, {
            onNone: () => ({}),
            onSome: (last) => (last.unresolved === undefined ? {} : { unresolved: last.unresolved }),
          })
          const above = Option.exists(facts.last, (last) => last.prompt > thresholdOf(last.window, policy))
          yield* Decision.$match(decision, {
            Skip: ({ reason }) =>
              cancel(state).pipe(
                Effect.andThen(
                  (above && !QUIET.has(reason) ? Effect.logInfo : Effect.logDebug)("idle-compact: not compacting").pipe(
                    Effect.annotateLogs({ ...seen, reason, ...unresolved }),
                  ),
                ),
              ),
            Due: (when) =>
              when.at > now
                ? schedule(sessionID, state, when.at - now).pipe(
                    Effect.andThen(
                      Effect.logInfo("idle-compact: compaction scheduled").pipe(
                        Effect.annotateLogs({
                          ...seen,
                          threshold: when.threshold,
                          ttlSeconds: seconds(when.ttl),
                          inSeconds: seconds(when.at - now),
                        }),
                      ),
                    ),
                  )
                : compact(sessionID, state, facts, now, when.ttl, seen),
          })
        },
      )

      const compact = Effect.fn("IdleCompactor.compact")(function* (
        sessionID: string,
        state: Watch,
        facts: Facts,
        now: number,
        ttl: number,
        seen: Record<string, unknown>,
      ) {
        yield* cancel(state)
        if (Option.isNone(facts.last)) return
        const last = facts.last.value
        compacted.add(`${sessionID}@${last.startedAt}`)
        yield* Effect.logInfo("idle-compact: compacting the idle session before its cache expires").pipe(
          Effect.annotateLogs({ ...seen, ttlSeconds: seconds(ttl) }),
        )
        yield* sessions.compact(sessionID).pipe(
          Effect.catchTag("CompactionRefused", (error) =>
            Effect.logWarning("idle-compact: the host refused the compaction").pipe(
              Effect.annotateLogs({ sessionID, error: error.message }),
            ),
          ),
        )
      })

      /** One attempt per cache: the key it is kept under, as the idle compaction keeps it. */
      const compactedKey = (sessionID: string, facts: Facts) => Option.map(facts.last, (last) => `${sessionID}@${last.startedAt}`)

      // Only a move compacting would cost more than is worth a line; the rest are routine.
      const stayed = (reason: string) =>
        Match.value(reason).pipe(
          Match.when("costs-more", () => Effect.logInfo),
          Match.orElse(() => Effect.logDebug),
        )

      /**
       * Whether the session's next request on `route` moves and should compact first (`trigger`: at a wake, or at a
       * Step's resolution inside a turn); true when it should, its cache then counted as compacted (one attempt per
       * cache). The pool is asked first: no move (no pool, no cache on a login, the request stays), and nothing of
       * the session is read.
       */
      const beforeMoving = Effect.fn("IdleCompactor.beforeMoving")(function* (sessionID: string, route: Route, trigger: "wake" | "step") {
        const move = yield* moves.quote({ sessionID, ...route })
        if (Option.isNone(move)) return false
        const standing = yield* Effect.result(sessions.standing(sessionID))
        // Another location's session moves its own copy; one that cannot be read moves as it would.
        if (standing._tag === "Failure" || !standing.success.serves) return false
        const read = yield* Effect.result(sessions.facts(sessionID))
        if (read._tag === "Failure") {
          yield* Effect.logDebug("idle-compact: not compacting before a move").pipe(
            Effect.annotateLogs({ sessionID, trigger, reason: "unreadable", error: read.failure.message }),
          )
          return false
        }
        const facts = merge(sessionID, watch(sessionID), read.success)
        const seen = {
          sessionID,
          trigger: `move at ${trigger}`,
          from: move.value.from,
          to: move.value.to,
          tokens: Option.match(facts.last, { onNone: () => 0, onSome: (last) => last.prompt }),
          checkpoint: wayOf(facts.checkpoint),
        }
        return yield* MoveDecision.$match(beforeMove(facts, move.value, policy), {
          Stay: ({ reason, bill }) =>
            stayed(reason)("idle-compact: not compacting before a move").pipe(
              Effect.annotateLogs({ ...seen, reason, ...priced(bill) }),
              Effect.as(false),
            ),
          Compact: ({ on, threshold, bill }) =>
            Effect.gen(function* () {
              for (const key of Option.toArray(compactedKey(sessionID, facts))) compacted.add(key)
              watch(sessionID).summary = Option.some({ route, trigger, again: false })
              yield* Effect.logInfo("idle-compact: compacting before the pool moves the session to another login").pipe(
                Effect.annotateLogs({ ...seen, summaryOn: on, threshold, ...priced(bill) }),
              )
              return true
            }),
        })
      })

      /**
       * A session that receives input after its cache expired: its derived checkpoint is read, then the host's
       * compaction asked for, ahead of the input, which takes it (`compacting`). True when it was asked for. The
       * checkpoint comes first, so one that cannot be had leaves the transcript as it is, never a model's summary of a
       * prompt no cache holds.
       */
      const resumingCold = Effect.fn("IdleCompactor.resumingCold")(function* (sessionID: string): Effect.fn.Return<ResumeOutcome> {
        const standing = yield* Effect.option(sessions.standing(sessionID))
        if (Option.isNone(standing)) return "send"
        // Another location's session is its own copy's to decide: this copy neither acts nor logs at its resume.
        if (!standing.value.serves) return "keep"
        const read = yield* Effect.option(sessions.facts(sessionID))
        if (Option.isNone(read)) return "send"
        const facts = merge(sessionID, watch(sessionID), read.value)
        const decision = atResume(facts, yield* Clock.currentTimeMillis, policy)
        if (!ResumeDecision.$is("Fold")(decision)) {
          // A subagent's transcript resume is a decision of its own; a root's routine cold wake is not logged.
          if (facts.child)
            yield* Effect.logDebug("idle-compact: a session resumes on its transcript").pipe(Effect.annotateLogs({ sessionID, reason: decision.reason }))
          return "send"
        }
        const cause = decision.cause
        const why = Match.value(cause).pipe(
          Match.when({ kind: "expired" }, () => "after its cache expired"),
          Match.orElse(() => "on another provider"),
        )
        const seen = Match.value(cause).pipe(
          Match.when({ kind: "expired" }, (expired) => ({
            sessionID,
            trigger: "cold resume",
            tokens: decision.prompt,
            ttlSeconds: seconds(expired.ttl),
            expiredSeconds: seconds(expired.agoMs),
          })),
          Match.orElse((switched) => ({
            sessionID,
            trigger: "provider switch",
            tokens: decision.prompt,
            fromProvider: switched.from,
            toProvider: switched.to,
          })),
        )
        const state = watch(sessionID)
        const view = sessions.checkpoint(sessionID).pipe(
          Effect.timeoutOption(VIEW_BUDGET),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(new CheckpointUnavailable({ sessionID, message: `no answer in ${Duration.format(VIEW_BUDGET)}` })),
              onSome: Effect.succeed,
            }),
          ),
        )
        return yield* view.pipe(
          Effect.flatMap((found) =>
            Option.match(Option.filter(Option.fromUndefinedOr(found.ownerFoldBlock), () => !facts.child), {
              onSome: (block) =>
                Effect.sync(() => void (state.checkpoint = Option.none())).pipe(
                  Effect.andThen(
                    Effect.logInfo("idle-compact: a session resumes on its transcript").pipe(
                      Effect.annotateLogs({ sessionID, reason: block }),
                    ),
                  ),
                  Effect.as("keep" as const),
                ),
              onNone: () =>
                Effect.sync(() => {
                  state.checkpoint = Option.some(found)
                  for (const key of Option.toArray(compactedKey(sessionID, facts))) compacted.add(key)
                }).pipe(
                  Effect.andThen(Effect.logInfo(`idle-compact: a session resumes ${why}: it starts from its derived checkpoint`).pipe(Effect.annotateLogs(seen))),
                  Effect.andThen(sessions.compact(sessionID)),
                  Effect.as("asked" as const),
                ),
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(`idle-compact: a session resumes ${why} on its transcript: it has no derived checkpoint`).pipe(
              Effect.annotateLogs({ ...seen, error: error.message }),
              Effect.andThen(Effect.sync(() => void (state.checkpoint = Option.none()))),
              Effect.as("keep" as const),
            ),
          ),
        )
      })

      const cacheEnded: (sessionID: string) => Effect.Effect<CacheEnd> = Effect.fn("IdleCompactor.cacheEnded")(function* (sessionID) {
        const none = (reason: NoCacheReason): CacheEnd => ({ state: "none", reason })
        while (true) {
          const standing = yield* Effect.option(sessions.standing(sessionID))
          if (Option.isNone(standing)) return none("unreadable")
          if (!standing.value.serves) return none("not-served")
          const read = yield* Effect.option(sessions.facts(sessionID))
          if (Option.isNone(read)) return none("unreadable")
          const life = lifeOf(merge(sessionID, watch(sessionID), read.value), policy)
          if (Result.isFailure(life)) return none(life.failure)
          const ago = expiredFor(life.success, yield* Clock.currentTimeMillis)
          if (ago > 0) return { state: "expired", ...life.success, expiredAt: life.success.startedAt + life.success.ttlMs }
          // Past the end, read again: a request made meanwhile started the lifetime anew.
          yield* Effect.sleep(1 - ago)
        }
      })

      const waking = Effect.fn("IdleCompactor.waking")(function* (sessionID: string) {
        // An expired cache is on no login, so there is no move to compact for.
        if ((yield* resumingCold(sessionID)) !== "send") return
        // A session this copy saw no request of has no cache it knows of to move.
        const route = Option.flatMap(Option.fromUndefinedOr(watches.get(sessionID)), (state) => state.route)
        if (Option.isNone(route) || !(yield* beforeMoving(sessionID, route.value, "wake"))) return
        // Refused, the turn goes on uncompacted, on the new login as it would have; a compaction that fails
        // leaves it the same, and its cache counts as compacted, so the move gets one attempt.
        yield* sessions.compact(sessionID).pipe(
          Effect.catchTag("CompactionRefused", (error) =>
            Effect.logWarning("idle-compact: the host refused the compaction before a move").pipe(
              Effect.annotateLogs({ sessionID, error: error.message }),
            ),
          ),
        )
      })

      const resolving = Effect.fn("IdleCompactor.resolving")(function* (sessionID: string, stepID: string, route: Route) {
        const state = watch(sessionID)
        // The host routes the Step again after the compaction it asked for: once is all a Step gets.
        if (Option.contains(state.compactedStep, stepID)) return false
        const compact = yield* beforeMoving(sessionID, route, "step")
        if (compact) state.compactedStep = Option.some(stepID)
        return compact
      })

      /**
       * The summary request of a compaction asked for ahead of a move failed and the host would send it again: decided
       * again on the pool's quote now, so it never waits on a hold of the login it was decided for. Some(true): it goes
       * again at once (the pool places it on a login not held for the model, the new one); some(false): it is given up
       * and the turn moves uncompacted, as a failed compaction leaves it; none: the old login still serves, or no
       * summary of this session is out, and the host's retry stands. One line says which, at info.
       */
      const summaryRefused = Effect.fn("IdleCompactor.summaryRefused")(function* (sessionID: string) {
        const found = Option.fromUndefinedOr(watches.get(sessionID))
        const out = Option.flatMap(found, (state) => Option.map(state.summary, (summary) => ({ state, summary })))
        if (Option.isNone(out)) return Option.none<boolean>()
        const { state, summary } = out.value
        const { route, trigger, again } = summary
        const seen = { sessionID, trigger: `move at ${trigger}` }
        /** The one line of a summary given up, from its annotations: the summary is no longer out. */
        const giveUp = (annotations: Effect.Effect<void>) =>
          annotations.pipe(Effect.andThen(Effect.sync(() => void (state.summary = Option.none()))), Effect.as(Option.some(false)))
        const givenUp = Effect.logInfo("idle-compact: the summary before a move was refused: given up, the turn moves uncompacted")
        // Refused on the new login too: no third login is tried.
        if (again) return yield* giveUp(givenUp.pipe(Effect.annotateLogs({ ...seen, reason: "refused-again" })))
        const move = yield* moves.quote({ sessionID, ...route })
        if (Option.isNone(move)) return yield* giveUp(givenUp.pipe(Effect.annotateLogs({ ...seen, reason: "no-move" })))
        const read = yield* Effect.result(sessions.facts(sessionID))
        if (read._tag === "Failure") return yield* giveUp(givenUp.pipe(Effect.annotateLogs({ ...seen, reason: "unreadable", error: read.failure.message })))
        // Its cache counts as compacted since the decision; the summary is decided again on the move as it is now.
        const facts = { ...merge(sessionID, state, read.success), compacted: read.success.compacted }
        const quoted = {
          ...seen,
          from: move.value.from,
          to: move.value.to,
          tokens: Option.match(facts.last, { onNone: () => 0, onSome: (last) => last.prompt }),
          checkpoint: wayOf(facts.checkpoint),
          // The login the summary would read the prompt on now: the old one while the quote says it still serves.
          summaryOn: Match.value(move.value.fromServes).pipe(Match.when(true, () => "old"), Match.orElse(() => "new")),
        }
        return yield* MoveDecision.$match(beforeMove(facts, move.value, policy), {
          Stay: ({ reason, bill }) => giveUp(givenUp.pipe(Effect.annotateLogs({ ...quoted, ...priced(bill), reason }))),
          Compact: ({ on, bill }) =>
            Match.value(on).pipe(
              // The old login still serves: no hold to wait on; the host's retry stands.
              Match.when("old", () =>
                Effect.logInfo("idle-compact: the summary before a move failed: it goes again on the old login, which still serves").pipe(
                  Effect.annotateLogs({ ...quoted, ...priced(bill) }),
                  Effect.as(Option.none<boolean>()),
                ),
              ),
              Match.orElse(() =>
                Effect.logInfo("idle-compact: the summary before a move was refused: it goes again at once on the new login").pipe(
                  Effect.annotateLogs({ ...quoted, ...priced(bill) }),
                  Effect.andThen(Effect.sync(() => void (state.summary = Option.some({ ...summary, again: true })))),
                  Effect.as(Option.some(true)),
                ),
              ),
            ),
        })
      })

      const schedule = (sessionID: string, state: Watch, delay: number) =>
        Effect.gen(function* () {
          yield* cancel(state)
          state.timer = yield* Effect.sleep(delay).pipe(
            // The timer leaves the map before it decides, so a wake its own compaction causes cannot interrupt it.
            Effect.andThen(Effect.sync(() => void (state.timer = undefined))),
            Effect.andThen(decide(sessionID, "timer")),
            Effect.forkIn(scope),
          )
        })

      /** Decide for the recent sessions. */
      const look = (trigger: "resume" | "catalog") =>
        sessions.recent.pipe(
          // The start's look is for sessions idle before the plugin ran. One this copy has seen since (a request,
          // a wake, a settle) has had or will get its own decision, on fresher facts: on a loaded host the look,
          // held back by the catalog's settle, comes after a turn's end and would decide its idle window twice.
          Effect.map((ids) => (trigger === "resume" ? ids.filter((sessionID) => !watches.has(sessionID)) : ids)),
          Effect.flatMap((ids) => Effect.forEach(ids, (sessionID) => decide(sessionID, trigger), { discard: true })),
          Effect.catchTag("SessionUnreadable", (error) =>
            Effect.logInfo("idle-compact: cannot list the sessions").pipe(Effect.annotateLogs({ trigger, error: error.message })),
          ),
        )
      /** The catalog's key at the last look: a catalog change that keeps it is no change. None when it could not be read. */
      let looked: Option.Option<string> = Option.none()

      return IdleCompactor.of({
        requestStarted: (sessionID, route) =>
          Effect.gen(function* () {
            const state = watch(sessionID)
            state.startedAt = yield* Clock.currentTimeMillis
            state.route = Option.some(route)
            // The request after a compaction for a move: its summary is no longer out.
            state.summary = Option.none()
            state.checkpoint = Option.none()
            yield* wake(sessionID)
          }),
        refreshed: (sessionID) =>
          Effect.gen(function* () {
            const state = watch(sessionID)
            state.startedAt = yield* Clock.currentTimeMillis
            // No timer: the session runs (its settle decides) or was not due; the idle compaction's own request
            // comes after its timer left.
            if (state.timer !== undefined) yield* decide(sessionID, "refresh")
          }),
        woke: wake,
        waking,
        cacheEnded,
        compacting: (sessionID) => Effect.sync(() => Option.flatMap(Option.fromUndefinedOr(watches.get(sessionID)), (state) => state.checkpoint)),
        resolving,
        summaryRefused,
        background: (sessionID, jobs) => Effect.sync(() => void (watch(sessionID).jobs = jobs)),
        settled: (sessionID) =>
          Effect.suspend(() => {
            const state = watch(sessionID)
            state.summary = Option.none()
            state.checkpoint = Option.none()
            return decide(sessionID, "settled")
          }),
        forget: drop,
        resume: (trigger) =>
          Effect.gen(function* () {
            const key = yield* Effect.option(sessions.catalog)
            // The host publishes a Location's catalog again when another Location opens; unchanged, it decides
            // nothing anew. One that cannot be read is looked at again: the decisions say what they could not read.
            if (trigger === "catalog" && Option.exists(key, (read) => Option.contains(looked, read)))
              return yield* Effect.logDebug("idle-compact: the catalog is unchanged, no look").pipe(Effect.annotateLogs({ trigger }))
            looked = key
            yield* look(trigger)
          }),
      })
    }),
  )

