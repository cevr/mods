// The contracts the questions need from outside: somewhere to keep each
// session's sheet, and a way to hand an answer to a session. What every
// implementation owes is in laws.ts.
import { Context, type Effect, type Option, Schema } from "effect"
import type { Sheet } from "./question.ts"
import type { Letter } from "./reply.ts"

/** A session's stored sheet exists but could not be read. */
export class QuestionsUnreadable extends Schema.TaggedError<QuestionsUnreadable>()("QuestionsUnreadable", { message: Schema.String }) {}

/** The host would not take the answer into the session; `gone` when the session no longer exists. */
export class DeliveryRefused extends Schema.TaggedError<DeliveryRefused>()("DeliveryRefused", {
  sessionID: Schema.String,
  message: Schema.String,
  gone: Schema.Boolean,
}) {}

/**
 * Each session's sheet, keyed by its session id. A session with none reads as
 * `EMPTY` (no `rev`); a stored one reads with its `rev` (0 for one stored before
 * revs). `writeIf` replaces it whole, but only if it is still at the `rev` it was
 * read at (none: still none stored), in one atomic step of the store, and
 * stores it at the next rev; whether it wrote. So of two writers that read one
 * sheet, one wins and the other reads again. `remove` forgets it, and removing
 * none is no failure; `sessions` lists the sessions that have one, so the answers
 * a restart left unsent can be found.
 */
export class QuestionStore extends Context.Service<
  QuestionStore,
  {
    readonly read: (sessionID: string) => Effect.Effect<Sheet, QuestionsUnreadable>
    readonly writeIf: (sessionID: string, sheet: Sheet, rev: Option.Option<number>) => Effect.Effect<boolean>
    /** Unconditionally replace a session's stored sheet and sidecar (the way out when `read` fails `QuestionsUnreadable`). */
    readonly replace: (sessionID: string, sheet: Sheet) => Effect.Effect<void>
    readonly remove: (sessionID: string) => Effect.Effect<void>
    readonly sessions: Effect.Effect<ReadonlyArray<string>>
    /** Every session's sheet that reads. Asked often: a store answers it from memory while no sheet is written. */
    readonly sheets: Effect.Effect<ReadonlyArray<readonly [string, Sheet]>>
  }
>()("dotfiles-opencode/questions/QuestionStore") {}

/**
 * The way into a session.
 * - `newDelivery`: an id for one answer's message, minted before it is sent.
 *   Ids are distinct, and later ones sort after earlier ones.
 * - `deliver`: the letter into the session as a message under that id: a steer
 *   a running session reads at its next step, and an idle one wakes to read.
 *   Delivering an id twice puts one message in the session. A session that
 *   does not exist refuses with `gone`.
 * - `notify`: the same, but an idle session is not woken: it reads the
 *   message at its next turn. For a notice the session only needs to know.
 */
export class Courier extends Context.Service<
  Courier,
  {
    readonly newDelivery: Effect.Effect<string>
    readonly deliver: (sessionID: string, delivery: string, letter: Letter) => Effect.Effect<void, DeliveryRefused>
    readonly notify: (sessionID: string, delivery: string, letter: Letter) => Effect.Effect<void, DeliveryRefused>
  }
>()("dotfiles-opencode/questions/Courier") {}

/** A session as the questions name it and find its parent. */
export interface SessionInfo {
  readonly id: string
  /** The session that started it, for a subagent. */
  readonly parentID?: string | undefined
  /** A subagent's title is the description it was started with. */
  readonly title?: string | undefined
  readonly agent?: string | undefined
  /** Whether it is archived: its run is over, so nobody answers a question put to it. */
  readonly archived?: boolean
  /** Whether its turn runs now (`time.busy` later than `time.idle`); none when the host did not say. */
  readonly running?: boolean
}

/** Who a session is and who started it; a session the host does not have is undefined. */
export class Family extends Context.Service<Family, { readonly info: (sessionID: string) => Effect.Effect<SessionInfo | undefined> }>()(
  "dotfiles-opencode/questions/Family",
) {}

/** Word that a session's questions changed, so whatever shows them reads again. */
export class Changes extends Context.Service<Changes, { readonly changed: (sessionID: string) => Effect.Effect<void> }>()(
  "dotfiles-opencode/questions/Changes",
) {}

/** A thing that waits on an owner question: an open queue item's ask or an open commitment deferred on it. */
export interface Named {
  /** What waits, as the owner reads it: `queue <session>/<item>` or `commitment <id>`. */
  readonly thing: string
  /** The question it names, by its ref: `<asking session>:<id>`. */
  readonly ask: string
}

/** A source of what waits on the questions did not answer within READ_BOUND, or failed: which, and why. */
export class WaitsUnread extends Schema.TaggedError<WaitsUnread>()("WaitsUnread", { source: Schema.String, message: Schema.String }) {}

/** The one bound the reads of every source share: past it, a source has not answered. */
export const READ_BOUND = "3 seconds"

/**
 * What waits on the owner's questions: the open queue items and open commitments that name one, read now from the
 * queues of `sessionIDs` and the commitment record. A source this host does not run names nothing; one that does
 * not answer within READ_BOUND fails, naming it: a close then holds every question owed, and the due pass asks nothing.
 */
export class Waits extends Context.Service<Waits, { readonly named: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Named>, WaitsUnread> }>()(
  "dotfiles-opencode/questions/Waits",
) {}
