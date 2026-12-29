// Whether what a restart lost is still waited on. The host decides whose work is open and says so of a session
// (`session.awaited`, read by opencode/awaited.ts); the one thing added here is whether a root's loss belongs to its
// newest task, by when the lost call started, as the fork judges a command its restart killed
// (packages/core/src/session/execution/restart-wake.ts `isAwaited`). Three of that rule's facts have no place here: a
// cancelled call is told by no letter, a detached one is handed to the host, whose notice tells it, and what this tells
// all ran on past its turn, as the rule's background commands do. A shell such a cell waited on is a foreground call to
// the host, which wakes no root for it: the cell's letter does, and the host's notice goes with it.
import { Option, Schema } from "effect"
import { CommandState } from "./handle.ts"

/** What the host says of a session. */
export const Standing = Schema.Struct({
  /** A root, or a subagent that owes its parent a report, or one that has given it. */
  owner: Schema.Literals(["root", "owing", "reported"]),
  /** When the session's newest user message was delivered; absent if it has none. */
  askedAt: Schema.optional(Schema.Number),
  /** A turn of it runs, or the restart cut one, which the host resumes: a letter joins that turn. */
  claimed: Schema.Boolean,
  /** The shells whose end the host tells in a notice the session has not read, each from when the host sent it. */
  notices: Schema.optional(Schema.Array(Schema.String)),
  /** What each of those notices says of its command, and whether a later one will tell its end; absent on a host that types neither. */
  commands: Schema.optional(Schema.Array(Schema.Struct({ shellID: Schema.String, state: CommandState, endFollows: Schema.Boolean }))),
})
export type Standing = typeof Standing.Type

/** Whether work still waits on a call the restart lost, so its letter starts a turn; else its session's next turn tells it. */
export const isAwaited = (standing: Standing, lost: { readonly startedAt?: number }) => {
  if (standing.claimed || standing.owner === "owing") return true
  if (standing.owner === "reported") return false
  // Of one whose age, or whose session's newest task, is not known, nothing says that nobody waits.
  const earlier = Option.zipWith(Option.fromUndefinedOr(lost.startedAt), Option.fromUndefinedOr(standing.askedAt), (startedAt, askedAt) => startedAt < askedAt)
  return !Option.contains(earlier, true)
}
