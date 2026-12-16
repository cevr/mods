// Worker admission over the pool RPC: modern hosts negotiate and persist a
// frozen launch estimate before the worker starts. An outage holds the launch;
// an absent pool remains optional. Older pools use quote-and-record until both
// hosts have upgraded. Binding the child enables completed-work learning.
import { Cause, Clock, DateTime, Effect, Layer, Option, Schema } from "effect"
import { Answered, FailedOpen, Pace, type PaceReply } from "../pace.ts"
import { PoolPace } from "../service.ts"

/**
 * The pool's `pace` method, as the plugin's RPC client calls it: of a start's
 * `model` by its bare id (`claude-fable-5-2`), the form the pool matches a
 * model's own window (`7d:Fable`) against, and from the session whose start
 * would wait, where the pool asks the owner about a reset.
 */
export type Ask = (input: { readonly providerID: string; readonly model?: string; readonly sessionID?: string; readonly force?: boolean }) => Effect.Effect<unknown, unknown>

/** The pool's `started` method. */
export type Tell = (input: { readonly providerID: string }) => Effect.Effect<unknown, unknown>

/** How long the pool has to answer. */
const TIMEOUT = "8 seconds"

/** The host's RPC failures that mean no plugin answers the method: the pool is not loaded. */
const ABSENT = new Set(["rpc.unavailable", "rpc.method_not_found"])

/** The longest cause the log keeps of a failure. */
const MAX_WHY = 200

const decode = Schema.decodeUnknownOption(Pace)
const absent = (cause: Cause.Cause<unknown>) => Option.exists(
  Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }))(Cause.squash(cause)),
  (failure) => ABSENT.has(failure.type),
)

/** The pool's `reserveLaunch`; `retry` marks the next try after an unanswered one (pool status.ts `LaunchRequest`), `force` an orchestrator's forced start. */
export type Reserve = (input: { readonly providerID: string; readonly model: string; readonly sessionID: string; readonly launchID: string; readonly retry?: boolean; readonly force?: boolean }) => Effect.Effect<unknown, unknown>
export type Bind = (input: { readonly launchID: string; readonly sessionID: string }) => Effect.Effect<unknown, unknown>
/** The pool's `forceRun` method: a forced start runs as `sessionID`. */
export type Force = (input: { readonly providerID: string; readonly sessionID: string; readonly force?: boolean }) => Effect.Effect<unknown, unknown>

/**
 * How long a reservation the pool does not answer in time holds its provider's starts. The next try is marked a retry
 * (`retry`), on which the pool passes a peer it found silent and has not heard since, however long ago: a silent peer
 * costs one wait, and the bound does not rest on this time nesting inside the pool's memory of the peer (a stalled loop
 * makes the try late). The pool's own constant is not imported: the pool depends on this package, not this one on it.
 */
export const UNANSWERED_RETRY_MS = 10_000
/** How long a reservation the pool failed or answered with no pace holds its start. */
export const FAILED_RETRY_MS = 60_000

/** Why the pool's launch agreement could not be had, until when the provider's starts are held on it, and how many were. */
interface Outage { readonly cause: string; readonly until: number; held: number; readonly unanswered: boolean }

/** A start's force as the pool's methods take it: the field only when forced, so an unforced question is as before. */
const forced = (force?: boolean) =>
  Option.match(Option.liftPredicate(force, (asked) => asked === true), { onNone: () => ({}), onSome: () => ({ force: true }) })

export const layer = (ask: Ask, tell: Tell, reserve = Option.none<Reserve>(), bind = Option.none<Bind>(), force = Option.none<Force>()) => {
  /**
   * The agreement each provider could not have, with its cause and its next try. A reservation the pool did not answer
   * in time holds the provider's starts at once until then (one wait for the lot, never one each behind the opener's
   * turnstile), and the first start after it asks again, as a retry. A failure or an answer that is no pace costs no
   * wait: each start asks, and is held with the cause. Logged once a cause (when it begins), and once when the pool
   * answers again, which ends it at once.
   */
  const outages = new Map<string, Outage>()
  /**
   * The starts (by call: a launch id less its last part, its try's time) held because the pool did not answer: each
   * one's next reservation is a retry, so the pool passes a peer it found silent, and no start waits on one twice.
   */
  const unanswered = new Set<string>()
  const heldOn = (providerID: string, cause: string, retryMs: number, unanswered: boolean) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const known = outages.get(providerID)
      const until = now + retryMs
      if (known?.cause !== cause) yield* Effect.logWarning(`orchestrate: ${providerID}: launch agreement is unavailable: ${cause}; its starts are held and it is asked again at ${DateTime.formatIso(DateTime.makeUnsafe(until))}`)
      outages.set(providerID, { cause, until, held: (known?.held ?? 0) + 1, unanswered })
      return heldReply(cause, until)
    })
  const answered = (providerID: string) =>
    Effect.suspend(() =>
      Option.match(Option.fromUndefinedOr(outages.get(providerID)), {
        onNone: () => Effect.void,
        onSome: (known) => {
          outages.delete(providerID)
          return Effect.logInfo(`orchestrate: ${providerID}: the pool answers launch agreements again (${known.held} starts were held on: ${known.cause})`)
        },
      }),
    )
  return Layer.succeed(PoolPace, {
    reserveLaunch: Effect.fn("PoolPace.reserveLaunch")(function* (providerID: string, model: string, sessionID: string, launchID: string, force?: boolean) {
      // A forced start asks with its force; its reservation waits and retries as any other (force passes no agreement).
      const input = { providerID, model: bareId(model), sessionID, launchID, ...forced(force) }
      // The orchestrator already obtained the legacy quote (or Codex's own
      // admission) before this call. Record that start once; do not ask a
      // different legacy authority again and change the selected fallback.
      const legacy = tell({ providerID }).pipe(
        Effect.timeoutOption(TIMEOUT), Effect.ignoreCause,
        Effect.as(FailedOpen.make({ why: "pool does not support negotiated launches; kept the prior admission" })),
      )
      if (Option.isNone(reserve)) return yield* legacy
      const now = yield* Clock.currentTimeMillis
      const outage = outages.get(providerID)
      const call = callOf(launchID)
      if (outage?.unanswered === true && now < outage.until) {
        outage.held += 1
        unanswered.add(call)
        return heldReply(outage.cause, outage.until)
      }
      return yield* reserve.value({ ...input, retry: unanswered.has(call) }).pipe(
        Effect.timeoutOption(RESERVE_TIMEOUT),
        Effect.flatMap((answer): Effect.Effect<PaceReply> => Option.match(answer, {
          onNone: () => Effect.andThen(Effect.sync(() => unanswered.add(call)), heldOn(providerID, `the pool did not answer in ${RESERVE_TIMEOUT}`, UNANSWERED_RETRY_MS, true)),
          onSome: (value) => Effect.andThen(Effect.sync(() => unanswered.delete(call)), Option.match(decode(value), {
            onNone: () => heldOn(providerID, "the pool's answer is not a pace", FAILED_RETRY_MS, false),
            onSome: (pace) => Effect.as(answered(providerID), Answered.make({ pace })),
          })),
        })),
        Effect.catchCause((cause): Effect.Effect<PaceReply> => { if (absent(cause)) return legacy; return heldOn(providerID, `the pool failed: ${whyOf(cause)}`, FAILED_RETRY_MS, false) }),
      )
    }),
    bindLaunch: (launchID, sessionID) => Option.match(bind, {
      onNone: () => Effect.void,
      onSome: (run) => run({ launchID, sessionID }).pipe(Effect.timeoutOption(TIMEOUT), Effect.asVoid, Effect.ignoreCause),
    }),
    forceRun: (providerID, child) => Option.match(force, {
      onNone: () => Effect.void,
      onSome: (run) => run({ providerID, sessionID: child }).pipe(
        Effect.timeoutOption(TIMEOUT), Effect.asVoid,
        Effect.catchCause((cause) => Effect.logWarning("orchestrate: the pool was not told of a forced run", cause)),
      ),
    }),
    // The provider is the pool's question only for a forced run: an unforced one ends on every pool.
    endForce: (child) => Option.match(force, {
      onNone: () => Effect.void,
      onSome: (run) => run({ providerID: "", sessionID: child, force: false }).pipe(
        Effect.timeoutOption(TIMEOUT), Effect.asVoid,
        Effect.catchCause((cause) => Effect.logWarning("orchestrate: the pool was not told a run is unforced", cause)),
      ),
    }),
    pace: Effect.fn("PoolPace.pace")(
      function* (providerID: string, model?: string, sessionID?: string, force?: boolean) {
        const id = model === undefined ? undefined : bareId(model)
        const answer = yield* ask({
          providerID,
          ...(id === undefined || id === "" ? {} : { model: id }),
          ...(sessionID === undefined ? {} : { sessionID }),
          ...forced(force),
        }).pipe(Effect.timeoutOption(TIMEOUT))
        if (answer._tag === "None") return FailedOpen.make({ why: `timeout: no answer in ${TIMEOUT}` })
        const pace = decode(answer.value)
        return pace._tag === "Some" ? Answered.make({ pace: pace.value }) : FailedOpen.make({ why: `undecodable: ${clip(JSON.stringify(answer.value) ?? String(answer.value))}` })
      },
      Effect.catchCause((cause) => Effect.succeed(FailedOpen.make({ why: whyOf(cause) }))),
    ),
    started: Effect.fn("PoolPace.started")(
      function* (providerID: string) {
        yield* tell({ providerID }).pipe(Effect.timeoutOption(TIMEOUT))
      },
      Effect.catchCause((cause) => Effect.logWarning("orchestrate: the pool was not told of a start", cause)),
    ),
  })
}

/** A start's call, the same on each of its tries: its launch id less its last part (the try's time, orchestrate model.ts `negotiate`). */
const callOf = (launchID: string) => launchID.slice(0, Math.max(0, launchID.lastIndexOf("/"))) || launchID

/** How long the pool has to answer a launch reservation: it may wait on a silent peer's lease answer (10 s) first. */
const RESERVE_TIMEOUT = "25 seconds"

/** A start held because the launch agreement could not be had: why, and its next try. */
const heldReply = (cause: string, retryAt: number): PaceReply =>
  Answered.make({ pace: { ok: false, measured: true, reason: `launch agreement is unavailable: ${cause}; no worker was started`, retryAt } })

/** A model's bare id: `anthropic/claude-fable-5-2#high` → `claude-fable-5-2`. */
const bareId = (model: string) => model.slice(model.indexOf("/") + 1).split("#")[0]!

/** Why an ask failed, in a few words: no pool, the host's RPC failure, or the error's message. */
const whyOf = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return "interrupted"
  const error = Cause.squash(cause)
  const defect = cause.reasons.some((reason) => reason._tag === "Die") ? "defect: " : "error: "
  if (typeof error === "object" && error !== null && "type" in error && typeof error.type === "string") {
    const message = "message" in error && typeof error.message === "string" ? error.message : ""
    return clip(ABSENT.has(error.type) ? `no pool: ${error.type}${message ? ` (${message})` : ""}` : `error: ${error.type}${message ? `: ${message}` : ""}`)
  }
  return clip(defect + (error instanceof Error ? error.message : typeof error === "string" ? error : String(error)))
}

const clip = (text: string) => (text.length > MAX_WHY ? `${text.slice(0, MAX_WHY - 1)}…` : text)
