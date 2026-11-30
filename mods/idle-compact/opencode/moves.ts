// The pool's word on a session's next request, through the host: the pool's
// `move` method (`@dotfiles/opencode-pool/status` MoveQuery, MoveAnswer),
// which the composition root asks over the host's RPC. A host without the
// pool, or a call that fails, answers none: the session goes as it would, so
// a pool that cannot answer never holds a turn back or compacts one. A host
// that says it has no such method has no pool: it is not asked again.
import { Effect, Layer, Option, Predicate, Ref } from "effect"
import type { Move } from "../idle.ts"
import { type MoveQuestion, Moves } from "../service.ts"

/** The host's RPC failures that mean the method is not there (no pool loaded), not that this call failed. */
const ABSENT = new Set(["rpc.method_not_found", "rpc.unavailable"])
const absent = (cause: unknown) =>
  Predicate.hasProperty(cause, "type") && Predicate.isString(cause.type) && ABSENT.has(cause.type)

/** `Moves` over `ask`, the pool's `move` method as the root reaches it; its failure is no move. */
export const layer = (ask: (question: MoveQuestion) => Effect.Effect<Option.Option<Move>, unknown>) =>
  Layer.effect(
    Moves,
    Effect.gen(function* () {
      const gone = yield* Ref.make(false)
      return Moves.of({
        quote: (question) => {
          const unanswered = (cause: unknown) =>
            Ref.set(gone, absent(cause)).pipe(
              Effect.andThen(Effect.logDebug("idle-compact: the pool did not say where the session goes")),
              Effect.annotateLogs({ sessionID: question.sessionID, cause: String(cause) }),
              Effect.as(Option.none<Move>()),
            )
          return Ref.get(gone).pipe(
            Effect.flatMap((none) =>
              Option.match(Option.liftPredicate(question, () => !none), {
                onNone: () => Effect.succeed(Option.none<Move>()),
                onSome: (asked) => ask(asked).pipe(Effect.catch(unanswered), Effect.catchDefect(unanswered)),
              }),
            ),
          )
        },
      })
    }),
  )

/** No pool: every session stays where it is. */
export const none = layer(() => Effect.succeed(Option.none()))
