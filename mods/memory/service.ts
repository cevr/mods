// The contracts memory needs from outside: a store for the notes and each
// session's digest, and what the host says about a session. What every
// NoteStore owes is in laws.ts.
import { Context, type Effect, type Option, Schema } from "effect"
import type { Bucket, Draft, Note } from "./note.ts"
import type { Guard, SessionFact, Tree } from "./retention.ts"

/** The store could not be read or written. */
export class MemoryStoreFailed extends Schema.TaggedError<MemoryStoreFailed>()("MemoryStoreFailed", { message: Schema.String }) {}

/** The host could not say what a session is. */
export class SessionUnreadable extends Schema.TaggedError<SessionUnreadable>()("SessionUnreadable", {
  sessionID: Schema.String,
  message: Schema.String,
}) {}

/** Which counter a read moves: `uses` for a search or a repeated save, `shown` for a digest. Both set `used`. */
export type Reading = "uses" | "shown"

/**
 * The notes, one store per host (several server processes and copies of the plugin share it), and the digest each
 * session started with.
 * - `add` gives the draft a new id, higher than every earlier one.
 * - `put` replaces the note of that id whole; one that is gone stays gone.
 * - `match` answers the notes in `within` whose text or tags match the full-text `query` (FTS5 syntax, as
 *   `matchQuery` writes it), best match first, at most `limit`.
 * - `list` answers the notes, in `within` when given, most recently updated first, at most `limit` when given.
 * - `read` adds one to each note's `reading` counter and sets its `used` to `now`.
 * - `keepDigest` keeps the session's digest the first time it is asked and answers the kept one ever after, with
 *   `fresh` true only for the call that kept it: whichever copy of the plugin asks first decides.
 * - `keptDigest` answers the session's kept digest, none when none is kept yet, and writes nothing: a store whose
 *   writes fail still answers it.
 */
export class NoteStore extends Context.Service<
  NoteStore,
  {
    readonly add: (draft: Draft) => Effect.Effect<Note, MemoryStoreFailed>
    readonly put: (note: Note) => Effect.Effect<void, MemoryStoreFailed>
    readonly get: (id: number) => Effect.Effect<Note | undefined, MemoryStoreFailed>
    /** Whether a note went. */
    readonly remove: (id: number) => Effect.Effect<boolean, MemoryStoreFailed>
    readonly match: (query: string, within: ReadonlyArray<Bucket>, limit: number) => Effect.Effect<ReadonlyArray<Note>, MemoryStoreFailed>
    readonly list: (options: { readonly within?: ReadonlyArray<Bucket>; readonly limit?: number }) => Effect.Effect<ReadonlyArray<Note>, MemoryStoreFailed>
    readonly read: (ids: ReadonlyArray<number>, reading: Reading, now: number) => Effect.Effect<void, MemoryStoreFailed>
    readonly keepDigest: (
      sessionID: string,
      text: string,
      now: number,
    ) => Effect.Effect<{ readonly text: string; readonly fresh: boolean }, MemoryStoreFailed>
    readonly keptDigest: (sessionID: string) => Effect.Effect<Option.Option<string>, MemoryStoreFailed>
  }
>()("dotfiles-opencode/memory/NoteStore") {}

/** What memory needs to know of a session: its project (OpenCode's project id), its directory, and whether it is a subagent's. */
export interface SessionFacts {
  readonly project: string
  readonly directory: string
  readonly child: boolean
  /** The digest the session holds itself (`hold`), for when the memory file could not keep one. */
  readonly held: Option.Option<string>
}

/**
 * OpenCode's sessions: `facts` reads one; `hold` keeps a digest on the session itself, in the host's session store,
 * so a copy that starts after a restart sends the digest the memory file could not keep.
 */
export class Sessions extends Context.Service<
  Sessions,
  {
    readonly facts: (sessionID: string) => Effect.Effect<SessionFacts, SessionUnreadable>
    readonly hold: (sessionID: string, digest: string) => Effect.Effect<void, SessionUnreadable>
  }
>()("dotfiles-opencode/memory/Sessions") {}

/**
 * What retention keeps in the memory file (one per host): the lease that lets one copy of the plugin on the host run
 * passes, the trees it set out to remove, and when each session went, which recall tells.
 * - `claim` takes the lease for `holder` until `now + ttl` when it is free, lapsed or already its own: whether it did.
 * - `intend` records a tree about to be removed; `unfinished` answers, by tree, oldest first, its sessions not yet `gone`.
 * - `gone` marks sessions of intended trees removed at `now`; `removedAt` answers when one went, none for one never
 *   intended or not yet gone.
 * - `busyAt` answers when the last pass ran while the host was busy (running >= busy), none for never;
 *   `markBusy` records `at` as that time, so at most one busy pass runs a minute.
 */
export class RetentionLedger extends Context.Service<
  RetentionLedger,
  {
    readonly claim: (holder: string, now: number, ttl: number) => Effect.Effect<boolean, MemoryStoreFailed>
    readonly intend: (tree: Pick<Tree, "root" | "ids">, now: number) => Effect.Effect<void, MemoryStoreFailed>
    readonly unfinished: Effect.Effect<ReadonlyArray<Pick<Tree, "root" | "ids">>, MemoryStoreFailed>
    readonly gone: (sessionIDs: ReadonlyArray<string>, now: number) => Effect.Effect<void, MemoryStoreFailed>
    readonly removedAt: (sessionID: string) => Effect.Effect<Option.Option<number>, MemoryStoreFailed>
    /** Where the last pass stopped among the stale trees (the last tree it looked at), none to start from the oldest. */
    readonly cursor: Effect.Effect<Option.Option<Cursor>, MemoryStoreFailed>
    readonly advance: (cursor: Option.Option<Cursor>) => Effect.Effect<void, MemoryStoreFailed>
    /** When the last pass ran while the host was busy, none for never; at most one such pass a minute runs. */
    readonly busyAt: Effect.Effect<Option.Option<number>, MemoryStoreFailed>
    readonly markBusy: (at: number) => Effect.Effect<void, MemoryStoreFailed>
    /** The sessions a kept memory note was drawn from (its ranges'): their trees stay while the note does. */
    readonly noted: Effect.Effect<ReadonlySet<string>, MemoryStoreFailed>
  }
>()("dotfiles-opencode/memory/RetentionLedger") {}

/** A place among the stale trees, in their order (the newest activity, then the root). */
export interface Cursor {
  readonly newest: number
  readonly root: string
}

/** The host could not list its sessions, or refused a removal. */
export class RetentionHostFailed extends Schema.TaggedError<RetentionHostFailed>()("RetentionHostFailed", { message: Schema.String }) {}

/**
 * The host as retention reads and changes it.
 * - `sessions`: every session on the host, in every location.
 * - `session`: one, read again; none when it is gone.
 * - `tree`: a root and its descendants as the host has them now; empty when the root is gone.
 * - `guards`: the markers other plugins keep on the tree's sessions; a source that could not be read guards every one
 *   (`unread`), and so does a plugin not active (still loading, or failed).
 * - `remove`: the host's own remove call (the TUI's delete), which takes the session's descendants with it.
 */
export class RetentionHost extends Context.Service<
  RetentionHost,
  {
    readonly sessions: Effect.Effect<ReadonlyArray<SessionFact>, RetentionHostFailed>
    readonly session: (sessionID: string) => Effect.Effect<Option.Option<SessionFact>, RetentionHostFailed>
    readonly tree: (root: string) => Effect.Effect<ReadonlyArray<SessionFact>, RetentionHostFailed>
    readonly guards: (tree: Pick<Tree, "root" | "ids">) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<Guard>>>
    readonly remove: (sessionID: string) => Effect.Effect<void, RetentionHostFailed>
  }
>()("dotfiles-opencode/memory/RetentionHost") {}
