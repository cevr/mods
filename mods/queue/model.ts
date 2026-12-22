// The queue's handlers: change a session's queue through the Queue aggregate
// and store the list it leads to with the next revision; read it; forget it;
// and send the owner's answer to an item to the session, recording that it
// went. Changes are serialized, so two calls at once (a cell's Promise.all)
// each see the other's result.
import { Array as Arr, Clock, Context, DateTime, Effect, Layer, Option, type Schema, Semaphore } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { DigestLog } from "@dotfiles/opencode-digest/event"
import { letterOf, noticeOf } from "./answer.ts"
import { changesOf } from "./digest.ts"
import { AnswerItem, type Command, commandOf, type Difference, differenceOf, EMPTY, namedOf, Queue, type QueueInput, type Rejection, sameTouches, type Snapshot, touchedOf } from "./queue.ts"
import { QueueHost, QueueStore, type NoteRefused, type QueueUnreadable, type QueueUnwritable } from "./service.ts"

/** The queue after a call, and how it differs from the queue the call found. */
export interface Changed {
  readonly snapshot: Snapshot
  readonly difference: Difference
}

export class QueueModel extends Context.Service<
  QueueModel,
  {
    /** Apply the tool's input to `sessionID`'s queue; the queue as it now stands, and what this call changed in it. */
    readonly change: (sessionID: string, input: QueueInput) => Effect.Effect<Changed, Rejection | QueueUnreadable | QueueUnwritable>
    /**
     * Send the owner's `answer` to item `id` of `sessionID`'s queue as one
     * message that wakes the session, then record on the item that it went;
     * nothing else of the item changes. An item the queue does not hold, or a
     * blank answer, sends nothing.
     */
    readonly answer: (sessionID: string, id: string, answer: string) => Effect.Effect<Snapshot, Rejection | QueueUnreadable | QueueUnwritable | NoteRefused>
    /** The queue as the RPC answers it: its revision and items, without the touch times. */
    readonly get: (sessionID: string) => Effect.Effect<Snapshot, QueueUnreadable>
    readonly forget: (sessionID: string) => Effect.Effect<void, QueueUnwritable>
  }
>()("dotfiles-opencode/queue/QueueModel") {}

export const layer = Layer.effect(
  QueueModel,
  Effect.gen(function* () {
    const store = yield* QueueStore
    const host = yield* QueueHost
    const digest = yield* DigestLog
    const lock = yield* Semaphore.make(1)
    /** Decide `command` on the stored queue, run `deliver` with the list it leads to, then store that list; the queue before and after. */
    const apply = <E>(sessionID: string, command: Command, deliver: (items: Snapshot["items"], revision: number, now: number) => Effect.Effect<void, E>) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          // A whole new list needs nothing of the old one but its done stamps, so an unreadable store does not block it.
          const stored = store.read(sessionID)
          const current = yield* (command._tag === "SetQueue" ? stored.pipe(Effect.orElseSucceed(() => EMPTY)) : stored)
          const now = yield* Clock.currentTimeMillis
          const events = yield* Queue.decide({ items: current.items }, command, now)
          const items = fold(Queue, events, { items: current.items }).items
          const revision = Arr.match(events, { onEmpty: () => current.revision, onNonEmpty: () => current.revision + 1 })
          yield* deliver(items, revision, now)
          // A patch that restates an item marks it checked, though the list stays as it was.
          const touched = touchedOf(current, items, namedOf(command), now)
          if (events.length === 0 && sameTouches(current, touched)) return { before: current, after: current }
          // What the change answers is what the store holds now, never the list beside it: the tool's record is made of it.
          const next = yield* store.write(sessionID, { revision, items, touched })
          // One digest line per item written or removed; the digest never fails or holds up the change.
          yield* Effect.forEach(changesOf(sessionID, current.items, items, now), digest.append, { discard: true })
          return { before: current, after: next }
        }),
      )
    return {
      change: Effect.fn("QueueModel.change")(function* (sessionID: string, input: QueueInput) {
        const command = yield* commandOf(input)
        const { before, after } = yield* apply(sessionID, command, () => Effect.void)
        return { snapshot: after, difference: differenceOf(before.items, after.items) }
      }),
      // The message goes before the record: an answer recorded but never sent would show as answered to nobody.
      answer: Effect.fn("QueueModel.answer")(function* (sessionID: string, id: string, answer: string) {
        // The aggregate refused an unknown item or a blank answer before this runs; the answer is sent as it records it.
        return yield* apply(sessionID, AnswerItem.make({ id, answer }), (items, revision, now) =>
          Effect.forEach(
            Arr.flatMap(items, (item) =>
              Option.toArray(Option.map(Option.filter(Option.fromNullishOr(item.answered), () => item.id === id), (answered) => ({ item, answer: answered.answer }))),
            ),
            (sent) => {
              const record: Schema.Json = {
                v: 1,
                t: "queue.answer",
                callID: `queue.answer:${sessionID}:${sent.item.id}:${revision}`,
                sessionID,
                rev: revision,
                id: sent.item.id,
                answer: sent.answer,
                at: DateTime.formatIso(DateTime.makeUnsafe(now)),
              }
              return host.note(sessionID, letterOf(sent.item, sent.answer), noticeOf(sent.item), true, "answer", record)
            },
            { discard: true },
          ),
        ).pipe(Effect.map(({ after }) => after))
      }),
      get: (sessionID) => store.read(sessionID).pipe(Effect.map(({ revision, items }) => ({ revision, items }))),
      forget: (sessionID) => store.remove(sessionID),
    }
  }),
)
