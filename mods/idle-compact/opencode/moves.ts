// The pool's word on a session's next request, through the host: the pool's
// `move` method (`@dotfiles/opencode-pool/status` MoveQuery, MoveAnswer),
// which the composition root asks over the host's RPC. A host without the
// pool, or a call that fails, answers none: the session goes as it would, so
// a pool that cannot answer never holds a turn back or compacts one.
import { Effect, Layer, Option } from "effect"
import type { Move } from "../idle.ts"
import { type MoveQuestion, Moves } from "../service.ts"

/** `Moves` over `ask`, the pool's `move` method as the root reaches it; its failure is no move. */
export const layer = (ask: (question: MoveQuestion) => Effect.Effect<Option.Option<Move>, unknown>) =>
  Layer.succeed(
    Moves,
    Moves.of({
      quote: (question) => {
        const unanswered = (cause: unknown) =>
          Effect.logDebug("idle-compact: the pool did not say where the session goes").pipe(
            Effect.annotateLogs({ sessionID: question.sessionID, cause: String(cause) }),
            Effect.as(Option.none<Move>()),
          )
        return ask(question).pipe(Effect.catch(unanswered), Effect.catchDefect(unanswered))
      },
    }),
  )

/** No pool: every session stays where it is. */
export const none = layer(() => Effect.succeed(Option.none()))
