// Which of some sessions are this location's. The retention index asks it of every session that ever wrote to the
// record or started a unit's step, at each change and every few minutes; a session's place changes only by its own
// events (`session.created`, `session.moved`, `session.deleted`), so each is read once and kept until one of those
// names it. The host's sessions are never listed for it: a location holds thousands, of which a few are asked about.
import { Effect, Schema } from "effect"

const isNotFound = Schema.is(Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") }))

export interface SessionsHere<E> {
  /** Those of `sessions` in this location; fails when the host cannot say, and keeps nothing of that session. */
  readonly among: (sessions: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>, E>
  /** `session` was made, moved or deleted. */
  readonly changed: (session: string) => void
}

/** Over `directoryOf`, the host's read of one session's directory, which fails `Session.NotFoundError` for one it does not have. */
export const make = <E>(here: string, directoryOf: (session: string) => Effect.Effect<string, E>): SessionsHere<E> => {
  const kept = new Map<string, boolean>()
  let changes = 0
  const isHere = (session: string) =>
    Effect.suspend(() => {
      const held = kept.get(session)
      if (held !== undefined) return Effect.succeed(held)
      const before = changes
      return directoryOf(session).pipe(
        Effect.map((directory) => directory === here),
        Effect.catchIf(isNotFound, () => Effect.succeed(false)),
        // One that changed while it was read is read again at the next ask.
        Effect.tap((answer) => Effect.sync(() => void (before === changes && kept.set(session, answer)))),
      )
    })
  return {
    among: (sessions) => Effect.map(Effect.filter(sessions, isHere, { concurrency: 4 }), (found) => new Set(found)),
    changed: (session) => {
      changes++
      kept.delete(session)
    },
  }
}
