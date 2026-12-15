// The session a review belongs to, through OpenCode's plugin context: who it
// is (a root or a subagent, and its directory) and its inbox. `layer` works on
// a plain view of the host, so the tests run it over a stand-in;
// `fromContext` takes the view from the plugin context.
//
// Where each fact comes from, in the fork:
// - who: `ctx.session.get` names a child's `parentID` and the session's
//   `location.directory`; it fails with `Session.NotFoundError` for none.
// - delivery: `ctx.session.synthetic` admits a synthetic inbox item under the
//   given `id`, reconciled by id (first admission wins), so a letter sent
//   again after an uncertain answer adds nothing; `resume: true` wakes an idle
//   session and a running one reads it at its next step. The questions mod's
//   courier is the precedent (mods/questions/opencode/courier.ts).
import type { Plugin } from "@opencode/plugin/effect"
import type { SessionID as HostSessionID } from "@opencode/schema/session-id"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Clock, Effect, Layer, Option, Predicate, Ref, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import type { Letter } from "../review.ts"
import { DeliveryRefused, Session, SessionUnreadable } from "../service.ts"

/** A synthetic message, as the host's `session.synthetic` takes it. */
export interface Synthetic {
  readonly sessionID: string
  readonly id: string
  readonly text: string
  readonly description: string
  /** The letter's, marked `background`: the host picks its delivery (a root's turn's end, a subagent's next step). */
  readonly metadata: Letter["metadata"] & { readonly background?: boolean }
  readonly delivery?: "steer" | "queue"
  readonly resume: boolean
}

/** What the host says of a session: its parent, when it has one, where it runs, and when it was archived, while it is. */
export interface Found {
  readonly parentID?: string
  readonly location: { readonly directory: string }
  readonly time: { readonly archived?: unknown }
}

/** Whether the host says the session is archived (`Session.Info.time.archived`, packages/schema/src/session.ts). */
export const isArchived = (found: Found) => Option.isSome(Option.fromUndefinedOr(found.time.archived))

/** The host's failure as a refusal: a missing session is deleted, anything else goes again. */
const refusedBy = (sessionID: string) => (cause: unknown) =>
  Option.match(Option.liftPredicate(cause, notFound), {
    onSome: () => new DeliveryRefused({ sessionID, message: "no such session", fate: "deleted" }),
    onNone: () => new DeliveryRefused({ sessionID, message: messageOf(cause), fate: "later" }),
  })

export interface Host {
  readonly get: (sessionID: string) => Effect.Effect<Found, unknown>
  readonly synthetic: (input: Synthetic) => Effect.Effect<unknown, unknown>
}

/** Whether the host's failure says it has no such session. */
export const notFound = (cause: unknown): boolean => Predicate.isTagged(cause, "Session.NotFoundError")

const messageOf = (cause: unknown): string =>
  Option.match(Option.liftPredicate(cause, Predicate.hasProperty("message")), {
    onSome: (found) => String(found.message),
    onNone: () => String(cause),
  })

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

/**
 * A message id in the host's format (packages/schema/src/identifier.ts `create`): `msg_`, twelve hex digits of
 * `timestamp * 0x1000 + counter`, then fourteen base62 characters. The prefix is for host ordering, not identity:
 * another copy, restart or wall clock step can repeat it. The suffix draws fresh secure bytes, like the host does.
 */
export const minter = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom
  const last = yield* Ref.make({ at: 0, counter: 0 })
  return Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis
    const next = yield* Ref.updateAndGet(last, (seen) => Option.match(Option.liftPredicate(seen, (value) => value.at === at), { onSome: (value) => ({ at, counter: value.counter + 1 }), onNone: () => ({ at, counter: 1 }) }))
    const value = BigInt(at) * 0x1000n + BigInt(next.counter)
    const time = Array.from({ length: 6 }, (_, index) => Number((value >> BigInt(40 - 8 * index)) & 0xffn).toString(16).padStart(2, "0")).join("")
    const bytes = yield* random.randomBytes(14)
    return `msg_${time}${Array.from(bytes, (byte) => BASE62.charAt(byte % 62)).join("")}`
  })
})

export const layer = (host: Host) =>
  Layer.effect(
    Session,
    Effect.map(minter, (mint) =>
    Session.of({
      origin: (sessionID) =>
        host.get(sessionID).pipe(
          Effect.map((found) => Option.some({ parentID: Option.fromNullishOr(found.parentID), directory: found.location.directory })),
          Effect.catch((cause) =>
            Option.match(Option.liftPredicate(cause, notFound), {
              onSome: () => Effect.succeed(Option.none()),
              onNone: () => Effect.fail(new SessionUnreadable({ message: messageOf(cause) })),
            }),
          ),
        ),
      newDelivery: mint,
      deliver: (sessionID, delivery, letter: Letter) =>
        host.get(sessionID).pipe(
          Effect.mapError(refusedBy(sessionID)),
          // An archived session ends without delivery: its owner ended it. Checked here, before the admit, because the
          // fork's admit (`session.synthetic`, packages/core/src/session/synthetic.ts) checks only that it exists.
          Effect.filterOrFail(
            (found) => !isArchived(found),
            () => new DeliveryRefused({ sessionID, message: "the session is archived", fate: "archived" }),
          ),
          Effect.andThen(
            host.synthetic({ sessionID, id: delivery, text: letter.text, description: letter.description, metadata: { ...letter.metadata, background: true }, resume: true }).pipe(Effect.mapError(refusedBy(sessionID))),
          ),
          Effect.asVoid,
        ),
    })),
  )

/** The host's ids, branded here as the host brands them (@opencode/schema session-id, session-message). */
const SessionIDBrand = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const MessageIDBrand = Schema.String.check(Schema.isStartingWith("msg_")).pipe(Schema.brand("Session.Message.ID"))
const sessionIDOf = (id: string): HostSessionID => SessionIDBrand.make(id)
const messageIDOf = (id: string): SessionMessage.ID => MessageIDBrand.make(id)

/** The host's sessions through the plugin context. */
export const fromContext = (ctx: Plugin.Context) =>
  layer({
    get: (sessionID) => ctx.session.get({ sessionID: sessionIDOf(sessionID) }),
    synthetic: (input) => ctx.session.synthetic({ ...input, metadata: { ...input.metadata }, sessionID: sessionIDOf(input.sessionID), id: messageIDOf(input.id) }),
  })
