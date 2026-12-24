// What each session has in its inbox unread, by the host's events: read by the hold of a waiting subagent (held.ts) and
// by the letter that joins a turn as it starts (registry.ts `began`).
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Schema, Stream } from "effect"
import { SHELL } from "../ends.ts"

/** The host's source of the notice that a child waits (its `SessionInbox.HELD_SOURCE`; mods/subagents/child-wake.ts). */
export const WAITING = "subagent-waiting"
/** An input, as much as this reads: the host's held notice is no input a turn starts on. */
const isNotice = Schema.is(Schema.Struct({ payload: Schema.Struct({ metadata: Schema.Struct({ source: Schema.Literal(WAITING) }) }) }))

/** The host's notice of a shell's end. */
const isShellNotice = Schema.is(Schema.Struct({ payload: Schema.Struct({ metadata: Schema.Struct({ source: Schema.Literal(SHELL), shellID: Schema.String }) }) }))
/** The shells kept as noticed: the newest this many. */
const NOTICED_KEPT = 200

export type Delivery = "steer" | "queue"

/** The inboxes, not yet fed (`install`). */
export const make = () => {
  const unread = new Map<string, Map<string, Delivery>>()
  const listeners: Array<(session: string) => Effect.Effect<void>> = []
  return {
    /** The shells whose end the host's notice brought to an inbox, oldest first. */
    noticed: new Set<string>(),
    listeners,
    unread,
    /** Whether the session has input it has not read. */
    has: (session: string) => unread.has(session),
    /** Whether all its unread input waits in the queue, whose head starts the next turn alone. */
    queued: (session: string) => {
      return Option.exists(Option.fromUndefinedOr(unread.get(session)), (inbox) => [...inbox.values()].every((each) => each === "queue"))
    },
  }
}
export type Inboxes = ReturnType<typeof make>

export const install = (ctx: Plugin.Context, inboxes: Inboxes) =>
  Effect.forkScoped(
    ctx.event.subscribe({ types: ["session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled", "session.inbox.delivery.changed", "session.deleted"] }).pipe(
      Stream.runForEach((event) =>
        Effect.suspend(() => {
          const session = event.data.sessionID
          if (event.type === "session.deleted") {
            inboxes.unread.delete(session)
            return Effect.void
          }
          const inbox = inboxes.unread.get(session) ?? new Map<string, Delivery>()
          if (event.type === "session.inbox.delivery.changed") {
            if (inbox.has(event.data.inboxID)) inbox.set(event.data.inboxID, event.data.delivery)
            return Effect.void
          }
          if (event.type !== "session.inbox.enqueued") {
            inbox.delete(event.data.inboxID)
            if (inbox.size === 0) inboxes.unread.delete(session)
            return Effect.void
          }
          if (isShellNotice(event.data.item)) {
            inboxes.noticed.add(event.data.item.payload.metadata.shellID)
            for (const oldest of [...inboxes.noticed].slice(0, -NOTICED_KEPT)) inboxes.noticed.delete(oldest)
          }
          if (isNotice(event.data.item)) return Effect.void
          inboxes.unread.set(session, inbox.set(event.data.inboxID, event.data.item.delivery))
          return Effect.forEach(inboxes.listeners, (heard) => heard(session), { discard: true })
        }),
      ),
      Effect.ignoreCause,
    ),
    { startImmediately: true },
  )
