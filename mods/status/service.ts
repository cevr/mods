// The contracts the status model needs from outside, with their failures:
// orchestrate's call log and the runs' tables. What every implementation owes
// is in laws.ts.
import { Context, type Effect, Schema } from "effect"
import type { Event } from "./agent-calls.ts"
import type { RunTable } from "./run-table.ts"

/** The call log exists but could not be read. */
export class CallLogUnreadable extends Schema.TaggedError<CallLogUnreadable>()("CallLogUnreadable", {
  message: Schema.String,
}) {}

/**
 * Orchestrate's call log, as the subagent calls it records, in order. No log
 * yet is no calls; a line that is not a call or a return is skipped, and so
 * is a partial last line until the writer finishes it.
 */
export class CallLog extends Context.Service<
  CallLog,
  { readonly events: Effect.Effect<ReadonlyArray<Event>, CallLogUnreadable> }
>()("dotfiles-opencode/status/CallLog") {}

/** The runs directory could not be listed, or the status script failed on one run. */
export class RunsUnreadable extends Schema.TaggedError<RunsUnreadable>()("RunsUnreadable", {
  message: Schema.String,
}) {}

/** The runs read, and why each run left out could not be. */
export interface Listed {
  readonly runs: ReadonlyArray<RunTable>
  readonly unreadable: ReadonlyArray<RunsUnreadable>
}

/**
 * The orchestrate runs of the project holding `directory`, as the host's
 * ledger holds them, each with its units' table. Outside a known project, or
 * with no units, there are none. A store that cannot be read fails with
 * `RunsUnreadable` naming what failed, never as no runs; where runs are read
 * apart, one that cannot be is left out and named in `unreadable`.
 */
export class RunTables extends Context.Service<
  RunTables,
  { readonly list: (directory: string) => Effect.Effect<Listed, RunsUnreadable> }
>()("dotfiles-opencode/status/RunTables") {}
