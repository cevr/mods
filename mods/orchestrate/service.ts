// The contracts the orchestrate model needs from outside, each with what its
// implementations owe (laws.ts). Implementations live in the folders named
// after their dependency: filestore/, opencode/, codex/ and memory/.
import { Context, type Effect, Option, Schema, type Scope } from "effect"
import type { CallLine } from "./call-line.ts"
import type { EvidenceRefused, RecordFailed } from "./printable.ts"
import type { FleetOutcome } from "./fleet.ts"
import type { HeavyReading } from "./heavy.ts"
import type { Holds, Run } from "./idle.ts"
import type { Calls, Held } from "./ledger.ts"
import type { ModelRef, PaceReply } from "./pace.ts"
import type { Relation } from "./skill-drift.ts"
import type { Hold } from "./tool-call.ts"
import type { HeadSeen, LaneStatus } from "./lost.ts"
import type { AcceptedVerdict, Lane, Merge, UnitDocs, Verified } from "./tools.ts"
import type { Command, Commitment, Context as RecordContext, RecordEvent, RecordRefused, Snapshot, StoredEvent, SubjectKind } from "./record.ts"
import type { DocumentRead, ReceiptSeen } from "./reasons.ts"
import type { LedgerWrite, PlanStep, SessionFilter, SessionRow, StepRoot, UnitRow } from "./ledger-store.ts"
import type { Where } from "./session-reports.ts"

/**
 * The host's ledger does not answer now: no binary, one too old or too new, a store it refuses, or a child that went
 * away; or (`noProject`) it answers, but the caller's checkout is in no project it knows, so nothing is kept for it.
 */
export class LedgerUnavailable extends Schema.TaggedError<LedgerUnavailable>()("LedgerUnavailable", { reason: Schema.String, noProject: Schema.optionalKey(Schema.Boolean) }) {}

/**
 * The host's ledger (ledger-store.ts): Ergo's `orchestrate` binary, one store per host.
 * - `write`: queues writes, applied in order; it never fails and never waits on the ledger. A write the ledger cannot
 *   take now stays queued and is tried again later; one it refuses (a bug of the writer's) is logged and dropped; the
 *   same command again (its id) is a no-op.
 * - `settled`: waits until the writes queued so far are applied, or the ledger is down (never longer).
 * - `sessions` and `units`: rows as the ledger holds them after the writes queued so far, or `LedgerUnavailable`.
 * - `down`: why the ledger is not used now; none while it answers.
 */
export class LedgerStore extends Context.Service<
  LedgerStore,
  {
    readonly write: (writes: ReadonlyArray<LedgerWrite>) => Effect.Effect<void>
    readonly settled: Effect.Effect<void>
    readonly sessions: (filter: SessionFilter) => Effect.Effect<ReadonlyArray<SessionRow>, LedgerUnavailable>
    readonly units: (repo: string) => Effect.Effect<ReadonlyArray<UnitRow>, LedgerUnavailable>
    /**
     * The rows `units` reads, as this process holds them now: no round trip to another process and no wait on queued
     * writes, which a store in the plugin's own process (memory/ledger-store.ts) lands as it takes them. A store across
     * a process (process/ledger-store.ts) has none. A call's answer reads rows only through it, so no answer waits on
     * the ledger (lane-latency); the rows such a store writes reach the records when its writes land.
     */
    readonly unitsNow?: (repo: string) => Effect.Effect<ReadonlyArray<UnitRow>, LedgerUnavailable>
    /** A unit's recorded plans, in the order the ledger accepted them, the writes queued before the read included. */
    readonly plans: (key: { readonly repo: string; readonly run: string; readonly unit: string }) => Effect.Effect<ReadonlyArray<PlanStep>, LedgerUnavailable>
    readonly down: Effect.Effect<Option.Option<string>>
    /** What the ledger being down costs the kept writes, a clause for any reason it is down (`; …`), else "". */
    readonly costs: Effect.Effect<string>
    /** Every project's sessions on the store (the host-wide reconcile's read), made as this checkout. */
    readonly hostSessions: (filter: SessionFilter) => Effect.Effect<ReadonlyArray<SessionRow>, LedgerUnavailable>
    /**
     * Every root on the store that started a step, any project's, with its newest step start: read whatever project
     * (or none) this checkout is in. Fails when the ledger does not answer or holds more roots than one read takes.
     */
    readonly stepRoots: Effect.Effect<ReadonlyArray<StepRoot>, LedgerUnavailable>
    /** This caller leads the host-wide reconcile for the store, for its scope: waits while another caller leads. */
    readonly lead: Effect.Effect<void, never, Scope.Scope>
  }
>()("dotfiles-opencode/orchestrate/LedgerStore") {}

/** Where the plugin's ledger writes come from: its repository's name and the host's (session-reports.ts `Where`). */
export class LedgerPlace extends Context.Service<LedgerPlace, Where>()("dotfiles-opencode/orchestrate/LedgerPlace") {}

/** Where the call log's lines go, in order. Appending never fails: a lost line costs the pane a row, not the call. */
export class CallLog extends Context.Service<
  CallLog,
  { readonly append: (line: CallLine) => Effect.Effect<void> }
>()("dotfiles-opencode/orchestrate/CallLog") {}

/** What the host knows about a session. A session it cannot read answers undefined. */
export class Sessions extends Context.Service<
  Sessions,
  {
    /** The session's parent: set for a subagent's session. */
    readonly parentOf: (sessionID: string) => Effect.Effect<string | undefined>
    /** The agent the session runs as. */
    readonly agentOf: (sessionID: string) => Effect.Effect<string | undefined>
    /** Whether the session has run a turn, or is running one. A session it cannot read has not. */
    readonly startedOf: (sessionID: string, since?: number) => Effect.Effect<boolean>
    /**
     * Whether the session's last turn was stopped (interrupted) rather than ended: its last words are then no
     * hand-back, whatever an earlier turn wrote. A session it cannot read was not.
     */
    readonly stoppedOf: (sessionID: string) => Effect.Effect<boolean>
    /** When the session, a latched child that will still open, opens (epoch ms); none once it opened, was cancelled or failed. */
    readonly latchOf: (sessionID: string) => Effect.Effect<number | undefined>
    /** Whether the session is a latched child whose start was withdrawn: its mark reads cancelled. A session it cannot read was not. */
    readonly withdrawnOf: (sessionID: string) => Effect.Effect<boolean>
    /** The directory the session works in. */
    readonly directoryOf: (sessionID: string) => Effect.Effect<string | undefined>
    /** The text of the session's last answer: its newest assistant message's text parts, joined. */
    readonly lastWordsOf: (sessionID: string) => Effect.Effect<string | undefined>
    /** When the session's last turn ended (epoch ms), while no turn runs; none while it works, before it ran, or unread. */
    readonly idleSinceOf: (sessionID: string) => Effect.Effect<Option.Option<number>>
    /** The sessions whose directory is `directory` (one a lane's agent started in, or moved to); none when unread. */
    readonly inDirectory: (directory: string) => Effect.Effect<ReadonlyArray<string>>
  }
>()("dotfiles-opencode/orchestrate/Sessions") {}

/** A model the host offers: the variants it runs at, its family (such as `gpt-sol`), release (epoch ms) and status. */
export interface Offered extends ModelRef {
  /** The model the provider is asked with: another model's id when the catalog made this one a mode of it (`gpt-6.2-sol-fast` asks `gpt-6.2-sol`). */
  readonly modelID?: string
  readonly variants: ReadonlyArray<{ readonly id: string }>
  readonly family?: string
  readonly time?: { readonly released: number }
  readonly status?: string
}

/** A model reference as `Configured` holds one (pace.ts `ModelRef`). */
const ConfiguredRef = Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optionalKey(Schema.String) })

/**
 * What an agent's own config runs it on, read against the host's catalog. `Model`: exactly the model it names.
 * `Family`: the id it names is no model the host offers, so it is a family (`anthropic/claude-opus`): `newest` is
 * that family's newest model there now, none when the host offers none.
 */
export const Configured = Schema.TaggedUnion({
  Model: { ref: ConfiguredRef },
  Family: { provider: Schema.String, family: Schema.String, newest: Schema.Option(ConfiguredRef) },
})
export type Configured = typeof Configured.Type
/** The model a `Configured` runs on; none for a family with nothing offered. */
export const runsOn = Configured.match({ Model: ({ ref }) => Option.some<ModelRef>(ref), Family: ({ newest }) => Option.map(newest, (ref): ModelRef => ref) })

/** The models a new subagent of a session could run on. Anything the host cannot answer is undefined. */
export class Models extends Context.Service<
  Models,
  {
    /** The model already bound to a session, not the configured model of its agent. */
    readonly current: (sessionID: string) => Effect.Effect<Option.Option<ModelRef>>
    /**
     * The model an agent started from the session runs on, in the subagent
     * tool's order: the agent's own, else the session's, else the default.
     * An agent's own given as a family is its newest model now; none when the
     * host offers none of it, never the session's.
     */
    readonly base: (sessionID: string, agentID: string) => Effect.Effect<ModelRef | undefined>
    /**
     * What the agent's own config runs it on (`Configured`), a model or a family's newest, at the variant the config
     * names, else at `variant`, when that model offers it. None when the config names no model. With the catalog unread it is the
     * model as named: nothing then tells a family from a model.
     */
    readonly configured: (sessionID: string, agentID: string, variant?: string) => Effect.Effect<Option.Option<Configured>>
    /**
     * That model (`provider/id#variant`) at the variant the agent's own config names, else at `variant`, the role's
     * effort, when the model offers it. A variant of the parent session's is the parent's own, never the agent's.
     */
    readonly variant: (sessionID: string, agentID: string, variant: string) => Effect.Effect<string | undefined>
    /**
     * The newest model of `family` (such as `gpt-sol`) on one of `providers`
     * the session's host offers, as `provider/id#variant`, or `provider/id`
     * when it does not offer `variant`. Newest is the latest release; a
     * deprecated model is never one, nor a mode of another (a fast,
     * ultrafast or pro variant: owner, 2026-11-24).
     */
    readonly newest: (sessionID: string, providers: ReadonlyArray<string>, family: string, variant: string) => Effect.Effect<string | undefined>
    /**
     * `model` (`provider/id[#variant]`, or a family in place of the id, read as its newest) at the variant it names,
     * else at `effort`, whichever the model offers first, else bare. None when the session's host offers no such model.
     */
    readonly at: (sessionID: string, model: string, effort: Option.Option<string>) => Effect.Effect<Option.Option<string>>
    /**
     * The fast mode of `model` (`provider/id[#variant]`) the session's host offers: the catalog's `<id>-fast`, a mode
     * of the same model, at `model`'s variant when the mode offers it, bare when it does not. A fast mode is its own.
     * None when the host offers no fast mode of it (or not `model`), and for every Claude model, its fast modes too:
     * fast is Codex Sol's only (owner, 2026-11-28). Only a start that asks fast runs on one.
     */
    readonly fast: (sessionID: string, model: string) => Effect.Effect<Option.Option<string>>
    /** The model a fast mode `model` is a mode of (`provider/<its modelID>[#variant]`); none for any other model. */
    readonly standardOf: (sessionID: string, model: string) => Effect.Effect<Option.Option<string>>
  }
>()("dotfiles-opencode/orchestrate/Models") {}

/**
 * The account pool's pace for one new agent on a provider. No answer (no
 * pool, a timeout, a failure, an answer that is not a pace) is `FailedOpen`
 * with the cause, and the agent starts: it fails open.
 */
export class PoolPace extends Context.Service<
  PoolPace,
  {
    /**
     * Of `model`, when named (`claude-fable-5-2`, or `provider/id[#variant]`):
     * a window of that model's own (`7d:Fable`) holds only its starts.
     */
    /**
     * `sessionID` is the session whose start would wait: the pool asks the
     * owner there (in its tree's root) when a reset could lift the hold.
     */
    /**
     * `force`: an orchestrator's forced start (model.ts decides who may force): the pool decides it past its
     * spend-evenly lines, the month's and the week's, and nothing else.
     */
    readonly pace: (providerID: string, model?: string, sessionID?: string, force?: boolean) => Effect.Effect<PaceReply>
    /** A new agent started on the provider: the pool counts it until its spend shows. Telling never fails. */
    readonly started: (providerID: string) => Effect.Effect<void>
    readonly reserveLaunch: (providerID: string, model: string, sessionID: string, launchID: string, force?: boolean) => Effect.Effect<PaceReply>
    readonly bindLaunch: (launchID: string, sessionID: string) => Effect.Effect<void>
    /**
     * A forced start runs as `child` on the provider: its run's requests pass the pool's spend-evenly lines until it
     * ends. Telling never fails; a pool that does not answer forces nothing (the run is paced as any other).
     */
    readonly forceRun: (providerID: string, child: string) => Effect.Effect<void>
    /** A new start of `child` did not ask force: its run is paced as any other from now. Telling never fails. */
    readonly endForce: (child: string) => Effect.Effect<void>
  }
>()("dotfiles-opencode/orchestrate/PoolPace") {}

/**
 * The Codex account's pace for one new agent: the orchestrate skill's
 * admission script, asked with the model id and the role (`none` for a
 * non-role agent). Only the script's own answer holds; anything else is
 * `FailedOpen` with the cause, and fails open.
 */
export class CodexAdmission extends Context.Service<
  CodexAdmission,
  { readonly admit: (model: string, role: string) => Effect.Effect<PaceReply> }
>()("dotfiles-opencode/orchestrate/CodexAdmission") {}

/** A held subagent start, as the latch keeps it: the call as it was routed, what holds it, and when it is decided again. */
export interface LatchRequest {
  /** The parent: the session that made the call, whom the subagent's answer wakes. */
  readonly parent: string
  readonly from: string
  readonly messageID: string
  readonly callID: string
  /** The existing child a held follow-up continues; otherwise a new child is made. */
  readonly child?: string
  readonly agent: string
  readonly description: string
  readonly prompt: string
  /** `provider/id#variant`: the model the child is made on and opened on. */
  readonly model?: string
  readonly hold: Hold
  readonly why: string
  /** The pool's code of the hold, when it gave one. */
  readonly reasonCode?: string
  /** Epoch ms on the system's clock, as the wakes keep time, even under a fixed `now`. */
  readonly opensAt: number
  /** Epoch ms on the system's clock, like `opensAt`. */
  readonly recheckAt: number
  /** Kept with the latch and handed back when it opens. */
  readonly context: { readonly [key: string]: Schema.Json }
}

/** A latched start, opening: the parent's call, and the child to prompt in the background. */
export interface LatchStart {
  readonly parent: string
  readonly from: string
  readonly messageID: string
  readonly callID: string
  readonly child: string
  readonly agent: string
  readonly description: string
  readonly prompt: string
  readonly model?: string
}

/** The latch could not be kept: no wakes to keep it, or they would not. */
export class LatchRefused extends Schema.TaggedError<LatchRefused>()("LatchRefused", { reason: Schema.String }) {}

/** The latched child could not be started. */
export class StartFailed extends Schema.TaggedError<StartFailed>()("StartFailed", { message: Schema.String }) {}

/**
 * Where a held start latches, and how a latched one starts.
 * - `latch`: keep the request as a latch of its parent, with its child
 *   session made and not prompted: the latch's id and child. The keeper
 *   decides it again at `recheckAt` through the orchestrate model's `openLatch`.
 * - `start`: prompt the latched child in the background with the request's
 *   prompt, as the subagent tool starts a background subagent; its answer
 *   wakes the parent.
 */
export class Latches extends Context.Service<
  Latches,
  {
    readonly latch: (request: LatchRequest) => Effect.Effect<{ readonly id: string; readonly child: string }, LatchRefused>
    readonly start: (start: LatchStart) => Effect.Effect<void, StartFailed>
  }
>()("dotfiles-opencode/orchestrate/Latches") {}

// ── An idle root's facts (idle.ts) ──

/**
 * The steps a session started, as the call log keeps them: the unit each
 * step names, once each,
 * in the order first started. No log, a line that does not read, or a
 * start with no step gives nothing. `calls`: the session's
 * subagents and when it last started a step of each unit (ledger.ts
 * `callsIn`); none likewise. A ledger that does not answer fails each read
 * with `LedgerUnavailable`: unread is never "no steps".
 */
export class StepLog extends Context.Service<
  StepLog,
  {
    readonly units: (sessionID: string) => Effect.Effect<ReadonlyArray<string>, LedgerUnavailable>
    /** Every session that started a step of some unit, once each. */
    readonly sessions: Effect.Effect<ReadonlyArray<string>, LedgerUnavailable>
    readonly calls: (sessionID: string) => Effect.Effect<Calls, LedgerUnavailable>
  }
>()("dotfiles-opencode/orchestrate/StepLog") {}

/**
 * The orchestrate runs of the repository this plugin serves, each with its
 * units' states as the skill's status script derives them. Runs that cannot
 * be read are none: `list` answers them alone, `read` with why they could not
 * be read (`error`), so a reader tells no runs from unread ones.
 */
export class Runs extends Context.Service<
  Runs,
  {
    readonly list: Effect.Effect<ReadonlyArray<Run>>
    readonly read: Effect.Effect<{ readonly runs: ReadonlyArray<Run>; readonly error: Option.Option<string> }>
  }
>()("dotfiles-opencode/orchestrate/Runs") {}

/**
 * The default branch of a checkout, as git reads it there (local refs as they are). Never fails: what cannot be
 * read is none, or nothing.
 * - `tip`: the default branch's name (origin's `origin/HEAD`, else `main`, else `master`) and the commit `at` names
 *   (default: that branch's head); none outside a repository, with no default branch, or for a commit git does not know.
 * - `merges`: the first-parent merges of `head`, newest first, back to `base` (excluded; none: from the start), at most `limit`.
 * - `between`: every commit `head` holds and `base` does not (`git rev-list base..head`), full names: a merge's
 *   side commits too, so a unit landed by a merge and one landed by a fast-forward are both in it.
 * - `commitOf`: the full commit `rev` names in `checkout`.
 */
/** A unit lane to merge into a candidate verify checkout. */
export interface CandidateUnit {
  readonly unit: string
  readonly path: string
  readonly head: string
  readonly branch?: string
}

/** Merging a unit's lane head into the candidate verify checkout conflicted or could not fetch its commit. */
export class CandidateMergeConflict extends Schema.TaggedError<CandidateMergeConflict>()("CandidateMergeConflict", {
  unit: Schema.String,
  head: Schema.String,
  message: Schema.String,
}) {}

/** A lock file git found in a lane's repository: its path, whether it is empty, and whether a running process has it open (unknown when none could be asked). */
export const LockSeen = Schema.Struct({ path: Schema.String, empty: Schema.Boolean, held: Schema.Literals(["yes", "no", "unknown"]) })
export type LockSeen = typeof LockSeen.Type

/** A lane that did not move to its candidate: the git step that stopped, git's own error word for word, and the index lock that stood in its way, when one did. */
export class LaneStuck extends Schema.TaggedError<LaneStuck>()("LaneStuck", {
  lane: Schema.String,
  step: Schema.String,
  said: Schema.String,
  lock: Schema.optional(LockSeen),
}) {}

export class MainLine extends Context.Service<
  MainLine,
  {
    readonly tip: (checkout: string, at: Option.Option<string>) => Effect.Effect<Option.Option<{ readonly branch: string; readonly head: string }>>
    readonly merges: (checkout: string, head: string, base: Option.Option<string>, limit: number) => Effect.Effect<ReadonlyArray<Merge>>
    readonly between: (checkout: string, base: string, head: string) => Effect.Effect<ReadonlyArray<string>>
    readonly commitOf: (checkout: string, rev: string) => Effect.Effect<Option.Option<string>>
    readonly mergeCandidate: (verifyCheckout: string, base: string, units: ReadonlyArray<CandidateUnit>) => Effect.Effect<string, CandidateMergeConflict>
    /** Brings `checkout`'s view of origin up to date (`git fetch origin`); one with no origin, or a fetch that fails, keeps what it had. */
    readonly fetch: (checkout: string) => Effect.Effect<void>
    /**
     * Moves `lane`'s branch forward, fast-forward only, to `head`, the commit checked out in `from` (a verify checkout).
     * Succeeds when the lane is at `head` after, whatever git's exit said; else fails with the step and git's words.
     */
    readonly advance: (lane: string, from: string, head: string) => Effect.Effect<void, LaneStuck>
    /**
     * Whether every commit `checkout`'s `main` holds, merges aside, is one `candidate` holds (fetched from `from`, a
     * checkout at it, when `checkout` lacks it): main took nothing but the candidate's own commits.
     */
    readonly within: (checkout: string, main: string, from: string, candidate: string) => Effect.Effect<boolean>
    /**
     * Fetches origin (bounded; offline continues) for a newly made lane and moves it onto origin's default
     * branch when the local base was behind and clean of its own commits (ahead === 0); otherwise reports
     * how far the base is behind/ahead of origin (or offline).
     */
    readonly prepareLaneBase?: (lanePath: string, baseCheckout: string, branch: string) => Effect.Effect<LaneBaseSync>
  }
>()("dotfiles-opencode/orchestrate/MainLine") {}

/** Result of syncing a newly made lane against origin's default branch. */
export type LaneBaseSync =
  | { readonly kind: "no-remote" }
  | { readonly kind: "current"; readonly ref: string }
  | { readonly kind: "advanced"; readonly ref: string; readonly behind: number; readonly head: string; readonly fullHead: string }
  | { readonly kind: "behind"; readonly ref: string; readonly behind: number }
  | { readonly kind: "ahead"; readonly ref: string; readonly ahead: number }
  | { readonly kind: "diverged"; readonly ref: string; readonly behind: number; readonly ahead: number }
  | { readonly kind: "offline"; readonly ref?: string; readonly behind?: number; readonly ahead?: number }

/** Fast workspace listing read directly from work's registry and .git metadata (skipping full rifts.inspect). */
export interface FastLaneListing {
  readonly source: string
  readonly workrift: boolean
  readonly rifts: ReadonlyArray<Lane>
}

export interface FastLaneOptions {
  /** Unit names whose matching lane(s) need full metadata / fresh working-tree state. */
  readonly inspectUnits?: ReadonlyArray<string>
  /** When true (status/lost), check working-tree state for non-internal lanes; when false (lane), skip dirty checks on unrelated lanes. */
  readonly includeState?: boolean
}

/** Fast lane metadata reader: returns none when unavailable (workrift, in-memory sim), letting callers fall back to RIFT_RPC.list. */
export class LaneReader extends Context.Service<
  LaneReader,
  {
    readonly listFast: (directory: string, options: FastLaneOptions) => Effect.Effect<Option.Option<FastLaneListing>>
  }
>()("dotfiles-opencode/orchestrate/LaneReader") {}

/** A run's document: a unit's (`unit` some) or the run's own (none), by its name (run-docs.ts names them). */
export interface DocKey {
  readonly run: string
  readonly unit: Option.Option<string>
  readonly name: string
}

/** A verify batch as the plugin opens it: its run, its id (the batch's name), its round, each unit at its verified head, and its brief. */
export interface BatchOpen {
  readonly run: string
  readonly id: string
  readonly round: number
  readonly heads: ReadonlyArray<{ readonly unit: string; readonly head: string }>
  /** The batch's brief (tools.ts `candidateBatchText`): kept as the run's document named for the batch. */
  readonly text: string
}

/** A verify batch as the ledger holds it: what it was opened with, and its verdict and findings once it has them. */
export interface BatchSeen extends BatchOpen {
  readonly verdict: Option.Option<string>
  readonly findings: Option.Option<string>
  /** When its verdict was recorded, else when it was opened (epoch ms, whole seconds). */
  readonly at: number
}

/**
 * The runs' documents and verifications of the repository the plugin serves, on the host's ledger: read on every call,
 * never kept. Every read and write fails with `LedgerUnavailable` when the ledger does not answer: unread is never "none".
 * - `put`: the document's next revision; the same body as its newest again puts nothing. `get`: its newest body.
 * - `unit`: a unit's newest request and findings: its highest round's `request-<N>` and `findings-<N>`.
 * - `open`: a verify batch opened (its heads and units), its brief kept; `batch`: one by its id, in any run.
 * - `decide`: a batch's verdict and findings recorded; a batch already decided keeps its first verdict.
 * - `verified`: the newest batch with a verdict, by when that verdict was recorded.
 * - `verdictAt`: the newest accepted verdict on `unit` at exactly `head` (or at its batch's candidate), unless a
 *   newer verdict on the unit says changes or stuck.
 * - `note`: one line on the run's event log.
 */
export class RunDocs extends Context.Service<
  RunDocs,
  {
    readonly put: (key: DocKey, body: string) => Effect.Effect<void, LedgerUnavailable>
    readonly get: (key: DocKey) => Effect.Effect<Option.Option<string>, LedgerUnavailable>
    readonly unit: (run: string, unit: string) => Effect.Effect<UnitDocs, LedgerUnavailable>
    readonly open: (batch: BatchOpen) => Effect.Effect<void, LedgerUnavailable>
    readonly batch: (id: string) => Effect.Effect<Option.Option<BatchSeen>, LedgerUnavailable>
    readonly decide: (batch: { readonly run: string; readonly id: string; readonly verdict: string; readonly findings: string }) => Effect.Effect<void, LedgerUnavailable>
    readonly verified: Effect.Effect<Option.Option<Verified>, LedgerUnavailable>
    readonly verdictAt: (unit: string, head: string) => Effect.Effect<Option.Option<AcceptedVerdict>, LedgerUnavailable>
    readonly note: (run: string, line: string) => Effect.Effect<void, LedgerUnavailable>
  }
>()("dotfiles-opencode/orchestrate/RunDocs") {}
/**
 * Committed work and who is on it, as git, the files and the processes say at the call (lost.ts reads it). Never
 * fails, never fetches, never writes in a lane: what cannot be read is none, or nothing.
 * - `heads`: each wanted head against the default branch `main` (a ref or commit) of `repo`, read in `repo` with the
 *   objects of the lanes that may hold it borrowed read-only (`GIT_ALTERNATE_OBJECT_DIRECTORIES`), so a lane's commits
 *   are seen without a fetch: on it, patch-equivalent, absent (its own commits not there) or unknown; and its commit
 *   time. Only the lanes named for a head are borrowed, so a base with hundreds of lanes costs each read one store.
 * - `touchedAt`: when the lane's HEAD last moved (its HEAD reflog's last write; epoch ms).
 * - `held`: the paths of `lanes` some process has its working directory in, now.
 * - `lands`: the commit times of `main`'s first-parent line in `repo` (epoch ms), newest first, at most `limit`.
 * - `statuses`: what Ergo's `work --json list -status` says of each lane of the base `repo`, by path; none when the
 *   installed `work` does not give it (the plain list carries no status).
 */
/** A head to place, and the lanes whose objects may hold it (its own lane; none when it is gone). */
export interface Wanted {
  readonly head: string
  readonly lanes: ReadonlyArray<string>
}

export class WorkGit extends Context.Service<
  WorkGit,
  {
    readonly heads: (repo: string, main: string, wanted: ReadonlyArray<Wanted>) => Effect.Effect<ReadonlyMap<string, HeadSeen>>
    readonly touchedAt: (lane: string) => Effect.Effect<Option.Option<number>>
    readonly held: (lanes: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>>
    readonly lands: (repo: string, main: string, limit: number) => Effect.Effect<ReadonlyArray<number>>
    readonly statuses: (repo: string) => Effect.Effect<ReadonlyMap<string, LaneStatus>>
  }
>()("dotfiles-opencode/orchestrate/WorkGit") {}

/**
 * What the other plugins hold for a session: its wakes, its open questions
 * and its queue's `needs-you` and `waiting` items. A plugin that cannot be
 * asked holds nothing. `held`: the same plugins' items themselves, as a
 * compacted root's ledger lists them (ledger.ts `Held`): its queue's items
 * not done, its wakes, monitors and latches, and its jobs still running.
 */
export class RootHolds extends Context.Service<
  RootHolds,
  { readonly of: (sessionID: string) => Effect.Effect<Holds>; readonly held: (sessionID: string) => Effect.Effect<Held> }
>()("dotfiles-opencode/orchestrate/RootHolds") {}

/** The nudge could not reach the session. */
export class NudgeRefused extends Schema.TaggedError<NudgeRefused>()("NudgeRefused", { message: Schema.String }) {}

/** Steers a session with one line, marked as the nudge (`MARK`), which wakes it if idle. */
export class Steer extends Context.Service<Steer, { readonly nudge: (sessionID: string, line: string) => Effect.Effect<void, NudgeRefused> }>()(
  "dotfiles-opencode/orchestrate/Steer",
) {}

/**
 * Puts one message in a session's context for its next request, marked
 * `BRIEF_MARK`, without starting a turn: an idle session reads it with its
 * next input.
 */
export class Remind extends Context.Service<
  Remind,
  { readonly remind: (sessionID: string, note: { readonly text: string; readonly description: string }) => Effect.Effect<void, NudgeRefused> }
>()("dotfiles-opencode/orchestrate/Remind") {}

/** The kept-tail token count the host's compaction will use for a session's fold, or why it cannot be known (host-keep.ts). */
export class HostKeep extends Context.Service<
  HostKeep,
  {
    readonly tailTokens: (sessionID: string) => Effect.Effect<number, string>
  }
>()("dotfiles-opencode/orchestrate/HostKeep") {}

// ── A run's skill drift (skill-drift.ts) ──

/**
 * The orchestrate skill as installed, read from the git checkout it lives in.
 * - `version`: the newest commit that touched the skill; none when it cannot
 *   be read (no checkout, no git).
 * - `relation`: how `installed` stands to `seen`, with the subjects of the
 *   commits between them, newest first; none when it cannot be read.
 */
export class Skill extends Context.Service<
  Skill,
  {
    readonly version: Effect.Effect<string | undefined>
    readonly relation: (seen: string, installed: string) => Effect.Effect<Relation | undefined>
  }
>()("dotfiles-opencode/orchestrate/Skill") {}

/**
 * The fleet's verified target (mods/update/target.ts): what every host's update plugin installs.
 * - `record`: a batch was accepted: record the dotfiles and fork heads its brief names as verified at, both
 *   required: `text`, the brief as the ledger keeps it, else the batch file beside the verifier's `report`
 *   (`<run dir>/<batch>.md`, as a host whose orchestrator still writes batch files has it),
 *   as the verified target. Never a checkout's HEAD, never a kept commit. Never fails: it answers
 *   the outcome (`fleet.ts`), and `Refused` with why when it records nothing (a batch file that does
 *   not name both heads, a commit the checkouts or origin lack, a head behind the current target, a
 *   push refused).
 * - `covers`: whether `directory` is a checkout of the repository the fleet publishes (its origin is the dotfiles
 *   checkout's origin), or none when its origin does not read (not a git checkout, gone): then the next folder asked
 *   decides. Another repository's batch (a Bite verifier's) is none of the fleet's: never recorded, never told. A
 *   host with no checkouts covers nothing.
 */
export class Fleet extends Context.Service<
  Fleet,
  {
    readonly record: (input: { readonly report: Option.Option<string>; readonly batch: string; readonly text?: Option.Option<string>; readonly dotfiles?: Option.Option<string> }) => Effect.Effect<FleetOutcome>
    readonly covers: (directory: string) => Effect.Effect<Option.Option<boolean>>
  }
>()("dotfiles-opencode/orchestrate/Fleet") {}

// ── The heavy-check footer (heavy.ts) ──

/** The host's load or its heavy agents could not be read. */
export class HostUnread extends Schema.TaggedError<HostUnread>()("HostUnread", { reason: Schema.String }) {}

/**
 * The host the agents run their heavy checks on.
 * - `cores`: its count of cores. Never fails.
 * - `read`: its load now, and the heavy agents (implementors and verifiers) working on it now, every root's on
 *   the host, `except` (the agent being prompted, by its session) not counted. A start whose session no longer
 *   works does not count, however its log reads.
 */
export class HeavyHost extends Context.Service<
  HeavyHost,
  {
    readonly cores: Effect.Effect<number>
    readonly read: (except: Option.Option<string>) => Effect.Effect<HeavyReading, HostUnread>
  }
>()("dotfiles-opencode/orchestrate/HeavyHost") {}

// ── The commitment record (record.ts, standing.ts) ──

/**
 * The record's store could not do what was asked: busy past its timeout (another writer held it), a file it cannot
 * open, or a file of a newer version than this code writes (it then reads, and refuses every write). The caller sees
 * it; nothing is lost silently.
 */
export { RecordFailed } from "./printable.ts"

/**
 * The commitment record of one repository on this host: what its runs owe, and the history of every change.
 * - `run`: one command decided against the record as it stands, in one immediate transaction: its events appended and
 *   the rows they fold to written together, or nothing written (a refusal, a failure). Answers the events and the
 *   rows after them.
 * - `replayed`: prove an exact follow-up from the original canonical command before reading external evidence.
 *   A negative answer is advisory: `run` decides again inside its write transaction.
 * - `read`: the rows as they stand.
 * - `history`: the events about one subject, oldest first; `events`: every event, oldest first (the replay law, export).
 */
export class CommitmentRecord extends Context.Service<
  CommitmentRecord,
  {
    readonly run: (command: Command, context: RecordContext) => Effect.Effect<{ readonly events: ReadonlyArray<RecordEvent>; readonly snapshot: Snapshot }, RecordRefused | RecordFailed>
    readonly replayed: (command: Extract<Command, { _tag: "add" }>, context: RecordContext) => Effect.Effect<boolean, RecordRefused | RecordFailed>
    readonly read: Effect.Effect<Snapshot, RecordFailed>
    /** O(1) lookup of one commitment by id (with its prerequisites). Falls back to `read` when absent. */
    readonly get?: (id: string) => Effect.Effect<Option.Option<Commitment>, RecordFailed>
    /** O(open) snapshot: open commitments, their prerequisite targets, active notices, and unrouted hand-backs. */
    readonly active?: Effect.Effect<Snapshot, RecordFailed>
    /** Distinct event actors (indexed); avoids scanning and decoding the full event log. */
    readonly actors?: Effect.Effect<ReadonlyArray<string>, RecordFailed>
    /** O(1) indexed check for whether `actorId` has ever written an event to the record. */
    readonly hasActor?: (actorId: string) => Effect.Effect<boolean, RecordFailed>
    /** O(open) distinct lane paths of open commitments (or all commitments when `includeLanded` is true). */
    readonly openLanePaths?: Effect.Effect<ReadonlyArray<string>, RecordFailed>
    readonly history: (subjectKind: SubjectKind, subjectId: string) => Effect.Effect<ReadonlyArray<StoredEvent>, RecordFailed>
    readonly events: Effect.Effect<ReadonlyArray<StoredEvent>, RecordFailed>
  }
>()("dotfiles-opencode/orchestrate/CommitmentRecord") {}

/** Why the host's files do not back a reason's referent, in words that name no value. */
export { EvidenceRefused } from "./printable.ts"

/**
 * What the host's files say of a reason's referent (reasons.ts): a receipt under the checkout's evidence root, read
 * and hashed, or a declared invariant's document as git holds it at HEAD. An observation of a real port, never a
 * caller's word: the record takes what this answers, and no tool input carries it.
 */
export class Evidence extends Context.Service<
  Evidence,
  {
    readonly receipt: (checkout: string, path: string) => Effect.Effect<ReceiptSeen, EvidenceRefused>
    readonly document: (checkout: string, path: string) => Effect.Effect<DocumentRead, EvidenceRefused>
  }
>()("dotfiles-opencode/orchestrate/Evidence") {}

/** Steers a session with one note, marked `DRIFT_MARK`, which wakes it if idle. */
export class Tell extends Context.Service<
  Tell,
  { readonly tell: (sessionID: string, note: { readonly text: string; readonly description: string }) => Effect.Effect<void, NudgeRefused> }
>()("dotfiles-opencode/orchestrate/Tell") {}
