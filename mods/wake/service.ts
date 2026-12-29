// The contracts the wakes need from outside: somewhere to keep the entries and
// notices, a way into a session, a way to run a monitor's command, the OS
// backstop that fires an entry when no server runs, the opener that decides a
// latch again, the runner that runs a job outside the server, and word of a
// change. What every implementation owes is in
// laws.ts.
import { Context, type Effect, Option, Schema, type Scope } from "effect"
import type { Job, Schedule } from "./backstop.ts"
import type { JobRecord, JobSpec, Launched } from "./job.ts"
import type { Delivery } from "./job-event.ts"
import type { Latch, Mark, Opened } from "./latch.ts"
import type { Letter } from "./message.ts"
import type { Handle, State } from "./handle.ts"
import type { Batch, Check, Entry, Notice } from "./wake.ts"

/** The host would not take the fire into the session; `gone` when the session no longer exists, `archived` when it is archived (nothing was admitted). */
export class DeliveryRefused extends Schema.TaggedError<DeliveryRefused>()("DeliveryRefused", {
  sessionID: Schema.String,
  message: Schema.String,
  gone: Schema.Boolean,
  archived: Schema.optionalKey(Schema.Boolean),
}) {}

/** The OS scheduler would not take, drop or list a job; `message` says why. */
export class BackstopRefused extends Schema.TaggedError<BackstopRefused>()("BackstopRefused", { message: Schema.String }) {}

/**
 * What a server says of itself as it starts.
 * - `managed`: the host started it as its service, of which there is one at a time: the next one resumes every session
 *   of the one before, whether that one still runs or not. Any other server is a peer.
 * - `started`: when its process started, in epoch ms.
 */
export const ServerRecord = Schema.Struct({ managed: Schema.Boolean, started: Schema.Finite })
export type ServerRecord = typeof ServerRecord.Type

/** The process this server is: `self` is what it says of itself, the same for as long as it runs. */
export class ServerProcess extends Context.Service<ServerProcess, { readonly self: ServerRecord }>()("dotfiles-opencode/wake/ServerProcess") {}

/** Whether the server `here` took over from the one `before`, which may still run. One that said nothing of itself is a peer: nothing replaces it, and it replaces none. */
export const replaced = (before: Option.Option<ServerRecord>, here: Option.Option<ServerRecord>): boolean =>
  Option.exists(Option.all([before, here]), ([then, now]) => then.managed && now.managed && then.started < now.started)

/**
 * The entries and notices, across every directory's server.
 * - `entries` lists every entry that reads; `ids` every entry's id, readable or not.
 * - `read` gives one entry, or undefined when none (or none that reads).
 * - `write` replaces an entry whole; `remove` forgets it, and removing none is no failure.
 * - Notices go by their delivery id the same way.
 * - The registry's handles (handle.ts) go by their id beside the entries, apart from them: `handles` lists
 *   every handle that reads (each `version: 1`, with its owner), `writeHandle` replaces one whole,
 *   `removeHandle` forgets one, and removing none is no failure. `held` is the same handles as the registry's state,
 *   which it reads several times for each call opened or settled: a read costs what changed since the last one.
 * - `nextEpoch` counts an instance of a server in a location: one more than the last one's there (1 for the
 *   first), kept with the handles, so a reload's instance outranks the one it replaced (registry.ts, H4).
 * - `writeServer` keeps what a server says of itself as it starts, and `server` reads what another one said: none for a
 *   server of a build that said nothing.
 */
export class WakeStore extends Context.Service<
  WakeStore,
  {
    readonly entries: Effect.Effect<ReadonlyArray<Entry>>
    readonly ids: Effect.Effect<ReadonlyArray<string>>
    readonly read: (id: string) => Effect.Effect<Entry | undefined>
    readonly write: (entry: Entry) => Effect.Effect<void>
    readonly remove: (id: string) => Effect.Effect<void>
    readonly notices: Effect.Effect<ReadonlyArray<Notice>>
    readonly writeNotice: (notice: Notice) => Effect.Effect<void>
    readonly removeNotice: (delivery: string) => Effect.Effect<void>
    readonly handles: Effect.Effect<ReadonlyArray<Handle>>
    readonly held: Effect.Effect<State>
    readonly writeHandle: (handle: Handle) => Effect.Effect<void>
    readonly removeHandle: (id: string) => Effect.Effect<void>
    readonly nextEpoch: (server: string, location: string) => Effect.Effect<number>
    readonly server: (id: string) => Effect.Effect<Option.Option<ServerRecord>>
    readonly writeServer: (id: string, record: ServerRecord) => Effect.Effect<void>
    readonly batches: Effect.Effect<ReadonlyArray<Batch>>
    readonly writeBatch: (batch: Batch) => Effect.Effect<void>
    readonly removeBatch: (delivery: string) => Effect.Effect<void>
  }
>()("dotfiles-opencode/wake/WakeStore") {}

/** A session a `newSession` alarm starts: its minted id, where, and its first prompt under the fire's message id. */
export interface Start {
  readonly sessionID: string
  readonly directory: string
  readonly delivery: string
  readonly text: string
}

/** A latch's child session: its minted id, its parent, where, its title (the subagent's description), agent and model, and its mark. */
export interface Child {
  readonly sessionID: string
  readonly parentID: string
  readonly directory: string
  readonly title: string
  readonly agent: string
  /** `provider/id#variant`. */
  readonly model?: string | undefined
  readonly mark: Mark
}

/**
 * The way into a session.
 * - `newDelivery`: an id for one fire's message, minted before it is sent.
 *   Ids are distinct and later ones sort after earlier ones.
 * - `newSession`: an id for a session a fire starts, minted before it starts.
 * - `deliver`: the letter into the session under that id as a steer; with
 *   `resume` an idle session wakes to read it, without it the message waits
 *   for the session's next turn; with `joins` the turn starting now, or
 *   an idle session's next, reads it at its start with the host's steers.
 *   Delivering an id twice puts one message in the
 *   session. A session that does not exist refuses with `gone`.
 * - `start`: the session under its minted id with the text as its first
 *   prompt, which starts a turn. Starting the same id and delivery twice makes
 *   one session with one prompt.
 * - `parentOf`: the session's parent, undefined for a root session or one
 *   that does not exist.
 * - `child`: a latch's child session under its minted id, a child of its
 *   parent, carrying its mark, and not prompted: no turn starts. Making the
 *   same id twice makes one session. A parent that does not exist refuses
 *   with `gone`.
 * - `settled`: over once the host runs nothing of the session, a turn that
 *   ends included. A turn over by the session's times may not be: until the
 *   host is done with it, what comes into the inbox starts a turn, `resume`
 *   or not. A session that cannot be asked of is settled.
 * - `mark`: the session's latch mark replaced, or with none cleared; the
 *   session keeps the rest of its metadata. A missing session refuses with `gone`.
 */
export class Courier extends Context.Service<
  Courier,
  {
    readonly newDelivery: Effect.Effect<string>
    readonly newSession: Effect.Effect<string>
    readonly deliver: (sessionID: string, delivery: string, letter: Letter, resume: boolean, joins?: boolean) => Effect.Effect<void, DeliveryRefused>
    readonly start: (start: Start) => Effect.Effect<void, DeliveryRefused>
    readonly parentOf: (sessionID: string) => Effect.Effect<string | undefined>
    readonly child: (child: Child) => Effect.Effect<void, DeliveryRefused>
    readonly mark: (sessionID: string, mark: Mark | undefined) => Effect.Effect<void, DeliveryRefused>
    /** Whether a turn of the session runs now; a host that cannot say is not busy. */
    readonly busy: (sessionID: string) => Effect.Effect<boolean>
    readonly settled: (sessionID: string) => Effect.Effect<void>
  }
>()("dotfiles-opencode/wake/Courier") {}

/** The opener could not be asked: none serves it yet (its plugin is still loading), or the call failed. The latch is asked again. */
export class OpenerUnavailable extends Schema.TaggedError<OpenerUnavailable>()("OpenerUnavailable", { message: Schema.String }) {}

/**
 * Whoever decides a latch again (orchestrate, over `OPENER`). `open` answers
 * what it decided: `opened` (started, or started before), `held` with the new
 * hold and times, or `failed`. An answer that does not read as `Opened` is
 * `OpenerUnavailable`, as is no answer.
 */
export class Opener extends Context.Service<Opener, { readonly open: (latch: Latch) => Effect.Effect<Opened, OpenerUnavailable> }>()(
  "dotfiles-opencode/wake/Opener",
) {}

/**
 * A monitor's check: `command` run once in `cwd`, owned by the caller, and
 * stopped past `timeoutMs` or when the caller is interrupted. It never fails;
 * a command that could not start reads as a failed check that says why. The
 * command runs in a plain `/bin/sh`, reading no shell startup files, with no
 * stdin, and its output is kept to a bounded tail.
 */
export class Checks extends Context.Service<Checks, { readonly run: (command: string, cwd: string, timeoutMs: number) => Effect.Effect<Check> }>()(
  "dotfiles-opencode/wake/Checks",
) {}

/**
 * The OS jobs that fire entries when no server runs.
 * - `register`: the job titled `job.title` on `schedule`, which reaches the
 *   entry's server, starting OpenCode when none runs; registering a title
 *   again replaces its job.
 * - `remove`: drops the job; removing none is no failure.
 * - `titles`: every wake job's title (those starting `opencode-wake-`), and none of anything else's.
 */
export class Backstop extends Context.Service<
  Backstop,
  {
    readonly register: (job: Job, schedule: Schedule) => Effect.Effect<void, BackstopRefused>
    readonly remove: (title: string) => Effect.Effect<void, BackstopRefused>
    readonly titles: Effect.Effect<ReadonlyArray<string>, BackstopRefused>
  }
>()("dotfiles-opencode/wake/Backstop") {}

/** The runner would not launch a job; `message` says why. */
export class JobRefused extends Schema.TaggedError<JobRefused>()("JobRefused", { message: Schema.String }) {}

/**
 * Where jobs run: outside the server, so a job outlives it.
 * - `launch`: start the spec's command under a runner of its own (a systemd
 *   user unit on Linux, its own session and process group elsewhere), its
 *   stdout and stderr to the log, `$JOB_DRIP` naming its progress file. The
 *   runner records the exit beside the spec. It returns at once.
 * - `read`: the job's spec and run, undefined for an id it never launched,
 *   with its delivery record's newest slot. A run whose runner is gone
 *   without an exit reads `lost`; one retired before any runner claimed it,
 *   `never-started`.
 * - `tail`: the last `chars` characters of the log ("" when none).
 * - `drip`: the progress written since byte `from`, whole lines only, and
 *   the offset after them; a line still being written waits.
 * - `kill`: ask the runner to stop the command (SIGTERM to its process
 *   group, SIGKILL after a grace to what is left of it); it records the exit
 *   as killed, with the signal. A command that had ended by itself before the
 *   signal reached it keeps its own exit, not killed. Whether a
 *   running job was asked; an ended or unknown one is not, and is no failure.
 */
export class Runner extends Context.Service<
  Runner,
  {
    readonly launch: (spec: JobSpec) => Effect.Effect<Launched, JobRefused>
    readonly read: (id: string) => Effect.Effect<JobRecord | undefined>
    readonly tail: (id: string, chars: number) => Effect.Effect<string>
    readonly drip: (id: string, from: number) => Effect.Effect<{ readonly text: string; readonly offset: number }>
    readonly kill: (id: string) => Effect.Effect<boolean>
    /**
     * Call `announce` when the job's exit is written (and once at once when it already is): one watch, not recursive,
     * on the job's own directory, kept until `unwatch`. It only announces; the end is read from the files. False when
     * no watch could be opened (a host out of watches): the wakes' sweep finds that job's end instead.
     */
    readonly watch: (id: string, announce: () => void) => Effect.Effect<boolean>
    readonly unwatch: (id: string) => Effect.Effect<void>
    /** The jobs watched now: one per live job of this server's, none once they are all delivered. */
    readonly watching: Effect.Effect<ReadonlyArray<string>>
    /**
     * Retire a job no runner claimed: its launch slot written with the retirement, so a runner that comes after finds
     * it taken and runs nothing, and the job reads `lost` (`never-started`). Whether this call retired it: false when a
     * runner claimed it first, or it was retired before.
     */
    readonly retire: (id: string) => Effect.Effect<boolean>
    /**
     * Write slot `version + 1` of the job's delivery record, only while `version` is its newest (0: none yet): whether
     * this call wrote it. A writer that loses does nothing more. A `delivered` slot takes the job off `owed`.
     */
    readonly advance: (id: string, version: number, next: Delivery) => Effect.Effect<boolean>
    /** Flush a delivery slot read from another writer before acting on it. A name is visible before that writer's sync. */
    readonly stabilize: (id: string) => Effect.Effect<void>
    /** Before removing an entry with a held delivery, make its record durably discoverable without that entry. */
    readonly retain: (id: string) => Effect.Effect<void>
    /** Managed jobs whose delivery is not yet final, optionally restricted by home directory and/or owner. */
    readonly owed: (query?: { readonly directory?: string; readonly sessionID?: string }) => Effect.Effect<ReadonlyArray<string>>
  }
>()("dotfiles-opencode/wake/Runner") {}

/**
 * The host's answer about a call: `committed`, `failed`, `running`, or `gone` (no such session). `missing` means a
 * successful read covered the part's message but did not find it; `unknown` means that message may be outside
 * the readable window; `unreadable` means the read itself failed. The latter two prove nothing about the call.
 */
export type CallAnswer = "committed" | "failed" | "running" | "gone" | "missing" | "unreadable" | "unknown"

/** Word that a session's wakes changed, so whatever shows them reads again. */
export class Changes extends Context.Service<Changes, { readonly changed: (sessionID: string) => Effect.Effect<void> }>()(
  "dotfiles-opencode/wake/Changes",
) {}

/** What a row of ours runs: an alarm's fire, or a monitor's check. */
export type RowRun = "fire" | "check"

/** When a row runs: once at an instant (epoch ms), or every so many seconds from its creation. */
export type RowTrigger = { readonly type: "at"; readonly at: number } | { readonly type: "every"; readonly seconds: number }

/** A row to create: the session it runs for, the wake it runs, what it runs, its name in the list, and when. */
export interface RowSpec {
  readonly sessionID: string
  readonly wake: string
  readonly run: RowRun
  readonly name: string
  readonly trigger: RowTrigger
}

/** A row of ours as the store lists it: `active` while it will run again; its next due time, while it has one. */
export interface Row {
  readonly id: string
  readonly sessionID: string
  readonly wake: string
  readonly run: RowRun
  readonly active: boolean
  readonly dueAt: Option.Option<number>
}

/** The automation store would not create or list a row; `message` says why. */
export class RowRefused extends Schema.TaggedError<RowRefused>()("RowRefused", { message: Schema.String }) {}

/**
 * OpenCode's automation store, as the wakes use it: each pending alarm and monitor is one row of it, which runs the
 * wake's fire or check at its time (mods/wake/SPEC.md).
 * - `create`: a row of the session that runs `run` for `wake`; an `every` row runs first one period after its creation.
 *   Its id.
 * - `list`: the rows of ours (other automations left out), of one session or of every session; a row that ran its
 *   last time reads inactive until it is removed.
 * - `remove`: takes a row out; removing none is no failure.
 * - `attach`: who runs a row when it is due, for the scope's life. On OpenCode the row's program calls the wakes'
 *   own tools, which run it; a stand-in calls `run` itself. A row due while none is attached runs at the next attach.
 */
export class Automations extends Context.Service<
  Automations,
  {
    readonly create: (spec: RowSpec) => Effect.Effect<string, RowRefused>
    readonly list: (sessionID: Option.Option<string>) => Effect.Effect<ReadonlyArray<Row>, RowRefused>
    readonly remove: (id: string) => Effect.Effect<void>
    readonly attach: (run: (row: string, run: RowRun, wake: string) => Effect.Effect<string>) => Effect.Effect<void, never, Scope.Scope>
  }
>()("dotfiles-opencode/wake/Automations") {}
