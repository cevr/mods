// What Leaf reviews need from outside, each with its failures: the records in
// the plugin's storage, the session (who asked, its inbox), the private spool
// the reviewed bytes, the launch and Leaf's result sit in, the sources a review
// is captured from, the Leaf binary, and the command a person runs to open a
// review by hand.
import { Context, type Effect, type Option, Schema, type Stream } from "effect"
import type { CallKey, CallRecord, Epoch, Generation, Kind, Letter, Review, ReviewId, SeriesHead } from "./review.ts"

/** A stored value and the revision a conditional write must name. */
export interface Stored<A> {
  readonly value: A
  readonly rev: number
}

export class StoreUnreadable extends Schema.TaggedError<StoreUnreadable>()("StoreUnreadable", { message: Schema.String }) {}

export class ReviewStore extends Context.Service<
  ReviewStore,
  {
    readonly read: (id: ReviewId) => Effect.Effect<Option.Option<Stored<Review>>, StoreUnreadable>
    /** Writes `review` only when the stored revision is `rev` (none: only when there is no record). */
    readonly write: (review: Review, rev: Option.Option<number>) => Effect.Effect<boolean>
    readonly head: (series: ReviewId) => Effect.Effect<Option.Option<Stored<SeriesHead>>, StoreUnreadable>
    /** Writes series `series`' head only when its stored revision is `rev` (none: only when there is none). A head is never removed. */
    readonly setHead: (series: ReviewId, head: SeriesHead, rev: Option.Option<number>) => Effect.Effect<boolean>
    /** Forgets a review's record: only for one ended past its retention. */
    readonly remove: (id: ReviewId) => Effect.Effect<void>
    /** Every review id the store holds. */
    readonly ids: Effect.Effect<ReadonlyArray<ReviewId>>
    /** The record a call is known by. */
    readonly call: (key: CallKey) => Effect.Effect<Option.Option<Stored<CallRecord>>, StoreUnreadable>
    /** Writes the call's record only when its stored revision is `rev` (none: only when there is no record). */
    readonly setCall: (record: CallRecord, rev: Option.Option<number>) => Effect.Effect<boolean>
    /** Every call key the store holds. */
    readonly calls: Effect.Effect<ReadonlyArray<CallKey>>
    /**
     * The highest count handed out in `epoch` (`mint:<epoch>`), as its copy last wrote it: what tells a forgotten id from
     * one never handed out. None when that epoch is not this host's or the store lost it. No identity is minted from it.
     */
    readonly minted: (epoch: Epoch) => Effect.Effect<Option.Option<Stored<number>>, StoreUnreadable>
    /** Writes `epoch`'s highest count only when its stored revision is `rev` (none: only when there is none). */
    readonly setMinted: (epoch: Epoch, count: number, rev: Option.Option<number>) => Effect.Effect<boolean>
  }
>()("dotfiles-opencode/leaf/ReviewStore") {}

/** The session asked about: a root has no parent. */
export interface Origin {
  readonly parentID: Option.Option<string>
  /** The session's directory, where a relative path is read and git runs. */
  readonly directory: string
}

export class SessionUnreadable extends Schema.TaggedError<SessionUnreadable>()("SessionUnreadable", { message: Schema.String }) {}

/**
 * The inbox did not take the message. `deleted`: the session no longer exists; `archived`: its owner archived it, so it
 * ends without delivery; `later`: anything else, tried again.
 */
export class DeliveryRefused extends Schema.TaggedError<DeliveryRefused>()("DeliveryRefused", {
  sessionID: Schema.String,
  message: Schema.String,
  fate: Schema.Literals(["deleted", "archived", "later"]),
}) {}

export class Session extends Context.Service<
  Session,
  {
    /** Who the session is; none when the host has no such session. */
    readonly origin: (sessionID: string) => Effect.Effect<Option.Option<Origin>, SessionUnreadable>
    /** A new message id in the host's format, minted at settlement. */
    readonly newDelivery: Effect.Effect<string>
    /** Steers `letter` into the session under `delivery`, waking it; the same id admits once. */
    readonly deliver: (sessionID: string, delivery: string, letter: Letter) => Effect.Effect<void, DeliveryRefused>
  }
>()("dotfiles-opencode/leaf/Session") {}

export class SpoolFailed extends Schema.TaggedError<SpoolFailed>()("SpoolFailed", { message: Schema.String }) {}

/** What sits where Leaf writes its result. */
export const ResultFile = Schema.TaggedUnion({
  Absent: {},
  Bytes: { bytes: Schema.Uint8Array },
  /** Something there that is no result file: a directory, a link, too many bytes. */
  Refused: { reason: Schema.String },
})
export type ResultFile = typeof ResultFile.Type

/** The launcher's record of how Leaf ended: no verdict, only that it ended. */
export interface Ended {
  readonly code: number
  readonly at: number
}

/** What the spool stages for one review. */
export interface Staging {
  readonly id: ReviewId
  readonly series: ReviewId
  readonly kind: Kind
  readonly bytes: Uint8Array
  /** Leaf's title for a plan: a safe base name. */
  readonly title: string
  readonly binary: string
  readonly expiresAt: number
  /** This staging, never reused: Leaf's result, the claim and the end go under it. */
  readonly generation: Generation
  /** The SHA-256 of `bytes`, which the launcher checks before it opens Leaf. */
  readonly digest: string
}

/** What the spool holds of a review now: the generation its descriptor names, its digest, and the staged bytes. */
export interface Snapshot {
  readonly generation: string
  readonly digest: string
  readonly bytes: Uint8Array
}

/**
 * A folder of the spool named by an id the plugin mints: a review's (`reviews/<id>/`) or a series' (`series/<id>/` and
 * `leaf-data/<id>/`), with when it last changed.
 */
export interface Folder {
  readonly kind: "review" | "series"
  readonly id: ReviewId
  readonly modifiedAt: number
}

export class Spool extends Context.Service<
  Spool,
  {
    /** Stages the bytes and the launch descriptor, published whole or not at all. */
    readonly stage: (staging: Staging) => Effect.Effect<void, SpoolFailed>
    /** Whether the review's launch descriptor is in place. */
    readonly staged: (id: ReviewId) => Effect.Effect<boolean, SpoolFailed>
    /** Leaf's result for generation `generation` of the review: only what a window opened on that generation wrote. */
    readonly result: (id: ReviewId, generation: Generation) => Effect.Effect<ResultFile, SpoolFailed>
    readonly ended: (id: ReviewId, generation: Generation) => Effect.Effect<Option.Option<Ended>, SpoolFailed>
    /** The review's staged snapshot as it is now (none when its files are not there): what a verdict is checked against. */
    readonly snapshot: (id: ReviewId, series: ReviewId, kind: Kind) => Effect.Effect<Option.Option<Snapshot>, SpoolFailed>
    /** Removes a review's files, and with `series` the series' own (its plan and Leaf's data): nothing there is no failure. */
    readonly discard: (id: ReviewId, series: Option.Option<ReviewId>) => Effect.Effect<void, SpoolFailed>
    /** The review and series folders directly under the spool's `reviews/`, `series/` and `leaf-data/` whose names are review ids; nothing else. */
    readonly folders: Effect.Effect<ReadonlyArray<Folder>, SpoolFailed>
    /**
     * Removes a folder `folders` listed: a review's, or a series' plan and Leaf's data; nothing there is no failure.
     * Whether this call removed something: of several locations forgetting one folder at once, only one did.
     */
    readonly forget: (folder: Folder) => Effect.Effect<boolean, SpoolFailed>
    /** A signal each time something in the spool may have changed. */
    readonly changes: Stream.Stream<unknown>
  }
>()("dotfiles-opencode/leaf/Spool") {}

/** A source refused before any review exists: a bad path or ref (`invalid_source`), or nothing to review (`empty`). */
export class SourceRefused extends Schema.TaggedError<SourceRefused>()("SourceRefused", {
  code: Schema.Literals(["invalid_source", "empty"]),
  message: Schema.String,
}) {}

/** The bytes a review shows, and how to name them. */
export interface Captured {
  readonly bytes: Uint8Array
  readonly label: string
  readonly title: string
}

/** Which changes to review. */
export const ChangeSource = Schema.TaggedUnion({
  working: {},
  staged: {},
  branch: { base: Schema.optional(Schema.String) },
  range: { from: Schema.String, to: Schema.String, mergeBase: Schema.optional(Schema.Boolean) },
  patch: { path: Schema.String },
})
export type ChangeSource = typeof ChangeSource.Type

export class Sources extends Context.Service<
  Sources,
  {
    readonly plan: (directory: string, path: string) => Effect.Effect<Captured, SourceRefused>
    readonly changes: (directory: string, source: ChangeSource) => Effect.Effect<Captured, SourceRefused>
  }
>()("dotfiles-opencode/leaf/Sources") {}

export class LeafUnavailable extends Schema.TaggedError<LeafUnavailable>()("LeafUnavailable", { message: Schema.String }) {}

export class Leaf extends Context.Service<
  Leaf,
  {
    /** The approved Leaf binary, checked to be a supported version. */
    readonly binary: Effect.Effect<string, LeafUnavailable>
  }
>()("dotfiles-opencode/leaf/Leaf") {}

/** A command for a person to run in a terminal on this host. */
export interface Command {
  readonly argv: ReadonlyArray<string>
  readonly display: string
}

export class Launcher extends Context.Service<
  Launcher,
  {
    /** The command that opens review `id` by hand. */
    readonly manual: (id: ReviewId, generation: Generation) => Command
  }
>()("dotfiles-opencode/leaf/Launcher") {}
