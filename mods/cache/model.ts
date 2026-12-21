// The server half's handlers: each request a session sends is kept until the
// step it made settles, then judged against the session's request before it
// (request-log.ts), written to the ledger and kept for the TUI's RPC. The
// plugin calls these from the host's hooks and events and nothing else.
//
// - A request goes out (`sent`): its fingerprint waits for its usage. A retry
//   replaces it: the last request is the one the step was billed for. A step
//   (`stepping`, the host's hook before each step's request) starts a new one:
//   its request waits behind the one before it, whose step's end may reach the
//   plugin after it (the host's events lag its hooks: the pair verifier's run
//   of 2026-12-21 billed one step's usage to the next step's request and lost
//   a line), and each step's end settles the oldest waiting. A
//   primary request and a compaction's summary request wait apart: with
//   background compaction on, the host writes a summary while the next step's
//   request is in flight, and each is billed by its own event.
// - The step ends (`stepEnded`, with its assistant message and usage): the
//   waiting primary request is judged and becomes the session's previous one,
//   kept in the ledger too (`RequestLog.keep`). A session this copy judged
//   nothing of is judged against the request the ledger kept, so the first
//   request after a restart names what changed (its line `restored`) instead
//   of `first`.
// - A compaction ends (`compacted`, with its summary requests' usage): the
//   waiting summary request is judged against the request before it went out
//   (a background summary is swapped in steps later), and the next request is
//   marked as after a compaction.
// - The step fails (`stepFailed`): the waiting primary request is dropped; the
//   previous one stays the reference.
// - A keep-warm ping reads the cache (`pinged`): the previous request's cache
//   lives its lifetime from the ping, so a move after it is `login`, not `expired`.
// - A turn ends (`turnEnded`, with whether the session's own work was still
//   pending): the next primary request's line says so (`pendingAtTurnEnd`),
//   so an expiry after a wait on pending work can be counted. The turn's end
//   is the first idle after a request: another before the next request (the
//   session idle again once its work ended) changes nothing.
//
// The host runs a copy of the plugin per location, and every copy hears every
// session's events, but a session's hooks reach only its own location's copy:
// only the copy holding a waiting request writes a line, so each request gets
// one. A ledger that cannot be written is logged and skipped; the TUI still
// gets the step's cause.
import { Clock, Context, Effect, Layer, Option } from "effect"
import { type CacheClock, judge, lineOf, type Previous, type Sent, type SessionSteps, type StepCause, type Tokens } from "./request-log.ts"
import { type LedgerUnavailable, RequestLog } from "./service.ts"

/** How many primary requests wait for their steps' ends at most: a step's and the one before it, whose end lags. */
const WAITING = 2

/** How many sessions, and steps of each, are kept for the RPC; the oldest go first. */
export const KEPT_SESSIONS = 500
export const KEPT_STEPS = 2_000

export class Recorder extends Context.Service<
  Recorder,
  {
    /** A step of the session starts: its primary request is a new one, not a retry. */
    readonly stepping: (sessionID: string) => Effect.Effect<void>
    /** A request of the session went out; `at` is read from the clock. */
    readonly sent: (sessionID: string, sent: Omit<Sent, "at">) => Effect.Effect<void>
    /** When the session's newest primary request went out, and its cache's lifetime; none before its first. */
    readonly clock: (sessionID: string) => Effect.Effect<Option.Option<CacheClock>>
    readonly stepEnded: (sessionID: string, messageID: string, tokens: Tokens) => Effect.Effect<void>
    readonly stepFailed: (sessionID: string) => Effect.Effect<void>
    readonly compacted: (sessionID: string, tokens: Tokens) => Effect.Effect<void>
    /** A keep-warm ping read the session's cache; `at` is read from the clock. Its next request is judged by it. */
    readonly pinged: (sessionID: string) => Effect.Effect<void>
    /** The session's turn ended, its own work still `pending` or not: its next primary request's line records it. */
    readonly turnEnded: (sessionID: string, pending: boolean) => Effect.Effect<void>
    /** The session's steps judged since the plugin started, oldest first. */
    readonly steps: (sessionID: string) => Effect.Effect<SessionSteps>
  }
>()("dotfiles-opencode/cache/Recorder") {}

interface SessionState {
  /** The primary requests waiting for their steps' ends, oldest first, each with the turn end before it. */
  waiting: Array<{ readonly sent: Sent; readonly turnEnd: Option.Option<boolean> }>
  /** A step started since the newest primary request went out. */
  stepped: boolean
  /** The summary request waiting for its compaction's end, with the session's previous request when it went out. */
  summary?: { readonly sent: Sent; readonly against?: Previous }
  previous?: Previous
  compacted: boolean
  /** When the newest primary request went out, and its cache's lifetime. */
  clock: Option.Option<CacheClock>
  /** The ledger's kept request was looked up for this session (once per copy). */
  looked: boolean
  steps: Array<StepCause>
  /** Whether work was pending at the session's newest turn end, until the primary request after it goes out. */
  turnEnd: Option.Option<boolean>
}

export const layer = (host: string) =>
  Layer.effect(
    Recorder,
    Effect.gen(function* () {
      const log = yield* RequestLog
      // Insertion order is recency: a session touched again moves to the end.
      const sessions = new Map<string, SessionState>()
      const stateOf = (sessionID: string): SessionState => {
        const found = sessions.get(sessionID)
        const state: SessionState = found ?? { waiting: [], stepped: false, compacted: false, looked: false, steps: [], clock: Option.none(), turnEnd: Option.none() }
        sessions.delete(sessionID)
        sessions.set(sessionID, state)
        if (sessions.size > KEPT_SESSIONS) {
          const oldest = sessions.keys().next().value
          if (oldest !== undefined) sessions.delete(oldest)
        }
        return state
      }

      const unwritten = (error: LedgerUnavailable) => Effect.logWarning(`cache ledger: ${error.message}`)

      /** The request the ledger kept for a session this copy has judged nothing of: the last one another process sent. */
      const restore = Effect.fn("Recorder.restore")(function* (sessionID: string, state: SessionState) {
        if (state.previous !== undefined || state.looked) return false
        state.looked = true
        const kept = yield* log.last(sessionID).pipe(Effect.catchTag("LedgerUnavailable", (error) => unwritten(error).pipe(Effect.as(Option.none()))))
        if (Option.isNone(kept)) return false
        state.previous = { sent: kept.value.sent, tokens: kept.value.tokens, ...Option.match(Option.fromUndefinedOr(kept.value.warmedAt), { onNone: () => ({}), onSome: (warmedAt) => ({ warmedAt }) }) }
        state.compacted = kept.value.compacted
        return true
      })

      /** Judges the session's waiting request of the kind: the primary one for a step's end, the summary for a compaction's. */
      const settle = Effect.fn("Recorder.settle")(function* (sessionID: string, kind: Sent["kind"], messageID: string | undefined, tokens: Tokens) {
        const state = sessions.get(sessionID)
        if (state === undefined) return
        const oldest = Option.fromUndefinedOr(state.waiting[0])
        const waiting: { readonly sent: Sent; readonly against?: Previous } | undefined =
          kind === "compaction" ? state.summary : Option.getOrUndefined(Option.map(oldest, (each) => ({ sent: each.sent })))
        if (waiting === undefined) return
        const turnEnd = Option.flatMap(Option.filter(oldest, () => kind !== "compaction"), (each) => each.turnEnd)
        if (kind === "compaction") delete state.summary
        else state.waiting.shift()
        const { sent, against } = waiting
        const restored = against === undefined ? yield* restore(sessionID, state) : false
        const judgement = judge(against ?? state.previous, sent, tokens, state.compacted)
        state.previous = { sent, tokens }
        state.compacted = sent.kind === "compaction"
        if (messageID !== undefined) {
          state.steps.push({ messageID, cause: judgement.cause, ...(judgement.change === undefined ? {} : { change: judgement.change }) })
          if (state.steps.length > KEPT_STEPS) state.steps.splice(0, state.steps.length - KEPT_STEPS)
        }
        yield* log
          .append(lineOf({ host, sessionID, ...(messageID === undefined ? {} : { messageID }), sent, tokens, judgement, restored, turnEnd }))
          .pipe(Effect.catchTag("LedgerUnavailable", unwritten))
        yield* log.keep(sessionID, { sent, tokens, compacted: state.compacted }).pipe(Effect.catchTag("LedgerUnavailable", unwritten))
      })

      return Recorder.of({
        sent: Effect.fn("Recorder.sent")(function* (sessionID, sent) {
          const at = yield* Clock.currentTimeMillis
          const state = stateOf(sessionID)
          if (sent.kind === "compaction") state.summary = { sent: { ...sent, at }, ...(state.previous === undefined ? {} : { against: state.previous }) }
          else {
            const retry = !state.stepped && state.waiting.length > 0
            const replaced = Option.fromUndefinedOr(retry ? state.waiting.pop() : undefined)
            const turnEnd = Option.getOrElse(Option.map(replaced, (each) => each.turnEnd), () => state.turnEnd)
            state.waiting.push({ sent: { ...sent, at }, turnEnd })
            if (state.waiting.length > WAITING) state.waiting.shift()
            state.stepped = false
            state.turnEnd = Option.none()
            state.clock = Option.some({ at, ttlMs: sent.ttlMs })
          }
        }),
        stepping: (sessionID) =>
          Effect.sync(() => {
            stateOf(sessionID).stepped = true
          }),
        stepEnded: (sessionID, messageID, tokens) => settle(sessionID, "primary", messageID, tokens),
        stepFailed: (sessionID) =>
          Effect.sync(() => {
            const state = sessions.get(sessionID)
            if (state !== undefined) state.waiting.shift()
          }),
        compacted: (sessionID, tokens) => settle(sessionID, "compaction", undefined, tokens),
        pinged: Effect.fn("Recorder.pinged")(function* (sessionID) {
          const at = yield* Clock.currentTimeMillis
          // Only a request this copy judged is renewed: a ping follows a request its own hooks saw.
          const previous = Option.filter(
            Option.flatMap(Option.fromUndefinedOr(sessions.get(sessionID)), (state) => Option.fromUndefinedOr(state.previous)),
            (previous) => at >= previous.sent.at,
          )
          if (Option.isNone(previous)) return
          const state = stateOf(sessionID)
          state.previous = { ...previous.value, warmedAt: at }
          yield* log.keep(sessionID, { sent: previous.value.sent, tokens: previous.value.tokens, compacted: state.compacted, warmedAt: at }).pipe(Effect.catchTag("LedgerUnavailable", unwritten))
        }),
        turnEnded: (sessionID, pending) =>
          Effect.sync(() => {
            const state = stateOf(sessionID)
            if (Option.isNone(state.turnEnd)) state.turnEnd = Option.some(pending)
          }),
        steps: (sessionID) => Effect.sync(() => ({ steps: [...(sessions.get(sessionID)?.steps ?? [])] })),
        clock: (sessionID) => Effect.sync(() => Option.flatMap(Option.fromUndefinedOr(sessions.get(sessionID)), (state) => state.clock)),
      })
    }),
  )

