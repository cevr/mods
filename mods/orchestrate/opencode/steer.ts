// The nudge over OpenCode's `session.synthetic`: a steered synthetic message
// whose text the root reads and whose description the TUI draws as a `◈`
// notice row, both the one line. It carries `MARK` in its metadata, so its
// arrival in the inbox is told apart from new input; and it wakes the root,
// which has gone idle.
import { Array as Arr, Cause, Clock, Duration, Effect, FiberMap, Layer, Ref, Semaphore } from "effect"
import { MARK } from "../idle.ts"
import { currentPlace, type Place, rest } from "@dotfiles/decider/sabbath"
import { NudgeRefused, Remind, Steer, Tell } from "../service.ts"
import { DRIFT_MARK } from "../skill-drift.ts"

/** What the nudge asks of the host's `session.synthetic`. */
export interface Synthetic {
  readonly sessionID: string
  readonly text: string
  readonly description: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly delivery: "steer"
  /** False puts it in the context without starting a turn. */
  readonly resume: boolean
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : String(cause))

/**
 * The skill-drift note over the same `session.synthetic`: a steered message
 * marked `DRIFT_MARK`, its description the notice row. It is new input, so
 * it ends the root's idle period like any other message.
 */
export const tellLayer = (synthetic: (input: Synthetic) => Effect.Effect<unknown, unknown>) =>
  Layer.succeed(Tell, {
    tell: (sessionID, note) =>
      Effect.suspend(() =>
        synthetic({ sessionID, text: note.text, description: note.description, metadata: { [DRIFT_MARK]: true }, delivery: "steer", resume: true }),
      ).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.fail(new NudgeRefused({ message: messageOf(Cause.squash(cause)) }))),
        Effect.withSpan("Tell.tell"),
      ),
  })

export const layer = (synthetic: (input: Synthetic) => Effect.Effect<unknown, unknown>) =>
  Layer.succeed(Steer, {
    nudge: (sessionID, line) =>
      Effect.suspend(() => synthetic({ sessionID, text: line, description: line, metadata: { [MARK]: true }, delivery: "steer", resume: true })).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.fail(new NudgeRefused({ message: messageOf(Cause.squash(cause)) }))),
        Effect.withSpan("Steer.nudge"),
      ),
  })

/** The brief's metadata key: its arrival is not new input to an idle root. */
export const BRIEF_MARK = "dotfiles-opencode.orchestrate.brief"

/** How long after the Sabbath's rest ends the briefs kept over it are sent. */
export const RELEASE_AFTER_MS = 60_000

/**
 * The brief a root gets after its compaction (model.ts `Machines`), over the
 * same `session.synthetic`: steered, marked `BRIEF_MARK`, and with `resume:
 * false`, so it rides on the root's next request and never starts a turn.
 * Over the Sabbath's rest (sabbath.ts) no brief is injected: each session's
 * briefs are kept and go as one coalesced inject a minute after the rest ends.
 */
export const remindLayer = (synthetic: (input: Synthetic) => Effect.Effect<unknown, unknown>, place?: Place) =>
  Layer.effect(
    Remind,
    Effect.gen(function* () {
      const held = yield* Ref.make(new Map<string, ReadonlyArray<{ readonly text: string; readonly description: string }>>())
      const timers = yield* FiberMap.make<string>()
      const lock = yield* Semaphore.make(1)

      const joined = (notes: ReadonlyArray<{ readonly text: string; readonly description: string }>, pick: (note: { readonly text: string; readonly description: string }) => string, separator: string): string =>
        Arr.match(notes, {
          onEmpty: () => "",
          onNonEmpty: (all) => {
            if (all.length === 1) return pick(all[0])
            return all.map(pick).join(separator)
          },
        })

      const inject = (sessionID: string, notes: ReadonlyArray<{ readonly text: string; readonly description: string }>) =>
        synthetic({
          sessionID,
          text: joined(notes, (note) => note.text, "\n\n"),
          description: joined(notes, (note) => note.description, " · "),
          metadata: { [BRIEF_MARK]: true },
          delivery: "steer",
          resume: false,
        })

      const release = (sessionID: string) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const notes = (yield* Ref.get(held)).get(sessionID)
            if (!notes || notes.length === 0) return
            yield* Ref.update(held, (before) => {
              const after = new Map(before)
              after.delete(sessionID)
              return after
            })
            yield* inject(sessionID, notes).pipe(
              Effect.asVoid,
              Effect.catchCause((cause) => Effect.logWarning("orchestrate: a brief kept over the Sabbath did not reach the root", { sessionID, message: messageOf(Cause.squash(cause)) })),
            )
          }),
        )

      const arm = (sessionID: string, releaseAt: number) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if (releaseAt <= now) return
          yield* FiberMap.run(timers, sessionID, Effect.sleep(Duration.millis(releaseAt - now)).pipe(Effect.andThen(release(sessionID))), { onlyIfMissing: true }).pipe(Effect.asVoid)
        })

      return Remind.of({
        remind: Effect.fn("Remind.remind")(function* (sessionID: string, note: { readonly text: string; readonly description: string }) {
          const now = yield* Clock.currentTimeMillis
          const span = rest(now, place ?? currentPlace())
          if (span.on) {
            const releaseAt = span.end + RELEASE_AFTER_MS
            yield* Ref.update(held, (before) => new Map(before).set(sessionID, [...(before.get(sessionID) ?? []), note]))
            yield* arm(sessionID, releaseAt)
            return
          }
          yield* synthetic({ sessionID, text: note.text, description: note.description, metadata: { [BRIEF_MARK]: true }, delivery: "steer", resume: false }).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) => Effect.fail(new NudgeRefused({ message: messageOf(Cause.squash(cause)) }))),
          )
        }),
      })
    }),
  )
