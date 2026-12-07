import { Clock, DateTime, Duration, Effect, Option, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { signInHold } from "@dotfiles/decider/hold-reason"
import { scrubLogText } from "./log-account.ts"
import { HoldReason } from "./pace.ts"

export interface SendHold {
  readonly reason: string
  readonly until: number
}

/** Whether a hold's words are a sign-in's: the one rule its readers share (decider/hold-reason.ts). */
export { signInHold }

export const HeldSend = Schema.Struct({
  sessionID: Schema.String,
  providerID: Schema.String,
  stepID: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  reasonCode: HoldReason,
  retryAt: Schema.Finite,
  // Held for a new sign-in (decider/hold-reason.ts): only a sign-in clears it; `retryAt` is when the pool asks again.
  signIn: Schema.optionalKey(Schema.Literal(true)),
  // The interim wake's own fields (mods/pool/hold-wake.ts): the held subagent's parent, when it looks at the row
  // again, how many deliveries failed, when the host took its wake, and when its parent took the word that it will
  // not be woken. `retryAt` stays the time the hold named.
  parentID: Schema.optionalKey(Schema.String),
  // A held root that was an orchestrator at the hold (`HoldWake.orchestrator`): the pool wakes it as a subagent.
  orchestrator: Schema.optionalKey(Schema.Literal(true)),
  recheckAt: Schema.optionalKey(Schema.Finite),
  wakeFailures: Schema.optionalKey(Schema.Int),
  wokenAt: Schema.optionalKey(Schema.Finite),
  toldAt: Schema.optionalKey(Schema.Finite),
})
export type HeldSend = typeof HeldSend.Type
export const HeldSendAnswer = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["held", "ended"]), hold: HeldSend }),
  Schema.Struct({ state: Schema.optionalKey(Schema.Never), hold: Schema.optionalKey(Schema.Never) }),
])
export const readHeldSend = Schema.decodeUnknownOption(HeldSendAnswer)
interface SendHook { readonly kind: string }
const readStep = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))
export const stepIDOf = (event: SendHook) => {
  if (!("step" in event)) return Option.none()
  return readStep(event.step).pipe(Option.map((step) => step.id))
}

export const sendHoldMessage = (reason: string, retryAt: number): string => {
  const until = Option.match(DateTime.make(retryAt), { onNone: () => `${retryAt}`, onSome: () => formatNotificationTime(retryAt) })
  return `held by the pool until ${until}: not an error of the task; retry at or after that time. ${reason}`
}

/** A Step on a concrete send is the host's capability witness, not a fork version.
 * Older hosts stop the hook with a defect before the handler, as auth did before
 * there was an unsent Step to defer. Auxiliary requests do not have a Step.
 */
export const refuseSend = (event: SendHook, held: SendHold): Effect.Effect<void> => {
  const reason = sendHoldMessage(held.reason, held.until)
  if (event.kind !== "primary" || !("step" in event) || Option.isNone(Option.fromUndefinedOr(event.step)))
    return Effect.die(new Error(reason))
  return Effect.sync(() => { Object.assign(event, { refuse: { ...held, reason } }) })
}

/**
 * The kinds of request the host has no Step to hold (a compaction, a tool's one-shot generation): a pool hold makes
 * such a request wait in its own hook until the hold's time and then ask again, so it is slow, never failed. A title
 * is best effort and fails as before; a primary is held on its Step.
 */
export const waitsInHook = (kind: string): boolean => kind === "compaction" || kind === "generate"

/** The shortest wait before a held request asks again, so a hold that names no later time is not asked in a loop. */
export const HOLD_WAIT_MIN_MS = 1000

/** The longest a compaction's request waits out pool holds in its hook, from its first ask. */
export const COMPACTION_HOLD_WAIT_MS = 60_000

/**
 * Whether a request of `kind` whose hook first asked at `since` waits out a hold until `until`: a generation any
 * hold; a compaction only one that ends within COMPACTION_HOLD_WAIT_MS of that ask. A summary never waits on a held
 * login: past that it fails at once on the pool's words, and its turn goes on uncompacted rather than silent for the
 * hold's length (fleet host, 2026-12-04: a compaction waited 39 minutes on its logins' holds).
 */
export const waitsFor = (kind: string, since: number, until: number): boolean =>
  kind !== "compaction" || until - since <= COMPACTION_HOLD_WAIT_MS

/** The one line a compaction too long held to wait for says, by its session (never a login's name). */
export const notWaitedLine = (sessionID: string, until: number, reason: string): string =>
  `pool: the compaction of ${sessionID} is held until ${DateTime.formatIso(DateTime.makeUnsafe(until))}, past the ${COMPACTION_HOLD_WAIT_MS / 1000} s it may wait: it fails now and its turn goes on uncompacted (${scrubLogText(reason, [])})`

/**
 * Asks `ask` until it admits: an answer of a hold waits until its time (at least `HOLD_WAIT_MIN_MS`) and asks again;
 * none admits. A compaction waits only as long as `waitsFor` lets it, then fails on the hold's words. The wait is
 * interruptible, so the session's stop ends it.
 */
export const untilAdmitted = <E, R>(
  request: { readonly kind: string; readonly sessionID: string },
  ask: Effect.Effect<Option.Option<SendHold>, E, R>,
): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    const since = yield* Clock.currentTimeMillis
    let held = yield* ask
    while (Option.isSome(held)) {
      const hold = held.value
      if (!waitsFor(request.kind, since, hold.until)) {
        yield* Effect.logWarning(notWaitedLine(request.sessionID, hold.until, hold.reason))
        return yield* Effect.die(new Error(sendHoldMessage(hold.reason, hold.until)))
      }
      const now = yield* Clock.currentTimeMillis
      yield* Effect.sleep(Duration.millis(Math.max(hold.until - now, HOLD_WAIT_MIN_MS)))
      held = yield* ask
    }
  })

/** The longest gap before a compaction's request goes again: the host policy's own longest, never a retry-after. */
export const COMPACTION_RETRY_GAP_MS = 10_000

/** The host's decision on a failed request (the `retry` hook's `decision`). */
export type RetryDecision = { readonly retry: false } | { readonly retry: true; readonly delay: number }

/** The failures that are a login's refusal (OpenCode's names): a sign-in, a rate limit, a quota. */
const REFUSALS: ReadonlySet<string> = new Set(["Authentication", "RateLimit", "QuotaExceeded"])

/**
 * What becomes of a compaction's failed request, and the line that says so; none leaves the host's decision. Its
 * login now held (`failOver`): it goes again at once, placed on a login that serves the model (or failed by the
 * pool where none does). Refused on a login that holds nothing: it fails now, since it would go out there again.
 * Any other failure goes again no later than COMPACTION_RETRY_GAP_MS, whatever retry-after the provider named.
 */
export const compactionRetry = (decision: RetryDecision, error: string, failOver: boolean): Option.Option<{ readonly decision: RetryDecision; readonly said: string }> => {
  if (failOver) return Option.some({ decision: { retry: true, delay: 0 }, said: `its login is held (${error}): it goes again at once on a login that serves the model` })
  if (!decision.retry) return Option.none()
  if (REFUSALS.has(error)) return Option.some({ decision: { retry: false }, said: `its login refused it (${error}) and holds nothing: it fails now rather than go out there again` })
  if (decision.delay <= COMPACTION_RETRY_GAP_MS) return Option.none()
  return Option.some({ decision: { retry: true, delay: COMPACTION_RETRY_GAP_MS }, said: `it failed (${error}): it goes again in ${COMPACTION_RETRY_GAP_MS / 1000} s, not the ${Math.ceil(decision.delay / 1000)} s asked` })
}

/** Used only when routing sees the new host's primary Step capability. */
export const deferRoute = (event: SendHook, held: SendHold): Effect.Effect<void> =>
  Effect.sync(() => { Object.assign(event, { defer: { ...held, reason: sendHoldMessage(held.reason, held.until) } }) })
