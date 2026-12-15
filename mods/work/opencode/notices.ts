// Notices over OpenCode's `session.synthetic`: a background result, read when a
// running root's turn ends or at a running subagent's next step, whose description the TUI draws as a `◈`
// notice row; `resume` wakes an idle session. A session that cannot take it
// is logged and skipped, as the land it reports on is already done.
import { Cause, Effect, Layer } from "effect"
import { Notices } from "../service.ts"

/** What a notice asks of the host's `session.synthetic`. */
export interface Synthetic {
  readonly sessionID: string
  readonly text: string
  readonly description: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly delivery?: "steer" | "queue"
  readonly resume: true
}

export const layer = (synthetic: (input: Synthetic) => Effect.Effect<unknown, unknown>) =>
  Layer.succeed(
    Notices,
    Notices.of({
      wake: (sessionID, notice) =>
        Effect.suspend(() =>
          synthetic({ sessionID, text: notice.text, description: notice.description, metadata: { rift: "land", background: true }, resume: true }),
        ).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) => Effect.logWarning(`work: could not wake ${sessionID}`, Cause.squash(cause))),
          Effect.withSpan("Notices.wake"),
        ),
    }),
  )
