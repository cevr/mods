import { Clock, DateTime, Duration, Effect, Option, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { signInHold } from "@dotfiles/decider/hold-reason"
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

/**
 * Asks `ask` until it admits: an answer of some time (held until then) waits until it (at least `HOLD_WAIT_MIN_MS`)
 * and asks again; none admits. The wait is interruptible, so the session's stop ends it.
 */
export const untilAdmitted = <E, R>(ask: Effect.Effect<Option.Option<number>, E, R>): Effect.Effect<void, E, R> =>
  Effect.gen(function* () {
    let held = yield* ask
    while (Option.isSome(held)) {
      const now = yield* Clock.currentTimeMillis
      yield* Effect.sleep(Duration.millis(Math.max(held.value - now, HOLD_WAIT_MIN_MS)))
      held = yield* ask
    }
  })

/** Used only when routing sees the new host's primary Step capability. */
export const deferRoute = (event: SendHook, held: SendHold): Effect.Effect<void> =>
  Effect.sync(() => { Object.assign(event, { defer: { ...held, reason: sendHoldMessage(held.reason, held.until) } }) })
