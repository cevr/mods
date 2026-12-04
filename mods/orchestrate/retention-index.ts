// The retention index: what this host's orchestrate copies say they protect, kept where every copy and the memory
// plugin's retention can read it (the plugin storage, which the fork keeps once per host), so who can vouch for a
// session never depends on which copy runs retention's pass.
//
// Each location's copy writes one entry, keyed by its location: the sessions of that location whose `orchestrate.lost`
// answer holds a key (a lost unit or lane, an open commitment of the record), the sessions whose answer did not read
// whole, the record file it read, and when. `indexOf` is that rule, one function: the entry is `lost` asked of every
// session that could hold a key, so the two cannot differ. When commitments move into the one host-wide ledger, the
// writer becomes a ledger read behind the same `indexOf`.
//
// An entry outlives its copy: a project opened once stays covered while closed. That is safe because what an entry
// says can change only when the record it was read from changes, and a closed location's record is written only by
// (a) a copy in another location of the same repository (the record is keyed by the repository: a workspace, a
// clone), or (b) the record's CLI (cmd/orchestrate/record.ts, for hosts with no plugin). Every writer touches a mark
// beside the record after each change, so an entry whose record was marked changed after the entry was written is
// not fresh (`freshOf`), and a session of its location is kept until that location's copy writes the entry again. Units and lanes change with git,
// not the record: an open location's copy rewrites its entry every few minutes, and a closed one has no copy to start
// a unit or a lane.
import { Array as Arr, Boolean as Bool, Context, type Effect, Option, Result, Schema } from "effect"

/** How often an open location's copy rewrites its entry, for what changes with git (units, lanes), not the record. */
export const REWRITE_EVERY = "5 minutes"

/** How soon an entry written while the ledger could not be read is written again, so it recovers once the ledger answers. */
export const REREAD_EVERY = "30 seconds"

/** The storage key prefix of the entries, one per location. */
export const INDEX_PREFIX = "retention-index:"

export const Entry = Schema.Struct({
  /** The location (checkout) the entry is about: its sessions only. */
  location: Schema.String,
  /** The record file the entry was read from; none for a record kept in memory, which no one else writes. */
  file: Schema.optional(Schema.String),
  /** The sessions of the location whose `lost` answer holds a key. */
  sessions: Schema.Array(Schema.String),
  /** The sessions whose `lost` answer did not read whole: they are kept as not read. */
  unread: Schema.Array(Schema.String),
  /**
   * Why the ledger could not be read when it was written: the sessions that started a step are not known, so the entry
   * vouches for none of this location's trees (retention keeps them all, as "ledger-unread"). Absent when it was read.
   */
  ledgerUnread: Schema.optional(Schema.String),
  /**
   * Why the location is in no ledger project (it has no origin remote the ledger knows): a step started there is not
   * recorded, so the entry vouches for none of its trees (retention keeps them all, as "no-project").
   */
  noProject: Schema.optional(Schema.String),
  /** When it was written, epoch ms. */
  at: Schema.Number,
})
export type Entry = typeof Entry.Type

/** A ledger read that failed: why, and whether the ledger answered that the checkout is in no project. */
export interface Unread {
  readonly reason: string
  readonly noProject?: boolean
}

/** What an entry says of the ledger read it was written after: nothing when it read, else why not (`noProject` or `ledgerUnread`). */
export const ledgerFieldsOf = (read: Result.Result<unknown, Unread>): Pick<Entry, "ledgerUnread" | "noProject"> =>
  Result.match(read, {
    onSuccess: () => ({}),
    onFailure: (unread) => Bool.match(unread.noProject === true, { onTrue: () => ({ noProject: unread.reason }), onFalse: () => ({ ledgerUnread: unread.reason }) }),
  })

/** A root that started a step, as the ledger holds it now (ledger-store.ts `StepRoot`). */
export interface Stepped {
  readonly sessionID: string
  readonly at: number
}

/** One entry as the index's RPC answers it: what it vouches for, and whether its record changed since (`fresh`). */
export interface Answered {
  readonly location: string
  readonly sessions: ReadonlyArray<string>
  readonly unread: ReadonlyArray<string>
  readonly ledgerUnread?: string
  readonly noProject?: string
  readonly at: number
  readonly fresh: boolean
}

/**
 * The index's answer: every entry, and the roots that started a step as the ledger reads now (`steps`), or why it does
 * not (`ledgerUnread`). The steps are read when the pass asks, never kept: a step is protected from the moment the
 * ledger holds its row (its journal line, before the start's call returns), whatever entry was written when.
 */
export const answerOf = (entries: ReadonlyArray<Answered>, steps: Result.Result<ReadonlyArray<Stepped>, Unread>) => ({
  entries,
  ...Result.match(steps, { onSuccess: (roots) => ({ steps: roots.map((root) => root.sessionID) }), onFailure: (unread) => ({ steps: [], ledgerUnread: unread.reason }) }),
  complete: true as const,
  covers: { locations: entries.flatMap((entry) => Option.toArray(Option.liftPredicate(entry.location, () => entry.fresh))) },
})

/** The storage key of a location's entry. */
export const keyOf = (location: string) => `${INDEX_PREFIX}${location}`

/** One session's `lost` answer, as the index reads it: its keys, and whether it read whole. */
export interface Lost {
  readonly keys: ReadonlyArray<string>
  readonly complete: boolean
}

/** The rule, one function: of `candidates`, the sessions whose `lost` answer holds a key, and those whose answer did not read whole. */
export const indexOf = (candidates: ReadonlyArray<string>, lost: (sessionID: string) => Lost): Pick<Entry, "sessions" | "unread"> => {
  const asked = Arr.dedupe(candidates).map((sessionID) => ({ sessionID, answer: lost(sessionID) }))
  return {
    sessions: asked.flatMap((each) => Option.toArray(Option.liftPredicate(each.sessionID, () => each.answer.keys.length > 0))),
    unread: asked.flatMap((each) => Option.toArray(Option.liftPredicate(each.sessionID, () => !each.answer.complete))),
  }
}

/** Whether `entry` still says what its record says: its record file has not changed since it was written (`changedAt`: none when not known). */
export const freshOf = (entry: Entry, changedAt: Option.Option<number>): boolean => Option.match(changedAt, { onNone: () => true, onSome: (at) => at <= entry.at })

/**
 * The record's file, as the index reads it: `path` is this location's record file (none for a record in memory),
 * `changedAt` when a record last changed by its writers' mark (filestore/record-file.ts), none when never marked.
 */
export class RecordFile extends Context.Service<
  RecordFile,
  {
    readonly path: Option.Option<string>
    readonly changedAt: (path: string) => Effect.Effect<Option.Option<number>>
    /** Marks this location's record changed now: every writer does after each change (none for a record in memory). */
    readonly touch: Effect.Effect<void>
  }
>()("dotfiles-opencode/orchestrate/RecordFile") {}

/**
 * The index's RPC (mods/memory/opencode/retention.ts keeps its copy, `INDEX`).
 * - `index({})`: every location's entry on this host with whether it is `fresh`, `complete` when the storage read
 *   whole, and `covers`: the locations whose entry is fresh.
 */
/** Test only: the trigger the orchestrate plugin registers with its `indexTrigger` option: `publish` writes the location's entry now. */
export const TRIGGER = {
  id: "dotfiles-opencode.orchestrate.index-trigger",
  methods: { publish: { input: { type: "object", properties: {}, required: [] }, output: { type: "object" } } },
  events: {},
} as const

export const INDEX = {
  id: "dotfiles-opencode.orchestrate.index",
  methods: { index: { input: { type: "object", properties: {}, required: [] }, output: { type: "object" } } },
  events: {},
} as const
