/**
 * The orchestrate rules as an OpenCode server plugin, the Claude Code hooks'
 * counterpart. The composition root: it decodes the options, builds the model
 * (`@dotfiles/opencode-orchestrate/model`) on its outside systems (its
 * `filestore/`, `opencode/` and `codex/` implementations), and answers
 * OpenCode's hooks with it.
 *
 * - Roles: the implementor, verifier and worker agents, from
 *   agents.json (the orchestrate skill's prompts, written by `bun run agents`).
 * - Orchestrator: the default and only primary agent, build's fields under its
 *   own name, with agents.json's section (the root's rules, orchestrator.md) after
 *   build's prompt. Build and plan stay defined but hidden; a root session on
 *   either runs its next input as the orchestrator (the wake hook switches it,
 *   keeping its model), and plan's mode texts leave every request (primary.ts).
 * - Guard: a subagent call with no agent, or with the general agent, runs as the
 *   lean `worker`; a former role name (`orchestrate-*`, `orchestrate-reviewer`)
 *   runs as the role. A new role subagent runs at the variant its call names,
 *   else its agent's config, else at the role's reasoning effort, when the
 *   model has one. A worker asked `#max` runs at the worker's effort
 *   unless its start says `mechanical: true`, and its answer says so. A
 *   start with `fast: true` (a field this plugin adds to the subagent tool,
 *   for when the owner asked fast), or naming a fast mode, runs on the fast
 *   mode of the model it would run on, when there is one (a Codex Sol
 *   model's; never a Claude one's, owner 2026-11-28); its answer says
 *   which. Each
 *   call is a line in a JSONL log a status pane can read.
 * - Compaction: each primary agent compacts at `WINDOW` (400k tokens) and
 *   each role at `ROLE_WINDOW` (270k), both in compaction.ts. The window is the
 *   agent's `request.settings.compactionWindow`, which the fork's automatic
 *   compaction reads. Every compaction keeps the files, the step and the
 *   user's instructions word for word; the orchestrator, and an agent the
 *   `checkpoint` option names `derived`, gets the view of its log instead.
 * - Sabbath: 15 minutes before Friday's sunset to 15 minutes after Saturday's at the configured
 *   place, no subagent starts and a running subagent's next tool call is
 *   refused so it ends its turn. The main session answers as always. A
 *   subagent's turn (a pool's wake, say) and a root's turn the server resumed
 *   after a restart make no model request in the rest until it ends
 *   (restart-hold.ts); a root's other requests go, as the owner may speak to it.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `ledgerStore`: the host's ledger store (mods/orchestrate/ledger-store.ts), where every subagent's session and every
 *   unit's moves, verdicts and lands are written; absent, the `orchestrate` binary's default (one ledger per host). A
 *   test names a scratch store.
 * - `ledgerJournal`: the file the ledger's kept writes are journaled in until they land (process/ledger-journal.ts);
 *   absent, beside a store the options name, else `~/.local/state/opencode-orchestrate/ledger-journal.jsonl`.
 * - `ledgerBinary`: the `orchestrate` binary, default `~/.local/bin/orchestrate`. One missing, too old or refused
 *   fails no call: the writes wait, and the status says `ledger unavailable: <why>` once a session.
 * - `now`: a fixed time (ISO 8601) for the Sabbath clock, for tests.
 * - `place`: `{ name, lat, lon, timeZone }` an explicit override for the Sabbath (default the place the Sabbath mod configures).
 * - `fullAgent`: true lets an untyped or general call run as asked.
 * - `indexTrigger`: test only; registers the retention index's trigger (mods/orchestrate/retention-index.ts `TRIGGER`):
 *   the location's entry written on request. Default off.
 * - `ledgerRetryMs`: test only; how soon a ledger that failed is tried again (process/ledger-store.ts); default 30 s.
 * - `codex`: `{ providers, script }`, the providers whose new subagents the
 *   Codex account's pace admits (default `["openai"]`) and the script run
 *   with `--codex --admit` (default the orchestrate skill's `budget.ts`, the
 *   one the Claude-side Codex bridge asks); `false` leaves them to the pool.
 *   With `pool: true` the pool answers first: when it paces the provider (its
 *   `paced` option), its answer is the ChatGPT account's own measure, counting
 *   every host and harness on the account, and the script answers only when
 *   the pool cannot. Without it the script alone answers.
 * - `skill`: the orchestrate skill's dir, whose git history versions it,
 *   default `~/.claude/skills/orchestrate`.
 * - `fleet`: `{ dotfiles, fork }`, the checkouts `bun run daily` installs from.
 *   An accepted verdict whose verifier ran in a checkout of either records
 *   the verified target every host's update plugin installs
 *   (`refs/fleet/verified`, git/fleet.ts). Without it nothing is recorded.
 * - `checkpoint`: `{ <agent>: "summary" | "derived" }`, how each agent's compaction makes its checkpoint. Absent for an
 *   agent: `derived` for the orchestrator, `summary` for every other (the model's summary, with the keep-list).
 *   `derived` makes it with no model call as the view of the session's log (mods/log-view/checkpoint.ts, read by
 *   checkpoint-rows.ts): what the log holds open (questions, queue, units, subagents), what ended since the checkpoint
 *   before, his turns and answers since it verbatim, and the sections no fold exists for (commitments, rules, unrouted
 *   hand-backs, alarms) as their stores answer, labelled so; all read at once under one 5 s budget, and what did not
 *   read in time stands as a named UNREAD line in its own section. Naming `summary` for the orchestrator goes back.
 *   A session resumed after its prompt cache expired starts from the same view whatever its agent's way
 *   (idle-compact asks the `CHECKPOINT_VIEW` rpc for it); a subagent's task is added where its turns leave it out.
 *
 * - Skill drift: when a root that owns a run goes idle and the installed
 *   skill is newer than the version the run last saw (the run's document
 *   `skill-seen` on the ledger), the root gets one note: the commit subjects
 *   since, its plan's "Departs from" lines, and to reconcile its plan
 *   (mods/orchestrate/skill-drift.ts).
 *   Once per version per run; a run seen first records its version silently.
 *
 * - Unit moves: a role's start (implementor, by its call's
 *   `step`, in the run it names; one with no step is refused) and its hand-back (the first line of its
 *   last answer when its session goes idle) move its unit on the host's ledger,
 *   in the run the ledger holds it in; a unit it holds in no run moves nowhere.
 *   A run's plan, a unit's spec, requests and findings, and a verify batch's
 *   brief and findings are the ledger's documents (mods/orchestrate/ledger/run-docs.ts).
 *
 * - Latch: a new subagent the Sabbath or the pace holds latches instead of
 *   being refused. The call answers at once, as a background subagent's
 *   does, saying why it waits and when it opens; the wakes plugin keeps the
 *   latch (`latch` on its RPC) as a wake of the parent's, with the child
 *   session made and not prompted, so the parent's rows show it waiting. At
 *   its time the wakes ask this plugin's opener (`OPENER`) to decide it
 *   again: still held latches again, admitted starts the child in the
 *   background through the subagent tool's own execute, and its answer wakes
 *   the parent. A pace hold is decided again at least every two minutes,
 *   since a pace may open early. With no wakes plugin the held call is
 *   refused with the hold's reason and the time it opens.
 * - No role falls back to another model: a held start latches on its own.
 *   A verifier runs on Claude Opus only and latches if held, even when continued.
 *
 * - The `orchestrate` tool (mods/orchestrate/tools.ts): lane, land, verify
 *   and status for a root that runs units. The plugin keeps no state of a run:
 *   every answer is computed at the call from the run tables (the status
 *   plugin's RPC over the skill's status.ts) and the base's workspace list
 *   (the rift RPC), so a restart or another root session gets the
 *   same answer. No batch rule refuses a call; a land of a unit the run tables
 *   show in another state than `ready` lands with a warning. What still
 *   refuses: a subagent's lane, land or verify (merge and push are the
 *   root's), a malformed input, and what the work plugin refuses. After a
 *   root's compaction it gets one message (no new turn): its status (or, when
 *   the run tables cannot be read, why and the units it started), its ledger
 *   (mods/orchestrate/ledger.ts: its queue not done, its subagents now with any
 *   unanswered hand-back, its wakes and jobs, less what the checkpoint above it
 *   says) and the re-read, and never beside an earlier one. An older config's `ledger`, `cadence`, `guard` and `drops`, and a
 *   call's `departs`, `(departs: …)` and `(folds: …)`, still decode and mean
 *   nothing.
 * - The `principles` tool (mods/orchestrate/principles.ts): list, search and
 *   get over the owner's principle skills, `principle-*\/SKILL.md` in the
 *   directory that holds the orchestrate skill (`skill`), read at each call.
 *   Roots and subagents alike.
 * - Fleet: a verifier's `accepted` hand-back records the verified target its
 *   batch file names (`fleet`), once per verdict, however often its session
 *   goes idle after. After a restart the same verdict may be read again: the
 *   ref already names its heads, so nothing is pushed (`Unchanged`).
 *
 * - Heavy footer: every implementor and verifier prompt the plugin starts (a
 *   new start, a follow-up, a latched start as it opens) ends with one footer
 *   (mods/orchestrate/heavy.ts): its heavy-check thread share, from the host's
 *   cores and the implementors and verifiers working on it then (the call
 *   log's, every root's), and that a round runs its spec's round gate only.
 *   No option turns it off.
 *
 * Each new subagent is told to the pool (`started`), which counts it on its
 * provider's pace, here and on the owner's other hosts, until its spend shows
 * in a reading.
 */
import * as DockRecord from "@dotfiles/decider/dock-record"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { dirname, join } from "node:path"
import { Agent, Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Boolean as Bool, Cause, Clock, Context, DateTime, Duration, Effect, type Fiber, FileSystem, Layer, Match, Option, Path, Predicate, Queue, Result, Schedule, Schema, SchemaGetter, type Scope, Semaphore, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { DIGEST, DigestLog } from "@dotfiles/opencode-digest/event"
import * as Relay from "@dotfiles/opencode-digest/relay"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"
import * as Digest from "./digest.ts"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { QUEUE } from "@dotfiles/opencode-queue/queue"
import { STATUS } from "@dotfiles/opencode-status/status"
import { Latch, readMark, MARK_KEY, type Mark, type Opened, OPENER } from "@dotfiles/opencode-wake/latch"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { Observation } from "../../mods/kernel/child-lifecycle.ts"
import { LaunchStatus, readLaunchStatus } from "../../mods/kernel/launch-status.ts"
import { CHILD_ROWS, readRows, type OwnerAnswer } from "../../mods/kernel/opencode/child-row.ts"
import { observedPhase } from "../../mods/kernel/opencode/subagents.ts"
import * as CodexAdmissionLive from "@dotfiles/opencode-orchestrate/codex/admission"
import * as KeptRange from "@dotfiles/opencode-orchestrate/kept-range"
import * as CompactionNotes from "@dotfiles/opencode-orchestrate/compaction-notes"
import { saidBy, WAKES_SECTION } from "./checkpoint-said.ts"
import { turnOf } from "./kept-turns.ts"
import * as CheckpointWay from "@dotfiles/opencode-orchestrate/checkpoint-way"
import { keepMessage, ROLE_WINDOW, WINDOW } from "@dotfiles/opencode-orchestrate/compaction"
import { LedgerCalls, type LedgerRefused } from "@dotfiles/opencode-orchestrate/ledger-calls"
import * as CheckpointRows from "./checkpoint-rows.ts"
import { messagesWithoutPlanMode, movedTo, REPLACED, systemWithoutPlanMode } from "@dotfiles/opencode-orchestrate/primary"
import * as CallLogLive from "@dotfiles/opencode-orchestrate/ledger/call-log"
import * as HeavyAgentsLive from "@dotfiles/opencode-orchestrate/ledger/heavy-agents"
import * as StepLogLive from "@dotfiles/opencode-orchestrate/ledger/step-log"
import * as GitLedgerPlace from "@dotfiles/opencode-orchestrate/git/ledger-place"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import * as ProcessLedgerStore from "@dotfiles/opencode-orchestrate/process/ledger-store"
import { footerFor, isHeavy, withFooter } from "@dotfiles/opencode-orchestrate/heavy"
import * as HeavyHostLive from "@dotfiles/opencode-orchestrate/node/heavy-host"
import * as GitFleet from "@dotfiles/opencode-orchestrate/git/fleet"
import * as GitLanes from "@dotfiles/opencode-orchestrate/git/lanes"
import * as GitMainLine from "@dotfiles/opencode-orchestrate/git/main-line"
import * as Repos from "@dotfiles/opencode-orchestrate/repositories"
import * as GitWorkGit from "@dotfiles/opencode-orchestrate/git/work-git"
import { type Listed as Listing, LOST, LostAsk, type LostAnswer, lostAnswer, lostNow, NOTHING, withRecordSection } from "@dotfiles/opencode-orchestrate/lost-now"
import * as PrincipleFiles from "@dotfiles/opencode-orchestrate/filestore/principles"
import * as Principles from "@dotfiles/opencode-orchestrate/principles"
import * as LedgerRunDocs from "@dotfiles/opencode-orchestrate/ledger/run-docs"
import * as MemoryRunDocs from "@dotfiles/opencode-orchestrate/memory/run-docs"
import * as SkillLive from "@dotfiles/opencode-orchestrate/git/skill"
import { Draft, IDLE, MARK, type Run as RunTable } from "@dotfiles/opencode-orchestrate/idle"
import * as Ledger from "@dotfiles/opencode-orchestrate/ledger"
import * as Model from "@dotfiles/opencode-orchestrate/model"
import { dockUnits } from "@dotfiles/opencode-orchestrate/dock-units"
import * as UnitMoves from "@dotfiles/opencode-orchestrate/unit-moves"
import * as SessionReports from "@dotfiles/opencode-orchestrate/session-reports"
import * as SessionEnds from "@dotfiles/opencode-orchestrate/session-ends"
import * as LedgerStoreData from "@dotfiles/opencode-orchestrate/ledger-store"
import * as LedgerNotice from "@dotfiles/opencode-orchestrate/ledger-notice"
import * as LedgerSettle from "@dotfiles/opencode-orchestrate/ledger-settle"
import { handBackOf } from "@dotfiles/opencode-orchestrate/unit-moves"
import * as HoldsLive from "@dotfiles/opencode-orchestrate/opencode/holds"
import * as HeldNotices from "@dotfiles/opencode-orchestrate/opencode/held-notices"
import * as SessionsHere from "@dotfiles/opencode-orchestrate/opencode/sessions-here"
import * as HostKeepLive from "@dotfiles/opencode-orchestrate/opencode/host-keep"
import * as LatchesLive from "@dotfiles/opencode-orchestrate/opencode/latches"
import * as ModelsLive from "@dotfiles/opencode-orchestrate/opencode/models"
import * as PoolPaceLive from "@dotfiles/opencode-orchestrate/opencode/pool-pace"
import * as RunsLive from "@dotfiles/opencode-orchestrate/opencode/runs"
import * as SessionsLive from "@dotfiles/opencode-orchestrate/opencode/sessions"
import * as SteerLive from "@dotfiles/opencode-orchestrate/opencode/steer"
import * as Tools from "@dotfiles/opencode-orchestrate/tools"
import { KERNEL_TIME, TimeAnswer, UNWELL_SHARE } from "@dotfiles/opencode-kernel/cell-time"
import * as PoolStatus from "@dotfiles/opencode-orchestrate/pool-status"
import * as Commitments from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { type Actor, Command as RecordCommand, openOf, type RecordEvent, REPOSITORY_RUN, type Snapshot } from "@dotfiles/opencode-orchestrate/record"
import { ingestStagedReceipts } from "@dotfiles/opencode-work/process/landing"
import { callKey as logCallKey, makeCallTracker, makeSequencer, withRecords } from "../../mods/log-view/envelope.ts"
import {
  buildCommitmentEventsRecord,
  buildGateReceiptRecords,
  buildSubagentStartRecord,
  eventsKeyOf,
  buildUnitLandRecord,
  buildUnitLaneRecord,
  buildUnitRowsRecord,
  buildUnitVerifyRecord,
  makeUnitRowsLog,
  unitRowsLine,
  withUnitRows,
} from "../../mods/log-view/orchestrate-records.ts"
import * as LogViewScan from "../../mods/log-view/scanner.ts"
import * as SessionLog from "../../mods/log-view/session-log.ts"
import type { SeenTurn } from "../../mods/log-view/checkpoint.ts"
import { quote, refOf, SECTIONS } from "../../mods/log-view/checkpoint-grammar.ts"
import type { SessionMessage } from "@opencode/schema/session-message"
import * as SharedStore from "../../mods/kernel/opencode/shared.ts"
import * as ErgoRegister from "@dotfiles/opencode-orchestrate/sqlite/ergo-register"
import { platform } from "@dotfiles/opencode-orchestrate/node/platform"
import * as RecordFileLive from "@dotfiles/opencode-orchestrate/filestore/record-file"
import * as RetentionIndex from "@dotfiles/opencode-orchestrate/retention-index"
import * as SqliteRecord from "@dotfiles/opencode-orchestrate/sqlite/record"
import * as RecordMark from "@dotfiles/opencode-orchestrate/sqlite/record-mark"
import { failureText, printed, type Printable, printable } from "@dotfiles/opencode-orchestrate/printable"
import * as Reasons from "@dotfiles/opencode-orchestrate/reasons"
import { answeredInput, decodeAnswered, decodeKept, keptSeenOf, questionSeenOf, Subagents } from "@dotfiles/opencode-orchestrate/asking"
import * as Asking from "@dotfiles/opencode-orchestrate/opencode/asking"
import * as DocumentsLive from "@dotfiles/opencode-orchestrate/node/documents"
import type { Look } from "@dotfiles/opencode-orchestrate/documents"
import { Created, Inspected, LandAnswered, Listed, RIFT_RPC, workriftName } from "@dotfiles/opencode-work/rpc"
import { samePlace } from "@dotfiles/opencode-orchestrate/opencode/sessions"
import { NOT_VERIFYING, verifyWaitOf } from "@dotfiles/opencode-orchestrate/verify-wait"
import { UNIT_WAIT, type UnitWaitQuery } from "../../mods/cache/service.ts"
import { codeOf, variantOf } from "@dotfiles/opencode-orchestrate/pace"
import { definitions, ORCHESTRATOR, orchestrator, ROLES, withSection } from "@dotfiles/opencode-orchestrate/role"
import * as RefusedSkill from "@dotfiles/opencode-orchestrate/opencode/refused-skill"
import { withShortSkills } from "@dotfiles/opencode-orchestrate/subagent-skills"
import { roleLifetime } from "@dotfiles/opencode-pool/lifetimes"
import { AGY, type Step } from "@dotfiles/opencode-orchestrate/described"
import { stepField, StepInput, UnitStep } from "@dotfiles/opencode-orchestrate/step"
import { requestHeldUntil } from "@dotfiles/opencode-orchestrate/restart-hold"
import { currentPlace } from "@dotfiles/decider/sabbath"
import { local, Place, rest } from "@dotfiles/opencode-orchestrate/sabbath"
import {
  type CallLog,
  LedgerPlace,
  LedgerStore,
  CommitmentRecord,
  Evidence,
  type CodexAdmission,
  type FastLaneOptions,
  HeavyHost,
  type LaneBaseSync,
  LaneReader,
  type Latches,
  type LatchStart,
  MainLine,
  type Models,
  type PoolPace,
  Remind,
  RootHolds,
  RunDocs,
  type LedgerUnavailable,
  type Fleet,
  HostKeep,
  Runs,
  Sessions,
  type Skill,
  type Steer,
  StepLog,
  type Tell,
  type WorkGit,
} from "@dotfiles/opencode-orchestrate/service"
import type { Status } from "@dotfiles/opencode-orchestrate/tool-call"

/** The kernel's time answer, as status reads it: an answer that does not read is no line. */
const decodeTimes = Schema.decodeUnknownOption(TimeAnswer)

/** The `orchestrate` binary whose ledger the plugin writes its subagents and units to (one ledger per host). */
export const DEFAULT_LEDGER_BINARY = join(TuiDirs.dirs().home, ".local/bin/orchestrate")
/** The orchestrate skill's Codex admission: `admit: …` exit 0, `hold: …[; opens about <time>Z]` exit 1. */
export const CODEX_BUDGET = join(TuiDirs.dirs().home, ".claude/skills/orchestrate/scripts/budget.ts")
/** The orchestrate skill as installed: a link into the dotfiles checkout, whose history versions it. */
export const SKILL_DIR = join(TuiDirs.dirs().home, ".claude/skills/orchestrate")

const SUBAGENT = "subagent"
/** The host's built-in primary agent, which the orchestrator is derived from. */
const BUILD = "build"

/**
 * An option that takes `fallback` when absent. A present value must decode.
 * `undefined` counts as absent: a host passing options in-process leaves an
 * unset one undefined, and a JSON config cannot write it.
 */
const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

/** A time as ISO 8601, read as epoch ms. */
const Instant = Schema.String.pipe(
  Schema.decodeTo(Schema.Finite, {
    decode: SchemaGetter.transform((text: string) => Date.parse(text)),
    encode: SchemaGetter.transform((ms: number) => new Date(ms).toISOString()),
  }),
)

const CODEX_DEFAULT = { providers: ["openai"], script: CODEX_BUDGET }

const Codex = Schema.Struct({
  providers: Schema.Array(Schema.String).pipe(withDefault<ReadonlyArray<string>>(CODEX_DEFAULT.providers)),
  script: Schema.String.pipe(withDefault(CODEX_DEFAULT.script)),
  pool: Schema.optional(Schema.Boolean),
})

/** Who a subagent asks unless the options say: its orchestrator. */
export const SUBAGENTS: Subagents = "orchestrator"

/** The options. An older config's `ledger`, `cadence`, `guard`, `drops` and its retired role's first-model key are extra keys, ignored as any is. */
export const Options = Schema.Struct({
  /** The ledger store: absent, the `orchestrate` binary's default, the host's one ledger; a test names a scratch one. */
  ledgerStore: Schema.optional(Schema.String),
  /** The journal of the ledger's kept writes (process/ledger-journal.ts): absent, beside a named store, else the plugin's state. */
  ledgerJournal: Schema.optional(Schema.String),
  /** The `orchestrate` binary: one missing, too old or refused leaves the plugin running, and its status says why. */
  ledgerBinary: Schema.String.pipe(withDefault(DEFAULT_LEDGER_BINARY)),
  now: Schema.optional(Instant),
  place: Schema.optional(Place),
  fullAgent: Schema.Boolean.pipe(withDefault(false)),
  indexTrigger: Schema.optional(Schema.Boolean),
  /** Test only: how soon a ledger that failed is tried again (process/ledger-store.ts `retryMs`); default 30 s. */
  ledgerRetryMs: Schema.optional(Schema.Number),
  codex: Schema.Union([Schema.Literal(false), Codex]).pipe(withDefault<false | typeof Codex.Type>(CODEX_DEFAULT)),
  skill: Schema.String.pipe(withDefault(SKILL_DIR)),
  fleet: Schema.optional(Schema.Struct({ dotfiles: Schema.String, fork: Schema.String })),
  /** Who a subagent's question goes to: its orchestrator (`ask_orchestrator`, mods/orchestrate/asking.ts), or `owner` as before. */
  subagents: Subagents.pipe(withDefault<Subagents>(SUBAGENTS)),
  /** The commitment record's SQLite file; default `$XDG_STATE_HOME/opencode-orchestrate/<repo key>.db` of this location's checkout. */
  record: Schema.optional(Schema.String),
  /** How each agent's compaction makes its checkpoint: `summary` (the model's) or `derived` (the view of its log); absent, the orchestrator's is derived and every other agent's summary (checkpoint-rows.ts checkpointWay). */
  checkpoint: Schema.optional(Schema.Record(Schema.String, Schema.Literals(["summary", "derived"]))),
})
export type Options = typeof Options.Type

/**
 * The commitment record a plugin keeps its runs' commitments in, with the reader of the evidence its reasons point at
 * (reasons.ts), on what it needs of the host: `R`, the host's files, paths and processes for the live record (the
 * fork's plugin host gives them), nothing for a stand-in.
 */
export type RecordLayer<R = never> = (ctx: Plugin.Context, options: Options) => Layer.Layer<CommitmentRecord | Evidence | RetentionIndex.RecordFile, never, R>

/** What the live record needs of the host: its files, paths and processes, as the fork's plugin host provides them. */
export type HostServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/**
 * The record on this host's file for the checkout's repository (`options.record`, else the repository's key under the
 * state dir). A file that does not open gives a record that refuses every call with why: the plugin still starts.
 */
export const liveRecord: RecordLayer<HostServices> = (ctx, options) =>
  Layer.unwrap(
    Effect.map(
      Effect.cached(
        Option.match(Option.fromUndefinedOr(options.record), {
          onSome: Effect.succeed,
          onNone: () => Effect.flatMap(SqliteRecord.keyOfCheckout(ctx.location.directory), (key) => SqliteRecord.pathOf(Option.some(TuiDirs.dirs().state), key)),
        }),
      ),
      (path) =>
        Layer.mergeAll(
          SqliteRecord.layerOrFailed(path),
          Reasons.evidenceLayer,
          Layer.unwrap(Effect.map(Effect.option(path), RecordFileLive.layer)),
        ),
    ),
  ).pipe(Layer.provide(platform))

/** A record in memory, one per plugin start: what a host with no record file (a test's) keeps. */
export const memoryRecord: RecordLayer = () => Layer.mergeAll(MemoryRecord.layer, Reasons.noEvidence, RecordFileLive.layer(Option.none()))

/** The file `options.record` names when it names one (a test's scratch file, kept across a restart), else memory. */
export const namedRecord: RecordLayer = (ctx, options) =>
  Option.match(Option.fromUndefinedOr(options.record), { onNone: () => memoryRecord(ctx, options), onSome: (record) => Layer.mergeAll(SqliteRecord.layerScratch(record), Reasons.noEvidence, RecordMark.layerScratch(record)) })

/** The outside systems the model runs on. */
export type Externals =
  | CallLog
  | Sessions
  | Models
  | HostKeep
  | PoolPace
  | CodexAdmission
  | Latches
  | StepLog
  | Runs
  | RootHolds
  | Steer
  | Skill
  | Tell
  | Remind
  | Fleet
  | MainLine
  | WorkGit

/** How much background work a session keeps of its own, as its last idle listed it. */
export type Background = (sessionID: string) => number

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
/** The sessions of one lane read for status: a lane holds a few, the newest first. */
const SESSIONS_IN_LANE = 20
/** A lane's path as the host's session list takes a directory, branded here: a value import of `@opencode/schema` stops the plugin loading in a copy of the tree (mods/queue/opencode/host.ts). */
const LaneDirectory = Schema.String.check(Schema.isStartingWith("/")).pipe(Schema.brand("AbsolutePath"))
/** A session id as the host brands it, for the reads the plugin makes of one session. */
const HostSessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type HostSession = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>
/** What the guard reads of the host's session record. */
export type StepHostSession = Pick<HostSession, "parentID" | "agent" | "outcome" | "metadata"> & {
  readonly time: Partial<Pick<HostSession["time"], "busy" | "idle">>
  readonly location: { readonly directory: string }
}

/** When the session went idle, while no turn runs: its `time.idle` at or after its `time.busy`. */
const idleSinceOf = (time: StepHostSession["time"]): Option.Option<number> => {
  const busy = Option.fromUndefinedOr(msOf(time.busy))
  return Option.filter(Option.fromUndefinedOr(msOf(time.idle)), (idle) => Option.match(busy, { onNone: () => true, onSome: (at) => at <= idle }))
}

/** A step's session as the guard reads it (SessionsLive): a stopped one is a session whose last turn was interrupted. */
export const stepSessionOf = (session: StepHostSession): SessionsLive.Session => ({
  ...(session.parentID === undefined ? {} : { parentID: session.parentID }),
  ...(session.agent === undefined ? {} : { agent: session.agent }),
  started: session.time.busy !== undefined || session.outcome !== undefined,
  ...Option.match(Option.fromUndefinedOr(msOf(session.time.busy)), { onNone: () => ({}), onSome: (busySince) => ({ busySince }) }),
  stopped: session.outcome === "interrupted",
  ...(session.metadata?.[MARK_KEY] === undefined ? {} : { latch: session.metadata[MARK_KEY] }),
  directory: session.location.directory,
  ...Option.match(idleSinceOf(session.time), { onNone: () => ({}), onSome: (idleSince) => ({ idleSince }) }),
})

/** The outside systems the filesystem and processes provide: the files the plugin keeps, git, the scripts it runs. */
export type Kept = CallLog | CodexAdmission | StepLog | Skill | Fleet | MainLine | WorkGit | HostKeep

/**
 * Whether a session works: it runs a turn (its newest start is after its last end) or keeps background work of its
 * own. A session that cannot be read does not.
 */
const aliveOf =
  (ctx: Plugin.Context, background: Background) =>
  (sessionID: string): Effect.Effect<boolean> =>
    ctx.session.get({ sessionID: sessionID as SessionID }).pipe(
      Effect.map((session) => {
        const busy = msOf(session.time.busy)
        const idle = msOf(session.time.idle)
        return (busy !== undefined && (idle === undefined || busy > idle)) || background(sessionID) > 0
      }),
      Effect.orElseSucceed(() => background(sessionID) > 0),
    )

/**
 * The host the heavy-check footer reads: its cores and load from Node's `os`, its heavy agents working now from the
 * call log (every root's on the host), each counted while its session works.
 */
export const liveHeavy = (ctx: Plugin.Context, _options: Options, background: Background): Layer.Layer<HeavyHost, never, LedgerStore> =>
  Layer.unwrap(
    Effect.map(LedgerStore, (store) =>
      HeavyHostLive.layer((except) => HeavyAgentsLive.working(HeavyAgentsLive.heavyChildren, aliveOf(ctx, background))(except).pipe(Effect.provideService(LedgerStore, store))),
    ),
  )

/** The ledger services a plugin writes to and reads: the host's one store, where its writes come from, and the runs' documents on it. */
export type LedgerServices = LedgerStore | LedgerPlace | RunDocs

/** The ledger a plugin start uses, on what it needs of the host: `R`, its paths and processes for the live one, nothing for a stand-in. */
/** What a question's nudge looks at for the documents it names (documents.ts): the host's files live; none by default. */
export type DocumentsLook<R = never> = Effect.Effect<Look, never, R>

/** The host's files, as the fork's plugin host gives the plugin its FileSystem. */
export const liveDocuments: DocumentsLook<FileSystem.FileSystem> = Effect.map(FileSystem.FileSystem, DocumentsLive.lookOn)

/** No document exists: the simulated hosts' look, so a nudge names none unless a test gives its own. */
export const noDocuments: DocumentsLook = Effect.succeed({ exists: () => Effect.succeed(false) })

export type LedgerLayer<R = never> = (ctx: Plugin.Context, options: Options) => Layer.Layer<LedgerServices, never, R>

/** The host's ledger through the `orchestrate` binary the options name, written as this checkout's repository on this host. */
export const liveLedger: LedgerLayer<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> = (ctx, options) => {
  const store = Option.fromUndefinedOr(options.ledgerStore)
  const journal = Option.fromUndefinedOr(options.ledgerJournal)
  const retryMs = Option.fromUndefinedOr(options.ledgerRetryMs)
  const place = GitLedgerPlace.layer(ctx.location.directory, HeavyHostLive.hostName())
  // The runs' documents call the same one child the store writes through, as the derived checkpoint's reads do (its
  // LedgerCalls, beside the services every ledger gives: a ledger without it reads those sections UNREAD).
  const calls = ProcessLedgerStore.callsLayer({ binary: options.ledgerBinary, store, directory: ctx.location.directory, journal, retryMs })
  const docs = LedgerRunDocs.layer.pipe(Layer.provide(Layer.merge(calls, place)))
  return Layer.mergeAll(ProcessLedgerStore.fromOptions(store, options.ledgerBinary, ctx.location.directory, journal, retryMs), place, docs, calls)
}

/** A ledger in memory, one per plugin start, as this location's folder: what a host with no binary (a test's) keeps. */
export const memoryLedgerOn =
  (docs: MemoryRunDocs.Store): LedgerLayer =>
  (ctx) =>
    Layer.mergeAll(MemoryLedgerStore.layer, Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: ctx.location.directory.split("/").at(-1) ?? "repository", host: "test" })), MemoryRunDocs.layer(docs))

/** A ledger in memory, as `memoryLedgerOn`, with no run documents to begin with. */
export const memoryLedger: LedgerLayer = (ctx, options) => memoryLedgerOn(MemoryRunDocs.empty())(ctx, options)

/**
 * The outside systems as OpenCode, the filesystem and processes provide them;
 * `start` runs a latched child through the subagent tool.
 */
export const live = (ctx: Plugin.Context, options: Options, start: LatchesLive.Start): Layer.Layer<Externals | LaneReader, never, LedgerServices> =>
  Layer.merge(
    hosted(ctx, start),
    Layer.mergeAll(
      CallLogLive.layer,
      CodexAdmissionLive.layer(options.codex === false ? CODEX_BUDGET : options.codex.script),
      StepLogLive.layer,
      HostKeepLive.layer({
        session: (sessionID) =>
          ctx.session.get({ sessionID: HostSessionID.make(sessionID) }).pipe(
            Effect.map((session) => ({ directory: session.location.directory, projectID: session.projectID })),
          ),
        channel: ctx.app.channel,
        consoleActive: ctx.integration.connection.active("opencode").pipe(
          Effect.map((connection) => Option.isSome(Option.fromUndefinedOr(connection))),
        ),
      }),
      SkillLive.layer(options.skill),
      GitFleet.layer(Option.fromNullishOr(options.fleet)),
      GitLanes.layer,
      GitMainLine.layer,
      GitWorkGit.layer,
    ),
  )

/**
 * The outside systems OpenCode provides, on the plugin's context alone: its sessions, models and steering, and the
 * pool's, the wakes', the status's, the questions' and the queue's RPC. Any host that gives the context gives these
 * (the simulated one too: sim/plugins.ts); `start` runs a latched child through the subagent tool.
 */
export const hosted = (ctx: Plugin.Context, start: LatchesLive.Start): Layer.Layer<Exclude<Externals, Kept>> =>
  Layer.mergeAll(
    SteerLive.remindLayer(synthetic(ctx)),
    SessionsLive.layer(
      (sessionID) => ctx.session.get({ sessionID: sessionID as SessionID }).pipe(Effect.map(stepSessionOf)),
      (sessionID) => ctx.session.context({ sessionID: sessionID as SessionID }),
      (directory) =>
        Effect.suspend(() => ctx.session.list({ directory: LaneDirectory.make(directory), order: "desc", limit: SESSIONS_IN_LANE })).pipe(Effect.map((page) => page.data.map((session) => session.id))),
    ),
    ModelsLive.layer({
      session: (sessionID) =>
        ctx.session.get({ sessionID: sessionID as SessionID }).pipe(
          Effect.map((session) => ({
            directory: session.location.directory,
            ...(session.model === undefined ? {} : { model: session.model }),
          })),
        ),
      agentModel: (agentID, directory) =>
        ctx.agent.get({ agentID: Agent.ID.make(agentID), location: { directory } }).pipe(Effect.map((agent) => agent.data.model)),
      defaultModel: (directory) => ctx.model.default({ location: { directory } }).pipe(Effect.map((answer) => answer.data)),
      offered: (directory) => ctx.model.list({ location: { directory } }).pipe(Effect.map((answer) => answer.data)),
    }),
    PoolPaceLive.layer(
      (input) => ctx.rpc(POOL_STATUS).pace(input),
      (input) => ctx.rpc(POOL_STATUS).started(input),
      Option.some((input) => ctx.rpc(POOL_STATUS).reserveLaunch(input)),
      Option.some((input) => ctx.rpc(POOL_STATUS).bindLaunch(input)),
      Option.some((input) => ctx.rpc(POOL_STATUS).forceRun(input)),
    ),
    LatchesLive.layer((ask) => ctx.rpc(WAKES).latch(ask), start),
    RunsLive.layer(() => ctx.rpc(STATUS).status({})),
    HoldsLive.layer({
      pending: (input) => ctx.rpc(WAKES).pending({ sessionIDs: [...input.sessionIDs] }),
      open: (input) => ctx.rpc(QUESTIONS).open({ sessionIDs: [...input.sessionIDs] }),
      queue: (input) => ctx.rpc(QUEUE).get(input),
      jobs: (input) => ctx.rpc(WAKES).jobs(input),
    }),
    SteerLive.layer(synthetic(ctx)),
    SteerLive.tellLayer(synthetic(ctx)),
  )

/** A host time (epoch ms, a Date or a DateTime) as epoch ms. */
const msOf = (time: unknown): number | undefined => {
  if (typeof time === "number") return time
  if (time instanceof Date) return time.getTime()
  if (isObject(time) && typeof time.epochMilliseconds === "number") return time.epochMilliseconds
  return undefined
}

/** A steered synthetic message, as the host's `session.synthetic` takes it. */
const synthetic = (ctx: Plugin.Context) => (input: SteerLive.Synthetic) =>
  ctx.session.synthetic({ ...input, sessionID: input.sessionID as SessionID, metadata: { ...input.metadata } } satisfies SyntheticInput)

/** The ISO 8601 instant a readable time names: rounded up to the second, as `formatNotificationTime` rounds. */
const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(Math.ceil(ms / 1000) * 1000)).replace(".000Z", "Z")

/**
 * A dated, zoned time as the model reads it at the configured place, then its ISO instant in brackets, so a model
 * that compares or computes with it reads the exact time (review of 0d76ebba: the Eastern wording dropped it).
 */
const timeOf = (ms: number, place: Place) => `${formatNotificationTime(ms, place.timeZone)} [${isoOf(ms)}]`

const whoseOf = (whose: string | undefined) => (whose === "codex" ? "the Codex account's" : "the pool's")

/** A new agy worker's prompt, opened with the protocol of the step it runs as; any other prompt as it is. */
const withProtocol = (agent: string, step: Option.Option<Step>, fresh: boolean, prompt: string): string =>
  Option.match(Option.filter(step, () => agent === AGY && fresh), { onNone: () => prompt, onSome: (role) => `${definitions[role].system}\n\n---\n\n${prompt}` })

/** What the model reads when a call is refused. */
const refusal = (tool: string, rejection: Model.StartRefusal, place: Place): Tool.Error => {
  if (rejection._tag === "StepRefused") return new Tool.Error({ message: `orchestrate: ${rejection.why}. Nothing started.`, error: rejection })
  if (rejection._tag === "StepMisplaced") return new Tool.Error({ message: `orchestrate: ${Model.misplacedStep(rejection)}. Nothing started.`, error: rejection })
  if (rejection._tag === "VerificationRequiresOpus")
    return new Tool.Error({ message: `orchestrate: ${Model.verificationRefusal(rejection)}`, error: rejection })
  if (rejection._tag === "CodexNeverImplements")
    return new Tool.Error({
      message: `orchestrate: an implementor that names no model never runs on Codex. This ${rejection.agent} would run on ${rejection.model}, and the host offers no Opus model for it. Start it again once an Opus model is offered, or name the model it should run on.`,
      error: rejection,
    })
  if (rejection._tag === "SabbathRest") {
    const then =
      tool === SUBAGENT
        ? "No agent starts now. Do not retry; start it again once work resumes."
        : "Stop now: end your turn with one line on where you stopped. Make no more tool calls."
    return new Tool.Error({ message: `${rejection.why} ${then}`, error: rejection })
  }
  if (rejection._tag === "NeverStarts")
    return new Tool.Error({
      message: `orchestrate: ${rejection.reason}. No agent starts on it and none waits for it; start it again on another model.`,
      error: rejection,
    })
  if (rejection._tag === "StillLatched")
    return new Tool.Error({
      message: `orchestrate: subagent ${rejection.child} is latched and has not started; it starts by itself at ${timeOf(rejection.opensAt, place)}, and its result wakes you. Send it nothing until then, or cancel its latch with wake_cancel and start a new one.`,
      error: rejection,
    })
  return new Tool.Error({
    message: `orchestrate: ${whoseOf(rejection.whose)} pace holds this agent. ${rejection.reason}. It opens about ${timeOf(rejection.retryAt, place)}; no latch could be kept for it (${rejection.unlatched}), so start it again after then. Do not poll.`,
    error: rejection,
  })
}

/** What a start's answer tells a kernel cell's handle as data (mods/kernel/worker/subagent-handle.ts): its note and its model, those it has. */
interface Telling {
  readonly note?: string
  readonly model?: string
}
const tellingOf = (fields: Telling): Telling =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => Predicate.isString(value) && value !== ""))

type HeldTiming = Pick<Mark, "hold" | "reason" | "reasonCode" | "opensAt"> & {
  readonly recheck: Option.Option<number>
  readonly words: string
}

/** Render a confirmed hold, or an explicit legacy Wake receipt in a standalone install. */
/**
 * A latched start's answer, as the parent reads it: what came of its force first when it asked force (`forceNote`, as a
 * started one's), then the latch, its hold's words, when it opens and what to do meanwhile.
 */
export const latchedText = (
  latched: { readonly id: string; readonly child: string; readonly latched: { readonly force?: string } },
  place: Place,
  timing: { readonly opensAt: number; readonly recheck: Option.Option<number>; readonly words: string },
): string => {
  const { opensAt, recheck, words } = timing
  return [
    ...Option.toArray(Option.map(Option.fromUndefinedOr(latched.latched.force), forceNote)),
    `The subagent is latched (sessionID: ${latched.child}, latch ${latched.id}). ${words}`,
    `It starts by itself in the background when the latch opens, about ${timeOf(opensAt, place)}${Option.getOrElse(
      Option.map(Option.filter(recheck, (at) => at < opensAt), (at) => `, or sooner: it is decided again at ${timeOf(at, place)}`),
      () => "",
    )}. You will be woken with its result, as for a background subagent.`,
    "Go on with other work, or end your turn. Do not start it again, poll or wait for it. wake_list shows the latch; wake_cancel cancels it.",
  ].join("\n")
}

const latchedResult = (latched: Model.LatchedStart, place: Place, timing: HeldTiming, observation: Option.Option<Observation>) => {
  const { hold, reason, opensAt, recheck } = timing
  const latch = {
    id: latched.id,
    hold,
    reason,
    ...codeOf(timing),
    opensAt,
    ...Option.match(recheck, { onNone: () => ({}), onSome: (recheckAt) => ({ recheckAt }) }),
    opens: new Date(opensAt).toISOString(),
    local: local(opensAt, place),
  }
  const output = latchedText(latched, place, timing)
  return {
    // `note` and `model` are what a kernel cell's handle reads of the answer (mods/kernel/worker/subagent-handle.ts).
    output: { sessionID: latched.child, status: "latched" as const, output, latch, ...tellingOf({ note: output, model: latched.latched.model }),
      ...Option.match(observation, { onNone: () => ({}), onSome: (observation) => ({ observation }) }),
    },
    content: output,
    metadata: { sessionID: latched.child, status: "latched", latch },
  }
}

const LatchChild = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const latchChild = Schema.decodeUnknownOption(LatchChild)
const recheckFrom = (mark: ReturnType<typeof readMark>) => {
  if (mark._tag === "Unreadable") return Option.none()
  return Option.fromUndefinedOr(mark.mark.recheckAt)
}
const recheckOf = (ctx: Plugin.Context, child: string) =>
  Effect.option(Effect.flatMap(Effect.fromOption(latchChild(child)), (sessionID) => ctx.session.get({ sessionID }))).pipe(
    Effect.map(Option.flatMap((info) => recheckFrom(readMark(info.metadata)))),
  )
const ownerUnavailable = Schema.is(Schema.Union([
  Schema.Struct({ type: Schema.Literal("rpc.unavailable") }),
  // The simulation host reports unregistered RPC methods with this tag.
  Schema.Struct({ _tag: Schema.Literal("RpcNotFoundError") }),
]))
const LAUNCH_OWNER_DEADLINE = "2 seconds"

const startObservation = (ctx: Plugin.Context, child: string) => ctx.rpc(CHILD_ROWS).read({ children: [child] }).pipe(
  Effect.timeout(LAUNCH_OWNER_DEADLINE),
  Effect.match({
    onFailure: (error) => ({ standalone: ownerUnavailable(error), answer: Option.none<OwnerAnswer>() }),
    onSuccess: (reply) => ({
      standalone: false,
      answer: Option.flatMap(readRows(reply), ({ rows }) =>
        Arr.findFirst(rows, (row) => row.child === child && row.observation.child === child)),
    }),
  }),
)

const launchStatus = (observation: Observation): LaunchStatus => {
  if (observation.basis !== "current") return "unknown"
  switch (observation.phase._tag) {
    case "Settled": return "completed"
    case "Latched":
    case "Held": return "latched"
    case "Unknown": return "unknown"
    case "Running":
    case "Recovering":
    case "Continuing": return "running"
  }
  return observation.phase satisfies never
}
const launchResult = (sessionID: string, answer: Option.Option<OwnerAnswer>, model?: string) => {
  const observation = Option.map(answer, ({ observation }) => observation)
  const status = Option.getOrElse(Option.map(observation, launchStatus), () => "unknown" as const)
  const phase = Option.getOrElse(Option.map(observation, observedPhase), () => "unknown (no current observation)")
  // The note the plugin running it left (an agy worker on a login whose usage is not read), first, as a held reason is.
  const note = Option.flatMap(observation, (observed) => Option.fromUndefinedOr(observed.note))
  const output = [...Option.toArray(note), `Subagent ${sessionID}: ${phase}. Do not poll or duplicate its work.`].join("\n")
  return {
    output: { sessionID, status, output, ...tellingOf({ model, ...Option.match(note, { onNone: () => ({}), onSome: (line) => ({ note: line }) }) }),
      ...Option.match(observation, { onNone: () => ({}), onSome: (observation) => ({ observation }) }),
    },
    content: output,
    metadata: { sessionID, status },
  }
}
type LaunchReply = ReturnType<typeof latchedResult> | ReturnType<typeof launchResult>
const heldAnswer = (ctx: Plugin.Context, latched: Model.LatchedStart, place: Place) => startObservation(ctx, latched.child).pipe(
  Effect.flatMap(({ standalone, answer }): Effect.Effect<LaunchReply, never> => {
    if (standalone) {
      const { hold, why, whose, opensAt } = latched.latched
      const words = hold === "sabbath" ? why : `${whoseOf(whose)} pace holds this agent: ${why}.`
      return recheckOf(ctx, latched.child).pipe(Effect.map((recheck) =>
        latchedResult(latched, place, { hold, reason: why, ...codeOf(latched.latched), opensAt, recheck, words }, Option.none())))
    }
    if (Option.isSome(answer)) {
      const { observation, mark } = answer.value
      if (launchStatus(observation) === "latched" && mark._tag === "Readable") {
        const { reason, recheckAt } = mark.mark
        const timing = { ...mark.mark, recheck: Option.fromUndefinedOr(recheckAt), words: reason }
        return Effect.succeed(latchedResult(latched, place, timing, Option.some(observation)))
      }
    }
    return Effect.succeed(launchResult(latched.child, answer, latched.latched.model))
  }),
)

/** The subagent tool's output, widened with the latched answer. */
const SubagentOutput = Schema.Struct({
  sessionID: Schema.String,
  status: LaunchStatus,
  output: Schema.String,
  latch: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      hold: Schema.Literals(["pace", "sabbath"]),
      reason: Schema.String,
      reasonCode: Schema.optionalKey(Schema.String),
      opensAt: Schema.Number,
      recheckAt: Schema.optionalKey(Schema.Number),
      opens: Schema.String,
      local: Schema.String,
    }),
  ),
  /** The host's held answer for an external agent's start (status "held"): why its plugin held it, and until when. */
  held: Schema.optionalKey(Schema.Struct({ reason: Schema.String, until: Schema.Number })),
  /** What the parent is told first of where it runs (a lowered effort, a latch), as data for a kernel cell's handle. */
  note: Schema.optionalKey(Schema.String),
  /** The model it runs on, when the guard chose one. */
  model: Schema.optionalKey(Schema.String),
  observation: Schema.optionalKey(Observation),
})

/** What the parent reads first in a lowered worker's answer: the effort it runs at, and why. */
const effortNote = (started: { readonly model?: string; readonly lowered?: string }) =>
  `orchestrate: this worker runs on ${started.model ?? "its model"} at ${Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(started.model), variantOf), () => "the model's default")} effort, not ${started.lowered}: a worker runs at ${started.lowered} only when its start says \`mechanical: true\`. Bulk model work (a critique of many images, a sweep) is a script, not a worker at ${started.lowered}.`

/** What the parent reads first in the answer of a start that asked fast: the model it runs on, and whether it is fast. */
const fastNote = (model: Option.Option<string>, fast: string) => `orchestrate: this agent runs on ${Option.getOrElse(model, () => "its model")}: ${fast}.`

/**
 * The subagent tool's `fast` field. Fast is the owner's call, per start (owner, 2026-11-24: "if the owner says
 * something like, hey, do this in fast mode"); the plugin cannot hear the owner, so the field's own description says it.
 */
const FastField = Schema.optionalKey(Schema.Boolean).annotate({
  description:
    "Only when the owner asked for fast for this work: true runs it on the fast mode of the model it would run on, a Codex Sol model's only (Claude never runs fast). A follow-up keeps its mode unless set.",
})

/**
 * The subagent tool's `force` field (owner, 2026-12-16: "allowing like a force option ... when starting subagents through
 * a pool, and then the orchestrator can be the one that decides whether to hold the line or not"). Only an orchestrator's
 * force counts (a root session's, the orchestrator agent's); a worker's is ignored and its answer says so.
 */
/** A subagent start's description, as its progress names its child (`forceChild`). */
const Described = Schema.Struct({ description: Schema.String })

const ForceField = Schema.optionalKey(Schema.Boolean).annotate({
  description:
    "Orchestrators only, default false: true lets this start, and its child's requests until it hands back or is stopped, pass the spend-evenly lines (the month's and the week's) of the pool it runs on. The hand-back is the first turn that ends with no background shell or subagent of its still running: a turn that ends to wait on one is woken by it still forced, as is one a hold ended; any other failed turn ends the force. Nothing else is passed: the 5-hour hold line, spent windows, provider refusals and every other limit still hold. A later round is forced only if it says so again. A worker's force is ignored.",
})

/** The subagent tool's `step` field: the only place a start's unit, run and round are read from. */
const StepField = Schema.optionalKey(StepInput).annotate({
  description:
    "Required for an implementor or a verifier, on every call that starts or continues one: the unit it works on, the run that holds the unit, and the round. The start moves that unit. An agy worker that runs a unit's step sends it too, with its `role`. Leave it out for any other agent. The description is free text for people: no unit, run or round is read from it.",
})

const MechanicalField = Schema.optionalKey(Schema.Boolean).annotate({
  description: "For a worker on a model at max effort only: true says the work is mechanical, so it keeps max. Without it the worker runs at its own effort.",
})

/** A message the parent reads first in a start's answer: what came of its force (call-line.ts `FORCED`, `FORCE_IGNORED`). */
const forceNote = (force: string) => `orchestrate: ${force}.`

/** A tool's input that is a struct schema (the host's subagent input is one), which fields can be added to. */
const isStruct = (input: Tool.Info["input"]): input is Schema.Struct<{ readonly [field: string]: Schema.Codec<unknown, unknown> }> =>
  Schema.isSchema(input) && "mapFields" in input && "fields" in input

/** The subagent tool's input with the guard's own fields (`step`, `mechanical`, `fast`, `force`), when the host's input is a struct; any other input is kept as it is. */
const withGuard = (input: Tool.Info["input"]): Tool.Info["input"] => {
  if (isStruct(input)) return input.mapFields((fields) => ({ ...fields, step: StepField, mechanical: MechanicalField, fast: FastField, force: ForceField }))
  return input
}

/** A started call's note, by the call it answers: a kernel cell's calls share one id, so the description is part of the key. */
const noteKey = (sessionID: string, callID: string, input: unknown) =>
  `${sessionID}/${callID}/${isObject(input) && typeof input.description === "string" ? input.description : ""}`

/** The subagent tool tells a new child this first; a latched child opens as a follow-up, so it is told here. */
const SPAWNED = "You are a subagent spawned by another session."

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

/** A rift RPC call that did not act, in the work tool's words. */
interface RiftFailed {
  readonly outcome: "failed"
  readonly message: string
}
const isRiftFailed = (answer: { readonly outcome: string }): answer is RiftFailed => answer.outcome === "failed"

type Execute = Tool.Info["execute"]
type ToolContext = Parameters<Execute>[1]

/** How long a footer waits for the host's reading before it takes the host's cores alone. */
const HEAVY_READ = "2 seconds"

/** A subagent call's prompt, when its input has one. */
const decodePrompted = Schema.decodeUnknownOption(Schema.Struct({ prompt: Schema.String }))

/** The record's actors of a land event (`orchestrate land`'s, the work tool's) and of the status's pass. */
const ORCHESTRATE_LAND = "orchestrate-land"
const WORK_LAND = "work-land"
/** How many times a land reads a ledger that is down again, a retry apart, before it gives the land's rows up. */
const LAND_READS = 20
/** How long the status waits to learn whether the host's ledger answers. */
const LEDGER_PROBE = "2 seconds"
/** How often the open rows of this host's ledger are held to what the server still runs, the first a minute after the start. */
export const SETTLE_EVERY = Duration.minutes(1)
const ORCHESTRATE_PASS = "orchestrate-pass"
/** The work plugin's tool and its alias: a land through either is a land event. */
const WORK_TOOLS: ReadonlyArray<string> = ["work", "rift"]

/** Start a finite background task with the plugin's lifetime, not the caller's. */
type ForkTask = (scope: Scope.Scope) => <A, E, R>(task: Effect.Effect<A, E, R>) => Effect.Effect<Fiber.Fiber<A, E>, never, R>

/**
 * The plugin on `externals`: the live systems in OpenCode, test layers in the seam tests. `heavy` is the host the
 * heavy-check footer reads; the plugin OpenCode loads always has it (`liveHeavy`), and only the seam tests written
 * before the footer leave it out.
 */
export const withTaskFork = (forkTask: ForkTask) => <R = never, L = never, D = never>(
  externals: (ctx: Plugin.Context, options: Options, start: LatchesLive.Start) => Layer.Layer<Externals, never, LedgerServices>,
  heavy?: (ctx: Plugin.Context, options: Options, background: Background) => Layer.Layer<HeavyHost, never, LedgerStore>,
  record: RecordLayer<R> = namedRecord,
  ledger: LedgerLayer<L> = memoryLedger,
  documents: DocumentsLook<D> = noDocuments,
) =>
  Plugin.define({
    id: "dotfiles-opencode.orchestrate",
    effect: Effect.fn("Orchestrate.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.orchestrate: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      // The configured place through the one accessor, unless a test's options name one.
      const place = Option.getOrElse(Option.fromUndefinedOr(options.place), currentPlace)
      // A subagent held by its provider past a minute is told to the session that started it, once (held-notice.ts).
      yield* HeldNotices.run(ctx, { ...HeldNotices.defaults(place), now: Option.fromUndefinedOr(options.now) })
      // Each session's background work of its own, as its last idle listed it: a step that went idle with a
      // shell still running has not ended.
      const backgrounds = new Map<string, number>()
      const ownBackground: Background = (sessionID) => backgrounds.get(sessionID) ?? 0
      // The footer of a heavy role's prompt (heavy.ts), its share read from the host as the prompt goes; `self`, the
      // agent's own session when it has one, is not counted. A reading that fails or is slow takes the host's cores
      // with no other agent working: the prompt never waits on it and the start is never refused for it.
      // The host's ledger (mods/orchestrate/ledger-store.ts), one for the plugin's life: every subagent's session, every
      // unit's moves and verdicts and lands are written there, and the dock and the footer read it. One that does not
      // answer fails nothing: its writes wait, and the status says why once a session.
      const ledgerBuilt = yield* Layer.build(ledger(ctx, options))
      // LV-2b: the units the plugin's writes move, so each record carries the rows the ledger wrote for them.
      const unitRows = yield* makeUnitRowsLog(Context.get(ledgerBuilt, LedgerStore))
      const ledgerServices = Context.add(ledgerBuilt, LedgerStore, unitRows.store)
      const ledgerLayer = Layer.succeedContext(ledgerServices)
      const ledgerStore = Context.get(ledgerServices, LedgerStore)
      const ledgerPlace = Context.get(ledgerServices, LedgerPlace)
      const host = yield* Option.match(Option.fromNullishOr(heavy), {
        onNone: () => Effect.succeedNone,
        onSome: (layer) => Layer.build(layer(ctx, options, ownBackground).pipe(Layer.provide(ledgerLayer))).pipe(Effect.map((built) => Option.some(Context.get(built, HeavyHost)))),
      })
      const footerNow = (agent: string, self: Option.Option<string>): Effect.Effect<Option.Option<string>> =>
        Option.match(
          Option.filter(host, () => isHeavy(agent)),
          {
            onNone: () => Effect.succeedNone,
            onSome: (heavyHost) =>
              heavyHost.read(self).pipe(
                Effect.map((reading) => ({ cores: reading.host.cores, working: reading.working })),
                Effect.timeout(HEAVY_READ),
                Effect.catchCause(() => heavyHost.cores.pipe(Effect.map((cores) => ({ cores, working: 0 })))),
                Effect.map(({ cores, working }) => footerFor(agent, cores, working)),
              ),
          },
        )
      /** `prompt` with the footer of `agent`'s role at its end, when it has one. */
      const footed = (agent: string, self: Option.Option<string>, prompt: string) =>
        footerNow(agent, self).pipe(Effect.map(Option.match({ onNone: () => prompt, onSome: (footer) => withFooter(prompt, footer) })))
      // The subagent tool's own execute, as the last tool transform saw it: a latched child starts through it,
      // in the background on the existing child. A latch that opens before any request since a restart listed the
      // tools lists them itself, which runs the transform.
      let subagent: Execute | undefined
      const listed = Effect.suspend(() =>
        Option.match(Option.fromUndefinedOr(subagent), { onNone: () => ctx.tool.list().pipe(Effect.ignore), onSome: () => Effect.void }),
      )
      const run = (request: LatchStart, prompt: string) =>
        Effect.suspend(() => {
          if (subagent === undefined) return Effect.fail(new Error("the subagent tool is not loaded"))
          const context: ToolContext = {
            sessionID: request.parent as ToolContext["sessionID"],
            agent: request.from as ToolContext["agent"],
            messageID: request.messageID as ToolContext["messageID"],
            id: request.callID as ToolContext["id"],
            progress: () => Effect.void,
            // A latched start runs the subagent tool alone, outside the registry: it has no other tool to call.
            tool: { call: (name) => Effect.fail(new Tool.Error({ message: `orchestrate: a latched start cannot call ${name}` })) },
          }
          return subagent(
            {
              agent: request.agent,
              description: request.description,
              prompt,
              ...(request.model === undefined ? {} : { model: request.model }),
              sessionID: request.child,
              background: true,
            },
            context,
          ).pipe(Effect.asVoid)
        })
      // A latched child's prompt gets its footer as it opens, with the share of that moment.
      const start: LatchesLive.Start = (request) =>
        footed(request.agent, Option.some(request.child), `${SPAWNED}\n${request.prompt}`).pipe(Effect.flatMap((prompt) => Effect.andThen(listed, run(request, prompt))))
      const config = {
        place: place,
        fullAgent: options.fullAgent,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.codex === false ? {} : { codex: { providers: options.codex.providers, ...(options.codex.pool === undefined ? {} : { pool: options.codex.pool }) } }),
      }
      const services = yield* Layer.build(
        Layer.mergeAll(
          Model.layer(config),
          Model.verdictLayer,
          Model.idleLayer({ place: place, ...(options.now === undefined ? {} : { now: options.now }) }),
          Model.driftLayer({ place: place, ...(options.now === undefined ? {} : { now: options.now }) }),
        ).pipe(Layer.provideMerge(externals(ctx, options, start)), Layer.provideMerge(ledgerLayer)),
      )
      const orchestrate = Context.get(services, Model.Orchestrate)
      const verdicts = Context.get(services, Model.Verdicts)
      const idleRoots = Context.get(services, Model.IdleRoots)
      const hostKeep = Context.get(services, HostKeep)
      const scope = yield* Effect.scope
      const fork = forkTask(scope)
      const sequencer = yield* makeSequencer(ctx)
      yield* sequencer.register
      const logCalls = yield* makeCallTracker()

      // An idle root with ready work is steered once per idle period (idle.ts). The decision runs on
      // the plugin's scope, so the session goes idle at once; the nudge wakes it.
      const logged = (sessionID: string) => (outcome: Model.IdleOutcome | undefined) =>
        outcome === undefined
          ? Effect.void
          : outcome._tag === "Nudged"
            ? Effect.logInfo("orchestrate: nudged an idle root").pipe(Effect.annotateLogs({ sessionID, line: outcome.line }))
            : outcome._tag === "Refused"
              ? Effect.logWarning("orchestrate: the nudge did not reach the root").pipe(Effect.annotateLogs({ sessionID, message: outcome.message }))
              : Effect.logDebug("orchestrate: no nudge").pipe(Effect.annotateLogs({ sessionID, why: outcome.why, detail: outcome.detail }))
      const background = (sessionID: string, work: Effect.Effect<Model.IdleOutcome | undefined>) =>
        work.pipe(Effect.flatMap(logged(sessionID)), Effect.ignoreCause, fork, Effect.asVoid)
      yield* ctx.session.hook("experimental.idle", (event) =>
        idleRoots.idle(event.sessionID, event.background.length).pipe(Effect.flatMap((decide) => background(event.sessionID, decide))),
      )

      // A root whose run saw an older skill is told once what changed, and to reconcile the run's rules files.
      const drifts = Context.get(services, Model.SkillDrifts)
      const driftLogged = (sessionID: string) => (outcome: Model.DriftOutcome) =>
        outcome._tag === "Told"
          ? Effect.logInfo("orchestrate: told a root its runs' skill changed").pipe(Effect.annotateLogs({ sessionID, runs: outcome.runs.join(", ") }))
          : outcome._tag === "Refused"
            ? Effect.logWarning("orchestrate: the skill note did not reach the root").pipe(Effect.annotateLogs({ sessionID, message: outcome.message }))
            : Effect.logDebug("orchestrate: no skill note").pipe(Effect.annotateLogs({ sessionID, why: outcome.why }))
      yield* ctx.session.hook("experimental.idle", (event) =>
        drifts.idle(event.sessionID).pipe(Effect.flatMap(driftLogged(event.sessionID)), Effect.ignoreCause, fork, Effect.asVoid),
      )
      // The `orchestrate` tool's reads (mods/orchestrate/tools.ts), at each call: the run tables (the status plugin's
      // RPC, through `Runs`) and the base's workspaces (the rift RPC). Its lanes, its verify checkout and
      // its land go to this location's work plugin over the rift RPC (`@dotfiles/opencode-work/rpc`). Nothing of a
      // run is kept between calls.
      const riftRpc = () => ctx.rpc(RIFT_RPC)
      const sessions = Context.get(services, Sessions)
      const runs = Context.get(services, Runs)
      const remind = Context.get(services, Remind)
      const laneReader = Context.getOption(services, LaneReader)
      const failWith = (message: string) => Effect.fail(new Tool.Error({ message }))
      const unanswered = (cause: { readonly message: string }) => new Tool.Error({ message: Tools.riftUnanswered(cause) })
      /** A rift RPC answer, or its failure's words. */
      const answeredOr = <A extends { readonly outcome: string }>(answer: A | RiftFailed): Effect.Effect<A, Tool.Error> => {
        if (isRiftFailed(answer)) return failWith(answer.message)
        return Effect.succeed(answer)
      }
      /** The warm source's Rifts, as the rift plugin lists them for the session. */
      const listLanes = (sessionID: string, source: Option.Option<string>, fastOpts?: FastLaneOptions) =>
        Effect.gen(function* () {
          const fastArg = Option.all([laneReader, Option.fromUndefinedOr(fastOpts)])
          if (Option.isSome(fastArg)) {
            const [reader, opts] = fastArg.value
            const dir = yield* Option.match(source, {
              onSome: Effect.succeed,
              onNone: () => Effect.map(sessions.directoryOf(sessionID), (d) => Option.getOrElse(Option.fromUndefinedOr(d), () => checkout)),
            })
            const fast = yield* reader.listFast(dir, opts)
            if (Option.isSome(fast)) {
              return { outcome: "answered" as const, text: "", source: fast.value.source, workrift: fast.value.workrift, rifts: fast.value.rifts }
            }
          }
          return yield* riftRpc().list(Option.match(source, { onNone: () => ({ sessionID }), onSome: (directory) => ({ sessionID, source: directory }) })).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Listed)),
            Effect.mapError(unanswered),
            Effect.flatMap(answeredOr),
          )
        })
      /** The Rifts as status reads them, with their base: none when the rift plugin does not answer, so status still answers the tables. */
      const lanesNow = (sessionID: string, fastOpts: FastLaneOptions = { includeState: true }): Effect.Effect<Listing> =>
        Effect.suspend(() => listLanes(sessionID, Option.none(), fastOpts)).pipe(
          Effect.map((listed): Listing => ({ source: Option.some(listed.source), rifts: listed.rifts, workrift: listed.workrift })),
          Effect.catchCause(() => Effect.succeed<Listing>({ source: Option.none(), rifts: [], workrift: false })),
        )
      /** Every repository the lanes at `paths` are in, the session's own first (repositories.ts). */
      const reposAt = (sessionID: string, paths: ReadonlyArray<string>, fastOpts?: FastLaneOptions) =>
        Repos.lanesAcross(
          (source) => Effect.map(listLanes(sessionID, source, fastOpts), (listed): Repos.Listing => ({ source: listed.source, rifts: listed.rifts, workrift: listed.workrift })),
          paths,
        )
      /**
       * Every repository the open units are in: the session's own, and the one each unit's lane is a workspace of, from
       * the lane path its lane move recorded (the commitment record's `lane`). A record that does not read names no
       * lane, and the session's own repository is listed alone.
       */
      const reposOf = (sessionID: string, fastOpts?: FastLaneOptions) =>
        Option.getOrElse(Option.fromUndefinedOr(commitments.openLanePaths), () => Effect.map(commitments.read, (snapshot) => Repos.lanePathsOf(snapshot, false))).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.flatMap((paths) => reposAt(sessionID, paths, fastOpts)),
        )
      type AcrossLanes = { readonly listing: Listing; readonly repos: Option.Option<Repos.Repositories> }
      const homeListingOf = (across: AcrossLanes): Listing =>
        Option.match(across.repos, {
          onNone: () => across.listing,
          onSome: (repos) => ({ source: Option.some(repos.home.source), rifts: repos.home.rifts, workrift: repos.home.workrift }),
        })
      /** Every repository's lanes as one list with the session's own base, as status reads them: none when the rift plugin does not answer. */
      const allLanesNow = (sessionID: string, repos: Effect.Effect<Repos.Repositories, Tool.Error> = reposOf(sessionID, { includeState: true })): Effect.Effect<AcrossLanes> =>
        Effect.suspend(() => repos).pipe(
          Effect.map((repos) => ({ listing: { source: Option.some(repos.home.source), rifts: Repos.lanesIn(repos), workrift: repos.home.workrift } satisfies Listing, repos: Option.some(repos) })),
          Effect.catchCause(() => Effect.succeed({ listing: { source: Option.none(), rifts: [], workrift: false } satisfies Listing, repos: Option.none<Repos.Repositories>() })),
        )
      // The default branch and the runs' files (tools.ts `MainSince`, `UnitFiles`), read at each call in this
      // location's checkout: nothing of them is kept between calls.
      const mainLine = Context.get(services, MainLine)
      const runDocs = Context.get(services, RunDocs)
      const checkout = ctx.location.directory
      // The commitment record (mods/orchestrate/record.ts): this repository's file on this host, opened for the
      // plugin's life; every read and write is a call's own, and nothing of it is kept here.
      const recordServices = yield* Layer.build(record(ctx, options))
      // Each change of the record touches the change mark, advances `writeGen`, and wakes the coalesced background
      // publisher (IndexPublish.tla): writes return immediately without queuing behind `publishIndex`, the publisher
      // stamps before reading and re-loops if a newer write arrived, and clean shutdown flushes any pending write.
      let writeGen = 0
      let publishedGen = 0
      const indexWake = yield* Queue.dropping<boolean>(1)
      const recorded = Context.get(recordServices, CommitmentRecord)
      const recordFileOf = Context.get(recordServices, RetentionIndex.RecordFile)
      const commitments = CommitmentRecord.of({
        ...recorded,
        run: (command, context) =>
          Effect.tap(recorded.run(command, context), () =>
            recordFileOf.touch.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  writeGen += 1
                  Queue.offerUnsafe(indexWake, true)
                }),
              ),
            ),
          ),
      })
      const activeOrRead = Option.getOrElse(Option.fromUndefinedOr(commitments.active), () => commitments.read)
      /** Defect-safe active snapshot read for non-fatal pre-reads: defects stay inside `recordProblem` where they are redacted. */
      const safeActive = activeOrRead.pipe(
        Effect.map(Option.some),
        Effect.catchCause((cause) => Bool.match(Cause.hasInterruptsOnly(cause), { onTrue: () => Effect.interrupt, onFalse: () => Effect.succeedNone })),
      )
      // What the host's files say of a reason's referent: a receipt, a declared invariant's document (reasons.ts).
      const evidence = Context.get(recordServices, Evidence)
      const warnRecord = (title: Printable, detail: Printable) => Effect.logWarning(title, detail)
      // The session's dock record (decider/dock-record.ts), one change at a time: the dock reads a unit's verify and
      // landed stages from it, whenever its TUI opened. A record that could not be written fails nothing.
      const dockLock = yield* Semaphore.make(1)
      const dockRecorded = (sessionID: string, change: DockRecord.DockChange) =>
        dockLock.withPermits(1)(
          Effect.fromOption(latchChild(sessionID)).pipe(
            Effect.flatMap((id) =>
              ctx.session.get({ sessionID: id }).pipe(
                Effect.flatMap((session) => ctx.session.update({ sessionID: id, metadata: DockRecord.metadataWith(Option.getOrElse(Option.fromUndefinedOr(session.metadata), () => ({})), change) })),
              ),
            ),
            Effect.asVoid,
            Effect.mapError(() => printable("its session could not be read or updated")),
            Effect.catchCause((cause) => warnRecord(printable("orchestrate: the dock record was not written"), failureText(cause))),
          ),
        )
      const recordFailure = (cause: Cause.Cause<Printable>) => Effect.fail(failureText(cause))
      const recordProblem = <A, B, R>(work: Effect.Effect<A, Printable, R>, report: (why: Printable) => Effect.Effect<B>) =>
        Effect.catchCause(work, (cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
          return report(failureText(cause))
        })
      /** The facts a standing needs, read now: the default branch's commits, and the owners whose lane is gone. */
      const factsWith = (sessionID: string, snapshot: Snapshot, prelisted?: AcrossLanes) =>
        Effect.gen(function* () {
          // A unit's head lands in the repository its lane is in, landed lanes' too: the session's own, and each other one.
          const across = yield* Option.match(Option.fromUndefinedOr(prelisted), {
            onSome: Effect.succeed,
            onNone: () => allLanesNow(sessionID, reposAt(sessionID, Repos.lanePathsOf(snapshot, true), { includeState: true })),
          })
          const listed = across.listing
          const lanes = Option.as(listed.source, { rifts: listed.rifts, workrift: listed.workrift })
          const now = yield* Clock.currentTimeMillis
          const checkouts = Option.match(across.repos, { onNone: () => [checkout], onSome: (repos) => Repos.checkoutsOf(repos, checkout) })
          return yield* Commitments.factsAcross(mainLine, checkouts, (owners) => Effect.succeed(Commitments.goneOf(owners, lanes)), snapshot, now)
        })
      const factsNow = (sessionID: string, snapshot: Snapshot) => factsWith(sessionID, snapshot)
      /**
       * The record's section and its keys, read for `sessionID`; a record that does not read says so. With `pass` (the
       * status), the claims standing are weighed first (`Commitments.passed`): a claimed head git now has on the default
       * branch lands. No read claims a commit.
       */
      const recordSection = (sessionID: string, pass: boolean, prelisted?: AcrossLanes, preSnapshot?: Snapshot) => recordProblem(
        Effect.gen(function* () {
          const snapshot = yield* Bool.match(pass, {
            onTrue: () => passNow(sessionID, prelisted),
            onFalse: () => Option.match(Option.fromUndefinedOr(preSnapshot), { onSome: Effect.succeed, onNone: () => activeOrRead }),
          })
          const listed = Commitments.listedOf(snapshot, yield* factsWith(sessionID, snapshot, prelisted))
          return { lines: Commitments.sectionOf(listed), keys: Commitments.sectionKeys(listed) }
        }).pipe(Effect.mapError((failed) => failed.message)),
        (why) => warnRecord(printable("orchestrate: the commitment record did not read"), why).pipe(
          Effect.as({ lines: [printed`Commitments: the record did not read: ${why}`], keys: ["record-unread"] }),
        ),
      )
      // The run's facts go to the digest through its RPC, held while the digest plugin is not up (cmd/orchestrate/digest.ts).
      const digest = Digest.make(Context.get(yield* Layer.build(Relay.layer((line) => ctx.rpc(DIGEST).append({ line }))), DigestLog), checkout)
      /** The run `unit` is in: the one the host's ledger holds it in, else the first of the run tables that holds it. */
      const runOf = (unit: string, tables: ReadonlyArray<RunTable>) =>
        ledgerStore.units(ledgerPlace.repo).pipe(
          Effect.map((rows) =>
            Option.orElse(UnitMoves.runHolding(rows, unit), () => Option.map(Arr.findFirst(tables, (run) => run.units.some((each) => each.unit === unit)), (run) => run.name)),
          ),
        )
      /** Lost work (lost-now.ts): the lines status puts first, and how long their read took, logged. */
      // Who was told lost work could not be read, and why: once a session for each reason.
      const lostToldIn = new Set<string>()
      const lostOf = (sessionID: string, tables: ReadonlyArray<RunTable>, listed: Listing, now: number) =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis
          // Lost work the ledger cannot read is said to be unread, never left out as if nothing were lost.
          const lines = yield* lostNow(sessionID, checkout, tables, listed, now).pipe(
            Effect.provideContext(services),
            Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.succeed(LedgerNotice.lostUnreadOf(lostToldIn, sessionID, unavailable.reason))),
          )
          const ms = (yield* Clock.currentTimeMillis) - started
          yield* Effect.logInfo("orchestrate: read lost work for status").pipe(Effect.annotateLogs({ sessionID, lanes: listed.rifts.length, lines: lines.length, ms }))
          return lines
        })
      interface SharedLostContext {
        readonly tables: ReadonlyArray<RunTable>
        readonly homeListing: Listing
        readonly actors: Option.Option<ReadonlySet<string>>
        readonly section: { readonly lines: ReadonlyArray<Printable>; readonly keys: ReadonlyArray<string> }
      }
      /**
       * The queue check's ask (`LOST`): the same lists status starts with, for a root that started a unit's step (its
       * lanes listed only then), and the commits its queue names that are due. Nothing when it cannot be read.
       */
      const lostRead = (ask: LostAsk, shared?: SharedLostContext) =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis
          // An unread step log leaves the answer incomplete (never "runs no unit"): retention then keeps the tree.
          const stepped = yield* Effect.result(stepLog.units(ask.sessionID))
          const orchestrates = Result.isSuccess(stepped) && stepped.success.length > 0
          const sharedOpt = Option.fromUndefinedOr(shared)
          const tables = yield* Option.match(sharedOpt, { onNone: () => runs.list, onSome: (s) => Effect.succeed(s.tables) })
          const listed = yield* Match.value(orchestrates).pipe(
            Match.when(true, () => Option.match(sharedOpt, { onNone: () => lanesNow(ask.sessionID, { includeState: true }), onSome: (s) => Effect.succeed(s.homeListing) })),
            Match.orElse(() => Effect.succeed<Listing>({ source: Option.none(), rifts: [], workrift: false })),
          )
          const answered = yield* Effect.result(lostAnswer(ask.sessionID, checkout, tables, listed, started, ask.hashes).pipe(Effect.provideContext(services)))
          const lost = Result.getOrElse(answered, () => NOTHING)
          // The record's section, to a root that runs units or has written to the record.
          const wroteCheck = yield* Option.match(sharedOpt, {
            onSome: (s) => Effect.succeed(Option.map(s.actors, (set) => set.has(ask.sessionID))),
            onNone: () =>
              Effect.option(
                Option.match(Option.fromUndefinedOr(commitments.hasActor), {
                  onNone: () => Effect.map(commitments.events, (all) => all.some((event) => event.actor.id === ask.sessionID)),
                  onSome: (has) => has(ask.sessionID),
                }),
              ),
          })
          const writes = Option.getOrElse(wroteCheck, () => false)
          const whole = yield* Match.value(orchestrates || writes).pipe(
            Match.when(true, () =>
              Effect.map(
                Option.match(sharedOpt, { onNone: () => recordSection(ask.sessionID, false), onSome: (s) => Effect.succeed(s.section) }),
                (section) => withRecordSection(lost, section),
              ),
            ),
            Match.orElse(() => Effect.succeed(lost)),
          )
          // Complete (`LostAnswer.complete`) only when every read behind it succeeded: the record's events, and for a
          // root that runs units its lanes and lost lists. A root that runs none reads no lane, and its commit reasons
          // name only the `hashes` it asked for.
          const read = Option.isSome(wroteCheck) && Result.isSuccess(stepped) && Result.isSuccess(answered) && Bool.match(orchestrates, {
            onTrue: () => Option.isSome(listed.source) && lost.complete === true,
            onFalse: () => ask.hashes.length === 0 || lost.complete === true,
          })
          const answer: LostAnswer = {
            lines: whole.lines,
            keys: whole.keys,
            hashes: whole.hashes,
            ...Bool.match(read, { onTrue: () => ({ complete: true as const }), onFalse: () => ({}) }),
            covers: { location: checkout },
          }
          return { answer, lanes: listed.rifts.length, ms: (yield* Clock.currentTimeMillis) - started }
        })
      const lostAsked = (ask: LostAsk) =>
        Effect.tap(lostRead(ask), (read) =>
          Effect.logInfo("orchestrate: read lost work for the queue check").pipe(
            Effect.annotateLogs({ sessionID: ask.sessionID, lanes: read.lanes, hashes: ask.hashes.length, lines: read.answer.lines.length, ms: read.ms }),
          ),
        ).pipe(Effect.map((read) => read.answer))
      /** Pool quota rows (Claude, OpenAI and Antigravity per group) for status and land; bounded to 500 ms so a pool restart never stalls status, empty when absent or unreadable. */
      const poolQuotaRows = Effect.gen(function* () {
        const client = ctx.rpc(POOL_STATUS)
        const [pools, agy] = yield* Effect.all(
          [
            Effect.suspend(() => client.status({})).pipe(
              Effect.timeoutOption("500 millis"),
              Effect.map((answer) => Option.flatMap(answer, PoolStatus.decodePools)),
              Effect.catchCause(() => Effect.succeed(Option.none<PoolStatus.PoolSnapshot>())),
            ),
            Effect.suspend(() => client.antigravity({})).pipe(
              Effect.timeoutOption("500 millis"),
              Effect.map((answer) => Option.flatMap(answer, PoolStatus.decodeAntigravity)),
              Effect.catchCause(() => Effect.succeed(Option.none<PoolStatus.AntigravitySnapshot>())),
            ),
          ],
          { concurrency: 2 },
        )
        return PoolStatus.poolStatusRows(pools, agy, PROVIDERS)
      })

      // A ledger that does not answer is said once a session for each cause, in its status (ledger-notice.ts); its writes
      // wait and are tried again, and the next read tries again.
      const ledgerToldIn = new Set<string>()
      /** The status's ledger line: "ledger unavailable: <reason>" (or "no project: <why>"), the first time a session's status finds it down for that reason. */
      const ledgerNotice = (sessionID: string) => Effect.map(LedgerNotice.whyDown(ledgerStore, ledgerPlace.repo, LEDGER_PROBE), (down) => LedgerNotice.noticeOf(ledgerToldIn, sessionID, down))
      /** Status: lost work first (lost-now.ts), then the run tables, each open unit's lane, the caller's hour in cells, commitments and pool rows. */
      const status = (sessionID: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          // Read the O(open) commitment snapshot first (~0.3 ms), then run every independent read (run tables,
          // single lane listing, pool quota, cell time, ledger probe) in parallel and share the listing across all consumers.
          const activeSnap = yield* safeActive
          const lanePaths = Option.match(activeSnap, { onNone: () => [], onSome: (snap) => Repos.lanePathsOf(snap, false) })
          const [tables, across, quota, cells, notice] = yield* Effect.all(
            [
              runs.list,
              allLanesNow(sessionID, reposAt(sessionID, lanePaths, { includeState: true })),
              poolQuotaRows,
              // The caller's hour in cells, from the kernel: bounded so it never slows status; no answer, no line.
              Effect.suspend(() => ctx.rpc(KERNEL_TIME).time({ sessionIDs: [sessionID] })).pipe(
                Effect.timeoutOption("500 millis"),
                Effect.catchCause(() => Effect.succeedNone),
                Effect.map((answer) => Tools.cellTimeLines(Option.map(Option.flatMap(answer, decodeTimes), (read) => read.times), Math.round(UNWELL_SHARE * 100))),
              ),
              ledgerNotice(sessionID),
            ],
            { concurrency: "unbounded" },
          )
          const listed = across.listing
          const homeListing = homeListingOf(across)
          const [lost, accepted, section] = yield* Effect.all(
            [
              lostOf(sessionID, tables, homeListing, now),
              // A ledger that does not answer reads no verdict here; the status's ledger line says it is down.
              acceptedOf(tables, listed.rifts, listed.workrift).pipe(Effect.orElseSucceed(() => new Map<string, Tools.AcceptedVerdict>())),
              recordSection(sessionID, true, across, Option.getOrUndefined(activeSnap)),
            ],
            { concurrency: "unbounded" },
          )
          const answer = Match.value(tables.some((run) => run.units.length > 0)).pipe(
            Match.when(true, () => Tools.statusAnswer(tables, listed.rifts, listed.workrift, accepted)),
            Match.orElse(() => Tools.statusAnswer([], [], false, accepted)),
          )
          return [...notice, ...lost, answer, ...cells, ...section.lines, ...quota].join("\n")
        })

      // A root that compacted is told its status, its ledger and the re-read, once per compaction, by this location's
      // copy only, when it runs units: it started a step of a unit (the call log's steps, as the idle steer reads
      // them), whatever the run tables say. Tables that cannot be read give way to the error and the units it started
      // (Ledger.unreadTables), never to silence. A subagent, and a root that started no step, are told nothing.
      // The checkpoint the note follows is read first, so the note says only what that text does not; one note is on its
      // way at a time, and never one of an older compaction (compaction-notes.ts, CompactionNote.tla).
      const told = new Set<string>()
      const notes = CompactionNotes.make()
      const stepLog = Context.get(services, StepLog)
      const holds = Context.get(services, RootHolds)
      /** A subagent of the root as the ledger shows it, read from its session; none when it is neither running, latched nor waiting on the root. */
      const subagentNow = (child: Ledger.Child, units: Ledger.Calls["units"], open: (unit: string) => boolean): Effect.Effect<Option.Option<Ledger.SubagentNow>> =>
        Effect.gen(function* () {
          const opensAt = Option.fromUndefinedOr(yield* sessions.latchOf(child.child))
          if (Option.isSome(opensAt)) return Option.some(Ledger.SubagentNow.cases.Latched.make({ child, opensAt: opensAt.value }))
          const idleSince = Option.filter(yield* sessions.idleSinceOf(child.child), () => ownBackground(child.child) === 0)
          if (Option.isNone(idleSince)) {
            const started = yield* sessions.startedOf(child.child)
            return Option.map(Option.liftPredicate(child, () => started), (running) => Ledger.SubagentNow.cases.Running.make({ child: running }))
          }
          const said = Option.getOrElse(Option.fromUndefinedOr(yield* sessions.lastWordsOf(child.child)), () => "")
          const handBack = Option.fromUndefinedOr(handBackOf(child.agent, said))
          const first = Option.getOrElse(Arr.findFirst(said.split("\n"), (line) => line.trim() !== ""), () => "").trim()
          return Option.map(
            Option.liftPredicate(child, () => Ledger.unanswered(child, idleSince.value, handBack, units, open)),
            (waiting) => Ledger.SubagentNow.cases.Unanswered.make({ child: waiting, idleSince: idleSince.value, said: first }),
          )
        })
      const ledgerOf = (sessionID: string, tables: ReadonlyArray<RunTable>, unread: boolean, checkpoint: string) =>
        Effect.gen(function* () {
          const calls = yield* stepLog.calls(sessionID)
          // A unit a table holds is open unless closed; one no table holds is open only while some run did not read.
          const open = (unit: string) =>
            Option.match(Arr.findFirst(tables.flatMap((run) => run.units), (each) => each.unit === unit), {
              onNone: () => unread,
              onSome: (each) => !Ledger.closed(each.state),
            })
          const started = yield* Clock.currentTimeMillis
          const children = Ledger.childrenToRead(calls, started)
          const now = yield* Effect.forEach(children, (child) => subagentNow(child, calls.units, open), { concurrency: 8 })
          const ms = (yield* Clock.currentTimeMillis) - started
          yield* Effect.logInfo("orchestrate: read a compacted root's subagents for its ledger").pipe(
            Effect.annotateLogs({ sessionID, subagents: calls.children.length, read: children.length, ms }),
          )
          const held = yield* holds.held(sessionID)
          return Ledger.ledgerText(held, now.flatMap(Option.toArray), saidBy(checkpoint))
        })
      const tellCompacted = Effect.fn("Orchestrate.compacted")(function* (sessionID: string, compaction: string, checkpoint: string) {
        const skipped = (why: string) => Effect.logInfo(`orchestrate: no compaction note: ${why}`).pipe(Effect.annotateLogs({ sessionID }))
        if (Predicate.isNotUndefined(yield* sessions.parentOf(sessionID))) return yield* skipped("a subagent")
        // A root whose steps the ledger cannot read gets no note: what it runs is not known; the log says why, and the
        // root's status names the ledger's outage itself.
        const stepped = yield* Effect.result(stepLog.units(sessionID))
        if (Result.isFailure(stepped)) return yield* skipped(`the ledger could not be read: ${stepped.failure.reason}`)
        const started = stepped.success
        if (started.length === 0) return yield* skipped("it started no unit's step")
        const read = yield* runs.read
        // The runs that read give their status; a run that did not adds the error and the root's units before it.
        const listed = (yield* allLanesNow(sessionID)).listing
        // Lost work first, as status says it: a compaction is when a ready hand-back is most easily forgotten.
        const lost = yield* lostOf(sessionID, read.runs, yield* lanesNow(sessionID), yield* Clock.currentTimeMillis)
        const answer = [...lost, Tools.statusAnswer(read.runs, listed.rifts, listed.workrift)].join("\n")
        const status = yield* Option.match(read.error, {
          onSome: (error) =>
            Effect.logWarning("orchestrate: run tables did not read; the compaction note gives the error and the root's units").pipe(
              Effect.annotateLogs({ sessionID, error }),
              Effect.as([Ledger.unreadTables(error, started), ...Arr.filter([answer], () => read.runs.length > 0)].join("\n\n")),
            ),
          onNone: () => Effect.succeed(answer),
        })
        const ledger = yield* ledgerOf(sessionID, read.runs, Option.isSome(read.error), checkpoint).pipe(
          Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.succeed(`Subagents: not read, the ledger could not be read: ${unavailable.reason}`)),
        )
        if (!notes.sending(sessionID, compaction)) return yield* skipped("a newer compaction ended")
        yield* remind.remind(sessionID, { text: Tools.compactedNote(`${status}\n\n${ledger}`), description: Tools.COMPACTED_DESCRIPTION }).pipe(
          Effect.andThen(Effect.logInfo("orchestrate: told a compacted root its status").pipe(Effect.annotateLogs({ sessionID }))),
          Effect.catch((refused) =>
            Effect.sync(() => notes.refused(sessionID)).pipe(
              Effect.andThen(Effect.logWarning("orchestrate: the compaction note did not reach the root").pipe(Effect.annotateLogs({ sessionID, message: refused.message }))),
            ),
          ),
        )
      })
      const compacted = (id: string, sessionID: string, checkpoint: string) => {
        if (told.has(id)) return Effect.void
        told.add(id)
        if (!notes.ended(sessionID, id)) return Effect.logInfo("orchestrate: no compaction note: the one before is on its way").pipe(Effect.annotateLogs({ sessionID }))
        return ctx.session.get({ sessionID: sessionID as SessionID }).pipe(
          Effect.flatMap((session) =>
            samePlace(
              { directory: session.location.directory, workspaceID: session.location.workspaceID },
              { directory: ctx.location.directory, workspaceID: ctx.location.workspaceID },
            )
              ? tellCompacted(sessionID, id, checkpoint)
              : Effect.void,
          ),
          Effect.ignoreCause,
          fork,
          Effect.asVoid,
        )
      }
      /** A session the host holds, by an id as the ledger or an event says it. */
      const hostSession = (id: string) => Effect.flatMap(Effect.fromOption(latchChild(id)), (sessionID) => ctx.session.get({ sessionID }))
      /** A child's run on its row: the host names its parent; a root's run is no row's. */
      const childRun = (sessionID: string, execution: SessionEnds.Execution) =>
        hostSession(sessionID).pipe(
          Effect.flatMap((session) =>
            Effect.forEach(Option.toArray(Option.fromUndefinedOr(session.parentID)), (parent) =>
              Effect.flatMap(Clock.currentTimeMillis, (at) => ledgerStore.write(SessionEnds.executionWrites(ledgerPlace, sessionID, parent, at, execution))),
            { discard: true }),
          ),
          Effect.ignore,
        )
      // The server process's start: a run begun before it, with no end, is no run of this process (session-ends.ts).
      const since = SessionEnds.processStart()
      /** The host's record of an open row's session: none when neither it nor its parent is this server's to answer for. */
      const hostRunOfRow = (row: LedgerStoreData.SessionRow) =>
        hostSession(row.id).pipe(
          Effect.map((session) =>
            Option.some(
              SessionEnds.hostRunOfSession(session, since),
            ),
          ),
          Effect.catch(() =>
            Effect.forEach(Option.toArray(row.parent), (parent) => hostSession(parent).pipe(Effect.option)).pipe(
              Effect.map((parents) => Option.map(Arr.findFirst(parents, Option.isSome), () => SessionEnds.HostRun.cases.Gone.make({}))),
            ),
          ),
        )
      // Every open row of this host the server no longer runs ends (session-ends.ts `settledWrites`), in every project
      // on the store: a minute after the start, so a run the server resumes is running again first, and every minute
      // after. The store is one per host, so the pass is one per server process: the location that leads the shared
      // client (`lead`, the first in a project to ask; the next takes over when it ends) reads every project's open
      // rows and ends each by its id. A row is this server's when its session is in this server's own session store
      // (`hostRunOfRow`): the ledger's row names only the host, which two servers on one machine share, so a row of
      // another server on the same store, whose session this server does not hold, is left as it is.
      const settlePass = LedgerSettle.settlePass(ledgerPlace.host, hostRunOfRow).pipe(Effect.provideService(LedgerStore, ledgerStore))
      yield* Effect.gen(function* () {
        // A checkout in a project first: the pass's writes are made as it. One in none asks again each pass.
        const inProject = ledgerStore.hostSessions(LedgerStoreData.sessionsWhere({ id: "" })).pipe(
          Effect.as(true),
          Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.succeed(unavailable.noProject !== true)),
        )
        yield* inProject.pipe(Effect.repeat({ until: (yes) => yes, schedule: Schedule.spaced(SETTLE_EVERY) }))
        yield* ledgerStore.lead
        yield* settlePass.pipe(Effect.ignore, Effect.delay(SETTLE_EVERY), Effect.forever)
      }).pipe(Effect.scoped, Effect.forkScoped)
      // Row LV-3: the log-view cache (mods/log-view/scanner.ts), the fold of the project's session log, kept in this
      // plugin's storage under the shared store's key (shared:<project>:logview:log) and read from the log through the
      // memory plugin's raw read. It is advanced when retention asks the index, and a removed session's live units are
      // kept in its tombstone; nothing else reads it, and nothing of it reaches a model.
      const logView = SharedStore.make(
        SharedStore.fromPluginStorage(ctx.storage),
        Option.match(Option.fromUndefinedOr(ctx.location.project), { onNone: () => ctx.location.directory, onSome: (project) => project.id }),
      )
      // How each agent's compaction makes its checkpoint (the compaction hook below).
      const checkpointOption = Option.fromUndefinedOr(options.checkpoint)
      const wayOf = CheckpointWay.wayFor(checkpointOption)
      const rawJson = Schema.decodeUnknownEffect(Schema.Json)
      const rawReader: LogViewScan.RawReader = {
        sessionReadRaw: (input) => Effect.flatMap(ctx.rpc(LogViewScan.RAW).sessionReadRaw({ ...input }), rawJson),
        sessionSearchRaw: (input) => Effect.flatMap(ctx.rpc(LogViewScan.RAW).sessionSearchRaw({ ...input }), rawJson),
      }
      // A derived checkpoint reads its session's log from the checkpoint before (mods/log-view/session-log.ts). What the
      // log left open there is kept off any compaction's path: once a compaction ends, and once a process when the
      // session first runs, so a session that was long before this was kept is read by its next compaction. One session
      // is read at a time.
      const carrying = yield* Semaphore.make(1)
      const carried = new Set<string>()
      const carry = (sessionID: string, at: "start" | "checkpoint") =>
        Effect.gen(function* () {
          const session = yield* hostSession(sessionID)
          const here = samePlace(
            { directory: session.location.directory, workspaceID: session.location.workspaceID },
            { directory: ctx.location.directory, workspaceID: ctx.location.workspaceID },
          )
          // A session whose agent compacts by a model's summary has a derived checkpoint only from a cold resume, so its
          // turns are read as a compaction ends, not at each start.
          const derives = wayOf(Option.getOrElse(Option.fromUndefinedOr(session.agent), () => ORCHESTRATOR)) === "derived"
          if (!here || (!derives && at === "start")) return
          const messages = yield* ctx.session.context({ sessionID: session.id })
          const last = Arr.findLast(messages, (message) => message.type === "compaction" && message.status === "completed")
          const standing = Option.filter(last, (checkpoint) => derives || Option.exists(Option.fromUndefinedOr(checkpoint.metadata), (metadata) => metadata["checkpoint"] === "derived"))
          yield* Effect.forEach(Option.toArray(standing), (checkpoint) => SessionLog.advance(logView, rawReader, sessionID, checkpoint.id), { discard: true })
        }).pipe(
          carrying.withPermits(1),
          Effect.catchCause((cause) => Effect.logWarning("orchestrate: what the session's log left open at its last checkpoint was not kept; its next checkpoint reads further back", { sessionID }, cause)),
          fork,
        )
      yield* ctx.rpc
        .register(LogViewScan.ARCHIVE, {
          archive: (input) =>
            Effect.map(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ sessionID: Schema.String }))(input), (asked) =>
                Effect.tap(LogViewScan.archiveSession(logView, asked.sessionID, { reader: rawReader, swept: true }), () => SessionLog.forget(logView, asked.sessionID)),
              ),
              (archived) => ({ ...archived }),
            ).pipe(Effect.orDie),
        })
        .pipe(Effect.orDie)
      // Which sessions are this location's, for the retention index below: kept until their own events name them.
      const sessionsHere = SessionsHere.make(ctx.location.directory, (sessionID) =>
        Effect.map(Effect.flatMap(Effect.fromOption(latchChild(sessionID)), (id) => ctx.session.get({ sessionID: id })), (session) => session.location.directory))
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.created",
              "session.moved",
              "session.inbox.enqueued",
              "session.inbox.delivered",
              "session.inbox.cancelled",
              "session.deleted",
              "session.compaction.ended",
              "session.execution.started",
              "session.execution.succeeded",
              "session.execution.failed",
              "session.execution.interrupted",
            ],
          })
          .pipe(
          Stream.tap((event) => Effect.sync(() => sessionsHere.heard(event))),
          // A move changes a session's place and nothing else here.
          Stream.filter((event): event is Exclude<typeof event, { readonly type: "session.moved" }> => event.type !== "session.moved"),
          Stream.runForEach((event) => {
            // A child session made is its row on the host's ledger, under its parent; its first run starts it.
            if (event.type === "session.created")
              return Effect.forEach(Option.toArray(Option.fromUndefinedOr(event.data.parentID)), (parent) =>
                Effect.flatMap(Clock.currentTimeMillis, (at) => ledgerStore.write([SessionReports.created(ledgerPlace, event.data.sessionID, at, parent, Option.fromUndefinedOr(event.data.agent))])),
              { discard: true })
            // A child's run starting or ending (session-ends.ts): its row's start, or its end and outcome.
            if (event.type === "session.execution.started") {
              const first = !carried.has(event.data.sessionID)
              carried.add(event.data.sessionID)
              return Effect.andThen(Effect.when(carry(event.data.sessionID, "start"), Effect.succeed(first)), childRun(event.data.sessionID, SessionEnds.Execution.cases.Started.make({})))
            }
            if (event.type === "session.execution.succeeded") return childRun(event.data.sessionID, SessionEnds.Execution.cases.Succeeded.make({}))
            if (event.type === "session.execution.failed") return childRun(event.data.sessionID, SessionEnds.Execution.cases.Failed.make({}))
            if (event.type === "session.execution.interrupted") return childRun(event.data.sessionID, SessionEnds.Execution.cases.Interrupted.make({ reason: event.data.reason }))
            if (event.type === "session.compaction.ended") return Effect.andThen(carry(event.data.sessionID, "checkpoint"), compacted(event.id, event.data.sessionID, event.data.text))
            if (event.type === "session.deleted")
              return Effect.sync(() => {
                backgrounds.delete(event.data.sessionID)
                notes.forget(event.data.sessionID)
                carried.delete(event.data.sessionID)
              }).pipe(
                Effect.andThen(SessionLog.forget(logView, event.data.sessionID)),
                Effect.andThen(idleRoots.forget(event.data.sessionID)),
                // Its live units are kept in its tombstone: scanned first if its log can still be read, else from the cache.
                Effect.andThen(
                  LogViewScan.archiveSession(logView, event.data.sessionID, { reader: rawReader }).pipe(
                    Effect.flatMap((archived) => Effect.logInfo("orchestrate: log-view archive of a removed session", { sessionID: event.data.sessionID, ...archived })),
                    Effect.ignore,
                  ),
                ),
                // A removed child that had not ended ends, removed.
                Effect.andThen(
                  ledgerStore.sessions(LedgerStoreData.sessionsWhere({ id: event.data.sessionID })).pipe(
                    Effect.flatMap((rows) => Effect.flatMap(Clock.currentTimeMillis, (at) => ledgerStore.write(SessionEnds.removedWrites(rows, at)))),
                    Effect.ignore,
                  ),
                ),
              )
            // Delivered or cancelled, the item no longer waits in the inbox.
            if (event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled") {
              notes.left(event.data.sessionID, event.data.inboxID)
              return idleRoots.ended(event.data.sessionID, event.data.inboxID)
            }
            const item = event.data.item
            // A brief kept over the Sabbath's rest goes joined with others: its description names each.
            if (item.type === "synthetic" && Option.exists(Option.fromUndefinedOr(item.payload.description), (said) => said.includes(Tools.COMPACTED_DESCRIPTION))) notes.admitted(event.data.sessionID, event.data.inboxID)
            // A land notice of the work plugin's (`{ rift: "land" }`): its check is a digest line.
            const noted = Effect.forEach(Option.toArray(Digest.landNoticeOf(item)), (text) => digest.notice(event.data.sessionID, text), { discard: true })
            // New input: the owner's prompt or another plugin's message; never the nudge or the brief.
            const heard =
              item.type === "user" ||
              (item.type === "synthetic" && item.payload.metadata?.[MARK] === undefined && item.payload.metadata?.[SteerLive.BRIEF_MARK] === undefined)
            return noted.pipe(Effect.andThen(heard ? idleRoots.heard(event.data.sessionID, event.data.inboxID) : Effect.void))
          }),
          Effect.ignoreCause,
        ),
        { startImmediately: true },
      )
      // The dock's units, as the host's ledger holds them (decider/dock-record.ts `DOCK`): every unit of this
      // repository, its lane, phase and round, and when it was seen landed, and the step of each of the root's live children and of those the dock names (dock-units.ts); or why the ledger does not answer, at once.
      yield* ctx.rpc
        .register(DockRecord.DOCK, {
          units: (input) =>
            Schema.decodeUnknownEffect(DockRecord.DockAsk)(input).pipe(
              Effect.orDie,
              Effect.flatMap((ask) => dockUnits(ledgerStore, ledgerPlace.repo, ask)),
              Effect.timeoutOption(LEDGER_PROBE),
              Effect.map(Option.getOrElse((): DockRecord.DockUnits => ({ unavailable: "the ledger did not answer in time" }))),
              Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.succeed<DockRecord.DockUnits>({ unavailable: unavailable.reason, noProject: unavailable.noProject === true })),
            ),
        })
        .pipe(Effect.orDie)
      yield* ctx.rpc
        .register(IDLE, {
          draft: (input) =>
            Schema.decodeUnknownEffect(Draft)(input).pipe(
              Effect.tap((draft) => background(draft.sessionID, idleRoots.draft(draft))),
              Effect.as({ ok: true }),
              Effect.orElseSucceed(() => ({ ok: false })),
            ),
        })
        .pipe(Effect.orDie)
      yield* ctx.rpc
        .register(LOST, {
          lost: (input) =>
            Schema.decodeUnknownEffect(LostAsk)(input).pipe(
              Effect.flatMap(lostAsked),
              Effect.catchCause((cause) => Effect.logWarning("orchestrate: lost work could not be read for the queue check", { cause }).pipe(Effect.as(NOTHING))),
            ),
        })
        .pipe(Effect.orDie)

      // The retention index (mods/orchestrate/retention-index.ts): this location's entry, `lost` asked of every
      // session of this location that wrote to the record or started a unit's step (no other session's answer holds a
      // key), written at start, after each record change, and every few minutes (units and lanes change with git); and
      // every location's entries, each with whether its record changed since, to a reader.
      const entries = Effect.gen(function* () {
        const found: Array<RetentionIndex.Entry> = []
        let after = Option.none<string>()
        for (;;) {
          const page = yield* ctx.storage.scan({ prefix: RetentionIndex.INDEX_PREFIX, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }), limit: 200 })
          found.push(...page.entries.flatMap((entry) => Option.toArray(Schema.decodeUnknownOption(RetentionIndex.Entry)(entry.value))))
          if (page.entries.length < 200) return found
          after = Option.map(Arr.last(page.entries), (entry) => entry.key)
        }
      })
      const publishing = yield* Semaphore.make(1)
      const publishOnce = Effect.gen(function* () {
        let lastRead = true
        for (;;) {
          yield* Queue.clear(indexWake)
          const targetGen = writeGen
          // Stamp BEFORE reading (IndexPublish.tla StartPublish): a write arriving during the publish
          // advances the mark past `startedAt` and increments `writeGen`, forcing a re-loop.
          const markedAt = yield* Option.match(recordFileOf.path, { onNone: () => Effect.succeedNone, onSome: recordFileOf.changedAt })
          const startedAt = Math.max(yield* Clock.currentTimeMillis, Option.getOrElse(markedAt, () => 0))
          const [actorIds, stepped] = yield* Effect.all(
            [
              Option.getOrElse(Option.fromUndefinedOr(commitments.actors), () => Effect.map(commitments.events, (all) => Arr.dedupe(all.map((event) => event.actor.id)))),
              // The sessions that started a step, as this location's project holds them: a ledger that cannot be read gives
              // none, so the entry says so (`ledgerUnread`); one that answers the checkout is in no project records no step
              // here (`noProject`). Either way retention keeps every tree of this location while the entry says it.
              Effect.result(
                Effect.map(ledgerStore.sessions(LedgerStoreData.sessionsWhere({})), (rows) =>
                  Arr.dedupe(rows.flatMap((row) => Option.toArray(Option.filter(row.parent, () => Option.isSome(row.unit))))),
                ),
              ),
            ],
            { concurrency: 2 },
          )
          const named = Arr.dedupe([...actorIds, ...Result.getOrElse(stepped, (): ReadonlyArray<string> => [])])
          const here = yield* sessionsHere.among(named)
          const candidates = named.filter((id) => here.has(id))
          const answers = new Map<string, LostAnswer>()
          if (candidates.length > 0) {
            const first = candidates[0]!
            const [tables, activeSnap] = yield* Effect.all([runs.list, Effect.option(activeOrRead)], { concurrency: 2 })
            const lanePaths = Option.match(activeSnap, { onNone: () => [], onSome: (snap) => Repos.lanePathsOf(snap, false) })
            const sharedAcross = yield* allLanesNow(first, reposAt(first, lanePaths, { includeState: true }))
            const sharedSection = yield* recordSection(first, false, sharedAcross, Option.getOrUndefined(activeSnap))
            const shared: SharedLostContext = {
              tables,
              homeListing: homeListingOf(sharedAcross),
              actors: Option.some(new Set(actorIds)),
              section: sharedSection,
            }
            const pairs = yield* Effect.forEach(
              candidates,
              (sessionID) => Effect.map(lostRead({ sessionID, hashes: [] }, shared), (read) => [sessionID, read.answer] as const),
              { concurrency: 4 },
            )
            for (const [id, ans] of pairs) answers.set(id, ans)
          }
          const written: RetentionIndex.Entry = {
            location: checkout,
            ...Option.match(recordFileOf.path, { onNone: () => ({}), onSome: (file) => ({ file }) }),
            ...RetentionIndex.indexOf(candidates, (sessionID) =>
              Option.match(Option.fromUndefinedOr(answers.get(sessionID)), { onNone: () => ({ keys: [], complete: false }), onSome: (answer) => ({ keys: answer.keys, complete: answer.complete === true }) }),
            ),
            ...RetentionIndex.ledgerFieldsOf(stepped),
            at: startedAt,
          }
          yield* ctx.storage.set(RetentionIndex.keyOf(checkout), written)
          publishedGen = Math.max(publishedGen, targetGen)
          // Read again soon while the ledger does not answer; a checkout in no project is an answer.
          lastRead = Result.isSuccess(stepped) || Result.isFailure(stepped) && stepped.failure.noProject === true
          if (writeGen <= publishedGen) return lastRead
        }
      }).pipe(Effect.catchCause((cause) => Effect.as(Effect.logWarning("orchestrate: the retention index was not written", { cause }), true)))
      const publishIndex = publishing.withPermits(1)(publishOnce)
      // Background single-flight publisher: runs once at startup, then wakes on writes (coalesced via single-slot queue) or every few minutes.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          for (;;) {
            const read = yield* publishIndex
            const wait: Duration.Input = Bool.match(read, { onTrue: () => RetentionIndex.REWRITE_EVERY, onFalse: () => RetentionIndex.REREAD_EVERY })
            const woken = yield* Effect.raceFirst(
              Queue.take(indexWake).pipe(Effect.as(true)),
              Effect.sleep(wait).pipe(Effect.as(false)),
            )
            if (woken) yield* Effect.yieldNow
          }
        }),
      )
      // Clean-shutdown flush (IndexPublish.tla CleanShutdownFresh): never leave a pending write unindexed on stop.
      yield* Effect.addFinalizer(() =>
        Effect.when(publishIndex.pipe(Effect.timeoutOption("5 seconds")), Effect.sync(() => publishedGen < writeGen)).pipe(Effect.asVoid, Effect.ignore),
      )
      // Test only (`indexTrigger`): the entry written on request, answered with whether the ledger read, so a scenario
      // fires the rewrite it needs instead of waiting out REWRITE_EVERY or REREAD_EVERY.
      if (options.indexTrigger === true) yield* ctx.rpc.register(RetentionIndex.TRIGGER, { publish: () => Effect.map(publishIndex, (read) => ({ read })) }).pipe(Effect.orDie)
      yield* ctx.rpc
        .register(RetentionIndex.INDEX, {
          index: () =>
            Effect.gen(function* () {
              const all = yield* entries
              const read = yield* Effect.forEach(
                all,
                (entry) =>
                  Effect.map(
                    Option.match(Option.fromUndefinedOr(entry.file), { onNone: () => Effect.succeedNone, onSome: recordFileOf.changedAt }),
                    (changedAt): RetentionIndex.Answered => ({
                      location: entry.location,
                      sessions: entry.sessions,
                      unread: entry.unread,
                      ...Option.match(Option.fromUndefinedOr(entry.ledgerUnread), { onNone: () => ({}), onSome: (ledgerUnread) => ({ ledgerUnread }) }),
                      ...Option.match(Option.fromUndefinedOr(entry.noProject), { onNone: () => ({}), onSome: (noProject) => ({ noProject }) }),
                      at: entry.at,
                      fresh: RetentionIndex.freshOf(entry, changedAt) && (entry.location !== checkout || publishedGen >= writeGen),
                    }),
                  ),
                { concurrency: 8 },
              )
              // The roots that started a step, read from the ledger as this pass asks: every project's, whatever entry; and
              // the sessions whose log holds a live unit, from the log-view cache advanced from the log first (plan 7.4 ii).
              yield* LogViewScan.scanLog(logView, rawReader)
              const live = yield* LogViewScan.liveSessions(logView)
              const steps = yield* Effect.result(ledgerStore.stepRoots)
              return RetentionIndex.answerOf(read, Result.map(steps, (roots) => [...roots, ...live.map((sessionID) => ({ sessionID, at: 0 }))]))
            }).pipe(Effect.orDie),
        })
        .pipe(Effect.orDie)

      // The roles, defined as OpenCode's own plugins define build and general: before the
      // config's agent files, so a file in the owner's config still overrides a role's fields.
      // Each primary agent compacts at `WINDOW`, each role at `ROLE_WINDOW`. Config agent files
      // cannot set a window, and the config's agents arrive after this, so a primary agent
      // defined only in a config file keeps the model's ceiling.
      // The orchestrator is build as the host's plugins defined it, under
      // its own name and description, and the default a new session opens with. It is defined before the windows, so
      // it gets its own; the config's plugin runs after, so its `default_agent` (naming any agent but the hidden build
      // or plan) and an `orchestrator` file still win.
      // For the same reason a config's `agents.build` entry does not reach it: the config pins it as `agents.orchestrator`
      // (the host runs transforms in registration order, package plugins before the config's: plugin/supervisor.ts).
      // Its section goes after build's prompt in the context, compaction and generate hooks (`withSection`).
      // Whether the orchestrator was made (the host defined build): only then does a session move to it.
      let orchestrating = false
      yield* ctx.agent.transform((editor) => {
        const build = Option.fromUndefinedOr(editor.get(BUILD))
        orchestrating = Option.isSome(build)
        if (Option.isSome(build)) {
          editor.update(ORCHESTRATOR, (item) => {
            Object.assign(item, structuredClone(build.value))
            item.name = Agent.Name.make("Orchestrator")
            item.description = orchestrator.description
            item.mode = "primary"
          })
          editor.default(ORCHESTRATOR)
        }
        for (const agent of editor.list()) {
          if (agent.mode === "subagent" || agent.hidden) continue
          editor.update(agent.id, (item) => {
            item.request.settings.compactionWindow = WINDOW
          })
        }
        // Build and plan stay defined (the orchestrator is build's copy) but hidden: the picker and Tab offer only
        // the orchestrator, and the host's default skips a hidden agent (packages/core/src/agent.ts `selectable`).
        if (Option.isSome(build))
          for (const replaced of REPLACED) {
            if (Predicate.isUndefined(editor.get(replaced))) continue
            editor.update(replaced, (item) => {
              item.hidden = true
            })
          }
        for (const role of ROLES) {
          const definition = definitions[role]
          editor.update(role, (item) => {
            item.description = definition.description
            item.system = definition.system
            item.mode = definition.mode
            item.permissions.push(...definition.permissions.map((rule) => ({ ...rule })))
            item.request.settings.compactionWindow = ROLE_WINDOW
            // The role's default lifetime is the lifetime table's: a role works in one burst, so five minutes.
            for (const lifetime of Option.toArray(roleLifetime(role))) item.request.settings.cacheTTL = lifetime
          })
        }
      })

      yield* RefusedSkill.install(ctx)

      // A subagent asks its orchestrator, not the owner: the two tools,
      // the swap and the documents' nudge (mods/orchestrate/opencode/asking.ts) over the questions plugin's RPC.
      if (options.subagents === "orchestrator") {
        const family = Context.get(services, Sessions)
        yield* Asking.install(
          ctx,
          { put: (input) => ctx.rpc(QUESTIONS).put(input), reply: (input) => ctx.rpc(QUESTIONS).reply(input) },
          {
            parentOf: (sessionID) => Effect.map(family.parentOf(sessionID), Option.fromNullishOr),
            directoryOf: (sessionID) => Effect.map(family.directoryOf(sessionID), (directory) => directory ?? ""),
          },
          { look: yield* documents },
        )
      }

      // Inside the Sabbath rest a subagent's turn (a session with a parent), and a root's turn the server resumed after
      // a restart (a crash, a restart by hand), make no model request until the rest ends (restart-hold.ts); a root's
      // other request, and every one outside the rest, goes at once.
      const sabbathClock = Option.match(Option.fromNullishOr(options.now), { onNone: () => Clock.currentTimeMillis, onSome: Effect.succeed })
      yield* ctx.session.hook("model.request", (event) =>
        Effect.gen(function* () {
          const at = yield* sabbathClock
          if (!rest(at, place).on) return
          const subagent = Predicate.isNotUndefined(yield* sessions.parentOf(event.sessionID))
          const messages: ReadonlyArray<unknown> = yield* ctx.session.context({ sessionID: event.sessionID }).pipe(Effect.orElseSucceed(() => []))
          const held = requestHeldUntil(subagent, messages, at, place)
          if (Option.isNone(held)) return
          yield* Effect.logInfo(`orchestrate: ${event.sessionID}'s turn, ${held.value.by} in the Sabbath, waits until ${local(held.value.until, place)}`)
          yield* Effect.sleep(held.value.until - at)
        }),
      )

      // The derived checkpoint's reads (checkpoint-rows.ts): the session's turns, its log by the memory plugin's raw read,
      // and the sections no fold of the log exists for from their stores; the ledger's own query reads only where the
      // ledger is the binary (LedgerCalls).
      /** The session's context as the record and the checkpoint read it: a user message's text, every other message's none. */
      const seenOf = (sessionID: SessionID) =>
        ctx.session.context({ sessionID }).pipe(
          Effect.map((messages) =>
            messages.map((message) => ({
              id: message.id,
              type: message.type,
              text: Match.value(message).pipe(Match.when({ type: "user" }, (user) => user.text), Match.orElse(() => "")),
              at: DateTime.toEpochMillis(message.time.created),
            })),
          ),
        )
      const ledgerCalls: Option.Option<LedgerCalls["Service"]> = Context.getOption(ledgerServices, LedgerCalls)
      const ledgerWhy = (error: LedgerRefused | LedgerUnavailable) =>
        Match.valueTags(error, {
          LedgerUnavailable: (unavailable) => `the ledger did not answer: ${unavailable.reason}`,
          LedgerRefused: (refused) => `the ledger refused the read: ${LedgerStoreData.refusalLine(refused.refusal)}`,
        })
      const ledgerQuery = (sql: (repo: string) => string): Effect.Effect<Schema.Json, string> =>
        Option.match(ledgerCalls, {
          onNone: () => Effect.fail("this host's ledger takes no query"),
          onSome: (calls) =>
            Effect.gen(function* () {
              const key = yield* calls.call("project-resolve", { cwd: checkout }).pipe(
                Effect.mapError(ledgerWhy),
                Effect.flatMap((answer) => Schema.decodeUnknownEffect(Schema.String)(answer).pipe(Effect.mapError(() => "its project answer did not read"))),
              )
              return yield* calls.call("query", { sql: sql(key), limit: 500 }).pipe(Effect.mapError(ledgerWhy))
            }),
        })
      /** A message's shown part cut to the fork's tool-output bound, as its kept tail shows it. */
      const truncateShown = (value: string): string => {
        if (value.length <= KeptRange.OUTPUT_SHOWN) return value
        let end = 0
        let kept = 0
        for (const char of value) {
          if (kept === KeptRange.OUTPUT_SHOWN) break
          end += char.length
          kept += 1
        }
        if (end === value.length) return value
        return value.slice(0, end) + "\n[truncated]"
      }
      const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
      const toolInputShown = (input: Extract<Extract<SessionMessage.Info, { readonly type: "assistant" }>["content"][number], { readonly type: "tool" }>["state"]["input"]): string =>
        Match.value(input).pipe(
          Match.when(Predicate.isString, (text) => text),
          Match.orElse((value) => encodeUnknownJson(value)),
        )
      const toolItemShown = (item: SessionMessage.ToolStateCompleted["content"][number]): string =>
        Match.value(item).pipe(
          Match.when({ type: "text" }, (text) => text.text),
          Match.orElse((file) => {
            const name = Option.match(Option.fromUndefinedOr(file.name), {
              onNone: () => "",
              onSome: (name) => `: ${name}`,
            })
            return `[Attached ${file.mime}${name}]`
          }),
        )
      const assistantPartShown = (part: Extract<SessionMessage.Info, { readonly type: "assistant" }>["content"][number]): ReadonlyArray<string> => {
        if (part.type === "text") return [`[Assistant]: ${part.text}`]
        if (part.type === "reasoning") return []
        const call = `[Assistant tool call]: ${part.name}(${toolInputShown(part.state.input)})`
        if (part.state.status === "completed") {
          const output = part.state.content.map(toolItemShown).join("\n")
          return [call, `[Tool result]: ${truncateShown(output)}`]
        }
        if (part.state.status === "error") return [call, `[Tool error]: ${part.state.error.message}`]
        return [call]
      }
      /** One message as the host's kept tail shows it (the fork's core session/recent-text.ts messageToText). */
      const shownText = (message: SessionMessage.Info): string => {
        if (message.type === "user") {
          const skills = Option.getOrElse(Option.fromUndefinedOr(message.skills), () => []).flatMap((skill) =>
            Option.match(Option.fromUndefinedOr(skill.text), {
              onNone: () => [],
              onSome: (text) => [`[Skill activated: ${skill.name}]\n${text}`],
            }),
          )
          const files = Option.getOrElse(Option.fromUndefinedOr(message.files), () => []).map((file) => {
            const name = Option.match(Option.fromUndefinedOr(file.name), {
              onNone: () =>
                Match.value(file.source).pipe(
                  Match.when({ type: "uri" }, (source) => source.uri),
                  Match.orElse(() => "inline attachment"),
                ),
              onSome: (name) => name,
            })
            return `[Attached ${file.mime}: ${name}]`
          })
          return [...skills, `[User]: ${message.text}`, ...files].join("\n")
        }
        if (message.type === "location-switched")
          return `[User]: The working directory has been changed to ${message.location.directory}.`
        if (message.type === "assistant") return message.content.flatMap(assistantPartShown).join("\n")
        if (message.type === "synthetic") return `[Synthetic context]: ${message.text}`
        if (message.type === "skill") return `[Skill activated: ${message.name}]\n${message.text}`
        if (message.type === "shell") {
          const background = Option.exists(Option.fromUndefinedOr(message.metadata), (metadata) => metadata.background === true)
          if (background) return ""
          const output = Option.match(
            Option.flatMap(Option.fromUndefinedOr(message.output), (shown) => Option.fromUndefinedOr(shown.output)),
            { onNone: () => "", onSome: (text) => text },
          )
          return `[Shell]: ${message.command}\n${truncateShown(output)}`
        }
        return ""
      }
      /** The keepID the host picks for a view without one: its newest messages within the host's keep.tokens (core session/compaction.ts splitConversation). */
      const hostTailFrom = (messages: ReadonlyArray<SessionMessage.Info>, keepTokens: number): Option.Option<string> => {
        const entries = messages.flatMap((message) => {
          const text = shownText(message)
          if (text.length === 0) return []
          return [{ message, text }]
        })
        if (entries.length === 0) return Option.none()
        const state = { used: 0, start: entries.length }
        while (state.start > 0) {
          const entry = Arr.get(entries, state.start - 1)
          if (Option.isNone(entry)) break
          const size = Math.max(0, Math.round(entry.value.text.length / 4)) + 1
          if (state.used + size > keepTokens) break
          state.used += size
          state.start -= 1
        }
        if (state.start > 0) return Option.map(Arr.get(entries, state.start), (entry) => entry.message.id)
        const latestInput = entries.findLastIndex(
          (entry) =>
            entry.message.type === "user" ||
            (entry.message.type === "synthetic" &&
              Option.exists(Option.fromUndefinedOr(entry.message.metadata), (metadata) => metadata.source === "automation")),
        )
        if (latestInput > 0) return Option.map(Arr.get(entries, latestInput), (entry) => entry.message.id)
        const continued = Option.match(Arr.get(messages, 0), {
          onNone: () => false,
          onSome: (first) => {
            if (first.type !== "compaction" || first.status !== "completed") return false
            return Option.exists(Option.fromUndefinedOr(first.metadata), (metadata) => {
              const recent = Option.fromUndefinedOr(metadata.recent)
              return Option.isSome(recent) && Predicate.isString(recent.value) && recent.value.length > 0
            })
          },
        })
        if (!continued) return Option.none()
        return Option.map(Arr.get(entries, 0), (entry) => entry.message.id)
      }
      /** Where a kept pick (a view's keepID, or the host's pick) starts in the session's messages; past the end when none is kept. */
      const keptAt = (messages: ReadonlyArray<SessionMessage.Info>, id: string): number => {
        if (id === KeptRange.KEEPS_NONE) return messages.length
        const at = messages.findIndex((message) => message.id === id)
        if (at < 0) return messages.length
        return at
      }
      /**
       * Where the kept tail starts in the session's messages: the view's keepID, or the host's own pick within its
       * keep.tokens; none when the host's keep is unknown and the host must pick.
       */
      const keptStartOf = (
        messages: ReadonlyArray<SessionMessage.Info>,
        keepID: Option.Option<string>,
        hostKeep: Option.Option<number>,
      ): Option.Option<number> =>
        Option.match(keepID, {
          onSome: (id) => Option.some(keptAt(messages, id)),
          onNone: () =>
            Option.map(hostKeep, (tokens) =>
              Option.match(hostTailFrom(messages, tokens), {
                onNone: () => messages.length,
                onSome: (id) => keptAt(messages, id),
              }),
            ),
        })
      /** The His turns section of a checkpoint, where his words are carried. */
      const hisTurnsBlock = (summary: string): string => {
        const start = summary.indexOf(SECTIONS.turns + "\n")
        if (start < 0) return ""
        const end = summary.indexOf(SECTIONS.never, start + SECTIONS.turns.length)
        if (end < 0) return summary.slice(start)
        return summary.slice(start, end)
      }
      /** How many of his Said items the checkpoint leaves out or cuts (dropped count plus a lone cut turn). */
      const lostWordsCount = (block: string): number => {
        const state = { lost: 0 }
        for (const line of block.split("\n")) {
          const dropped = Option.flatMap(
            Option.fromNullishOr(/^- (\d+) older of his turns since the checkpoint before are not carried here/.exec(line)),
            (match) => Option.fromUndefinedOr(match[1]),
          )
          if (Option.isSome(dropped)) state.lost += Number(dropped.value)
          if (/^- \d+ more characters of the line above are not carried here/.test(line)) state.lost += 1
        }
        return state.lost
      }
      /**
       * Why a root's derived checkpoint view would lose his words or his attachment at a cold resume: a turn of his since
       * the checkpoint before that the checkpoint cuts or leaves out and that is not whole in the kept tail
       * (owner-words-over-bound), or a turn of his with an attachment outside that tail (owner-attachment-over-bound).
       */
      const ownerFoldBlockOf = (
        sessionID: SessionID,
        messages: ReadonlyArray<SessionMessage.Info>,
        summary: string,
        keepID: Option.Option<string>,
        hostKeep: Option.Option<number>,
      ): Option.Option<CheckpointWay.OwnerFoldBlock> => {
        const cut = messages.findLastIndex((message) => message.type === "compaction" && message.status === "completed")
        const owners = messages.slice(cut + 1).filter((message): message is SessionMessage.User => message.type === "user")
        const startOption = keptStartOf(messages, keepID, hostKeep)
        if (Option.isNone(startOption)) return Option.some("kept-tail-unknown")
        const start = startOption.value
        const block = hisTurnsBlock(summary)
        const inTail = (message: SessionMessage.User) => messages.indexOf(message) >= start
        const carried = (message: SessionMessage.User) =>
          block.includes("- [" + refOf(sessionID, message.id) + "] " + quote(message.text))
        const notCarried = owners.filter((message) => !carried(message))
        if (notCarried.some((message) => !inTail(message))) return Option.some("owner-words-over-bound")
        if (lostWordsCount(block) > notCarried.length) return Option.some("owner-words-over-bound")
        if (owners.some((message) => Option.exists(Option.fromUndefinedOr(message.files), (files) => files.length > 0) && !inTail(message)))
          return Option.some("owner-attachment-over-bound")
        return Option.none()
      }
      // The session's turns up to the cut: a compaction not completed (the one the hook answers for) is no checkpoint before.
      const seenTurns = (sessionID: SessionID): Effect.Effect<ReadonlyArray<SeenTurn>, string> =>
        ctx.session.context({ sessionID }).pipe(
          Effect.map((messages) =>
            messages.flatMap((message) =>
              Match.value(message).pipe(
                Match.when({ type: "user" }, (user): ReadonlyArray<SeenTurn> => [{ id: user.id, type: user.type, text: user.text }]),
                Match.when({ type: "compaction", status: "completed" }, (compaction): ReadonlyArray<SeenTurn> => [{ id: compaction.id, type: compaction.type, text: compaction.summary }]),
                Match.when({ type: "compaction" }, (): ReadonlyArray<SeenTurn> => []),
                Match.orElse((other): ReadonlyArray<SeenTurn> => [{ id: other.id, type: other.type, text: "" }]),
              ),
            ),
          ),
          Effect.mapError(() => "the session store did not answer"),
        )
      const derivedCheckpoint = (sessionID: SessionID, own: ReadonlyArray<CheckpointRows.StoredSource> = []) =>
        Effect.scoped(Effect.flatMap(SessionLog.open(logView, rawReader, sessionID), (log) => CheckpointRows.logCheckpoint({
          sessionID,
          turns: seenTurns(sessionID),
          records: log.records,
          since: log.since,
          // Read only for a section the log cannot vouch for (a session the pair before this one wrote it in).
          fromStore: {
            queue: Effect.suspend(() => ctx.rpc(QUEUE).get({ sessionID })).pipe(
              Effect.mapError(() => "the queue plugin did not answer"),
              Effect.flatMap(CheckpointRows.decodeQueueAnswer),
              Effect.flatMap(CheckpointRows.queueRowsOf),
            ),
            questions: Effect.suspend(() => ctx.rpc(QUESTIONS).open({ sessionIDs: [sessionID] })).pipe(
              Effect.mapError(() => "the questions plugin did not answer"),
              Effect.flatMap(CheckpointRows.decodeOpenAnswer),
              Effect.flatMap(CheckpointRows.questionRowsOf(sessionID)),
            ),
          },
          stored: [
            ...own,
            {
              name: "Commitments: his open directives and the open work",
              how: 'commitments({ action: "list" })',
              read: commitments.read.pipe(Effect.mapError(() => "the record did not read"), Effect.map(CheckpointRows.commitmentRowsOf)),
            },
            {
              name: "Standing rules and rulings",
              how: "the ledger's open rule and ruling decisions",
              read: ledgerQuery(() => CheckpointRows.RULES_SQL).pipe(Effect.flatMap(CheckpointRows.decodeQuery), Effect.map(CheckpointRows.ruleRowsOf)),
            },
            {
              name: "Unrouted hand-backs",
              how: "orchestrate status",
              read: ledgerQuery(CheckpointRows.handBacksSql).pipe(Effect.flatMap(CheckpointRows.decodeQuery), Effect.map(CheckpointRows.handBackRowsOf)),
            },
            {
              name: WAKES_SECTION,
              how: "wake_list",
              // Made when read, so a host whose wakes plugin throws on the call gives an UNREAD section, never a failed hook.
              read: Effect.suspend(() => ctx.rpc(WAKES).pending({ sessionIDs: [sessionID] })).pipe(
                Effect.mapError(() => "the wakes plugin did not answer"),
                Effect.flatMap(CheckpointRows.decodePending),
                Effect.flatMap(CheckpointRows.wakeRowsOf(sessionID)),
              ),
            },
          ],
        })))

      /**
       * Where the turns kept beside a derived checkpoint start (kept-range.ts): after the last one that says again what
       * the checkpoint and its note say, the note before among them; none leaves the pick to the host.
       */
      const keptOf = (sessionID: SessionID, sent: ReadonlySet<string>) =>
        Effect.gen(function* () {
          const [messages, held] = yield* Effect.all([ctx.session.context({ sessionID }), holds.held(sessionID)], { concurrency: "unbounded" })
          const turns = messages.slice(messages.findLastIndex((message) => message.type === "compaction" && message.status === "completed") + 1).map(turnOf)
          return KeptRange.keptFrom(turns, sent, KeptRange.restates([Ledger.LEDGER_HEADING, Tools.REREAD], held.queue.map((item) => item.text)))
        }).pipe(
          Effect.timeout(Duration.millis(CheckpointRows.BUDGET_MS)),
          Effect.catchCause((cause) => Effect.logWarning("orchestrate: the turns to keep beside the checkpoint did not read; the host picks them", { cause }).pipe(Effect.as(Option.none<string>()))),
        )

      // The keep-list goes after the conversation as its own user message, which the host's summary prompt follows,
      // so the compaction request keeps the conversation's cached prefix (system, tools and messages as the normal
      // request sends them). An addition to `system` would sit before every message and cost the whole cache. The
      // host's history fallback (a conversation too large to send whole) drops what follows the kept tail, so on that
      // path the summary goes without the keep-list.
      // The orchestrator's section goes after build's prompt in every request it makes: the turn's (`context`), the
      // summary's and the host's own (`generate`), so the three keep one cached prefix. A role's skill list
      // has the table's short descriptions (subagent-skills.ts); other agents' stay as they are.
      // Plan's mode texts, which a session once on plan still holds in its stored prompt and history, go from every
      // request (primary.ts).
      const sectioned = <M extends { readonly role: string; readonly content: ReadonlyArray<{ readonly type: string }> }>(event: { readonly agent: string; readonly system: Array<{ type: "text"; text: string }>; readonly messages: Array<M> }) => {
        const system = withShortSkills(event.agent, systemWithoutPlanMode(event.system))
        event.system.splice(0, event.system.length, ...withSection(event.agent, system))
        event.messages.splice(0, event.messages.length, ...messagesWithoutPlanMode(event.messages))
      }
      // A root session on build or plan runs its next input as the orchestrator, recorded on the session, so it shows
      // the orchestrator after; its model stays (a switch of agent changes no model). The host reads the session as
      // this hook left it before that input's first request (the fork's wake hook).
      yield* ctx.session.hook("experimental.wake", (event) =>
        ctx.session.get({ sessionID: event.sessionID }).pipe(
          Effect.flatMap((session) =>
            Option.match(Option.filter(movedTo(session), () => orchestrating), {
              onNone: () => Effect.void,
              onSome: (agent) => ctx.session.switchAgent({ sessionID: event.sessionID, agent: Agent.ID.make(agent) }),
            }),
          ),
          Effect.catchCause((cause) => Effect.logWarning("orchestrate: a root session on build or plan could not move to the orchestrator", { cause })),
        ),
      )
      yield* ctx.session.hook("context", (event) => Effect.sync(() => sectioned(event)))
      yield* ctx.session.hook("generate", (event) => Effect.sync(() => sectioned(event)))
      // An agent the `checkpoint` option names `derived` (and the orchestrator when the option names it nothing) compacts
      // to the view of its session's log (mods/log-view/checkpoint.ts, read by checkpoint-rows.ts), which the host takes
      // as the summary with no model request; it never fails: what does not read in its budget stands UNREAD in its own
      // section. Every other agent's compaction asks the model, with the keep-list, as before.
      // The one decision, asked by the hook below and answered over the rpc (idle compaction prices a move's compaction
      // by it: a derived checkpoint makes no model request).
      yield* ctx.rpc.register(CheckpointWay.CHECKPOINT_WAY, CheckpointWay.handlers(checkpointOption)).pipe(Effect.orDie)
      // Keep-warm asks whether a session is an implementor handed back whose unit is in verify awaiting a verdict: read
      // from the ledger's session and unit rows, never invented; an unreadable ledger is unknown (not waiting).
      yield* ctx.rpc
        .register(UNIT_WAIT, {
          unit: (input: UnitWaitQuery) =>
            Effect.gen(function* () {
              const rows = yield* ledgerStore.sessions(LedgerStoreData.sessionsWhere({ id: input.sessionID }))
              const row = Arr.last(rows)
              if (Option.isNone(row)) return NOT_VERIFYING
              const repo = Option.getOrElse(row.value.repo, () => ledgerPlace.repo)
              return verifyWaitOf(row, yield* ledgerStore.units(repo))
            }).pipe(Effect.catchCause(() => Effect.succeed(NOT_VERIFYING))),
        })
        .pipe(Effect.orDie)
      /** A session's derived checkpoint and the turn kept from; `sent`: the turns the host asked to have summarized. */
      const checkpointView = (sessionID: SessionID, sent: ReadonlySet<string>, own: ReadonlyArray<CheckpointRows.StoredSource> = []) =>
        Effect.gen(function* () {
          const readMessages = ctx.session.context({ sessionID }).pipe(
            Effect.mapError(() => "the session store did not answer"),
            Effect.timeoutOption(Duration.millis(CheckpointRows.BUDGET_MS)),
          )
          const [summary, kept, read] = yield* Effect.all(
            [derivedCheckpoint(sessionID, own), keptOf(sessionID, sent), Effect.result(readMessages)],
            { concurrency: "unbounded" },
          )
          const block = yield* Result.match(read, {
            onFailure: () => Effect.succeed(Option.some<CheckpointWay.OwnerFoldBlock>("owner-words-over-bound")),
            onSuccess: (messages) =>
              Option.match(messages, {
                onNone: () => Effect.succeed(Option.some<CheckpointWay.OwnerFoldBlock>("owner-words-over-bound")),
                onSome: (answered) =>
                  Option.match(kept, {
                    onSome: () => Effect.succeed(ownerFoldBlockOf(sessionID, answered, summary, kept, Option.none())),
                    onNone: () =>
                      Effect.map(Effect.result(hostKeep.tailTokens(sessionID)), (tail) =>
                        ownerFoldBlockOf(
                          sessionID,
                          answered,
                          summary,
                          kept,
                          Result.match(tail, { onFailure: () => Option.none<number>(), onSuccess: (tokens) => Option.some(tokens) }),
                        ),
                      ),
                  }),
              }),
          })
          const view = Option.match(kept, {
            onNone: (): CheckpointWay.CheckpointView => ({ summary }),
            onSome: (keepID): CheckpointWay.CheckpointView => ({ summary, keepID }),
          })
          if (Option.isNone(block)) return view
          return { ...view, ownerFoldBlock: block.value }
        })
      // The checkpoint of a session that resumes after its cache expired (mods/idle-compact/idle.ts `atResume`): the
      // same view, with a subagent's task where its turns no longer hold it, which no other section says to a subagent.
      yield* ctx.rpc
        .register(CheckpointWay.CHECKPOINT_VIEW, {
          view: (input: typeof CheckpointWay.ViewQuery.Type) =>
            Effect.gen(function* () {
              const session = yield* hostSession(input.sessionID)
              const turns = yield* seenTurns(session.id)
              const task: CheckpointRows.StoredSource = {
                name: "The task this session was given",
                how: "sessions_read of this session's oldest messages (direction \"after\", no messageID)",
                read: Effect.suspend(() => rawReader.sessionReadRaw({ sessionID: session.id, direction: "after", limit: 5 })).pipe(
                  Effect.mapError(() => "the raw read of its first turns failed"),
                  Effect.flatMap(CheckpointRows.decodeFirstTurns),
                  Effect.flatMap(CheckpointRows.taskRowsOf(session.id)),
                ),
              }
              const isChild = Option.isSome(Option.fromUndefinedOr(session.parentID))
              return yield* checkpointView(session.id, new Set(), Arr.filter([task], () => isChild && CheckpointRows.leavesTask(turns)))
            }).pipe(Effect.orDie),
        })
        .pipe(Effect.orDie)
      yield* ctx.session.hook("compaction", (event) =>
        Match.value(wayOf(event.agent)).pipe(
          Match.when("derived", () =>
            Effect.map(checkpointView(event.sessionID, new Set(event.messages.flatMap((message) => Option.toArray(Option.fromUndefinedOr(message.id))))), (view) => {
              event.result = CheckpointWay.resultOf(view)
            }),
          ),
          Match.orElse(() =>
            Effect.sync(() => {
              sectioned(event)
              event.messages.push(keepMessage())
            }),
          ),
        ),
      )

      // A latched call's answer, by its child: the call's input names the child, and the
      // subagent tool answers it from here instead of starting it. A kernel cell's calls
      // share one call id, so the child, not the call, is the key.
      const latched = new Map<string, Model.LatchedStart>()
      // What a started call's answer tells, by its call (noteKey): a lowered worker's or a fast note, put first in
      // the subagent tool's answer, and the model it runs on; both also as fields of its output.
      const tellings = new Map<string, Telling>()
      // A step's start, by its call, from the guard's answer until the host has run the call (execute.after); a call
      // refused after the guard never gets there. Its time is the start's, not the call's end.
      const starting = new Map<string, { readonly child: Option.Option<string>; readonly step: UnitStep; readonly t: number }>()
      const callKey = (sessionID: string, callID: string) => `${sessionID}\n${callID}`
      yield* ctx.tool.transform((editor) =>
        editor.update(SUBAGENT, (tool) => {
          const execute = tool.execute
          const SubagentMetaInput = Schema.Struct({
            agent: Schema.optionalKey(Schema.String),
            description: Schema.optionalKey(Schema.String),
            step: Schema.optionalKey(Schema.Unknown),
          })
          const decodeSubagentMetaInput = Schema.decodeUnknownOption(SubagentMetaInput)
          const executeOwned = (...args: Parameters<typeof execute>) => execute(...args).pipe(
            Effect.flatMap((result) => {
              const output = result.output
              if (!isObject(output) || !Predicate.isString(output.sessionID)) return Effect.succeed(result)
              const child = output.sessionID
              // The host answered an external agent's start held (its plugin held it: the Sabbath, its quota, its cap):
              // a latched start, its reason and opening time as the host said them; an owner read would say it runs.
              if (output.status === "held") return Effect.succeed({ ...result, metadata: { ...result.metadata, sessionID: child, status: "held" } })
              const attachStartRecord = (resolved: typeof result) =>
                Effect.gen(function* () {
                  const [rawInput, callCtx] = args
                  // A cell's calls share its call id: the claim carries the child, so each start is its own record.
                  const fresh = yield* logCalls.claim(logCallKey(callCtx.sessionID, callCtx.messageID, callCtx.id, SUBAGENT) + "\u0000" + child)
                  if (!fresh) return resolved
                  const parsed = decodeSubagentMetaInput(rawInput)
                  const rec = yield* buildSubagentStartRecord(
                    {
                      sessionID: callCtx.sessionID,
                      callID: callCtx.id,
                      childID: child,
                      agent: Option.flatMap(parsed, (p) => Option.fromUndefinedOr(p.agent)),
                      description: Option.flatMap(parsed, (p) => Option.fromUndefinedOr(p.description)),
                      step: Option.flatMap(parsed, (p) => Schema.decodeUnknownOption(UnitStep)(p.step)),
                      status: "running",
                    },
                    sequencer.next,
                  )
                  const [carried = rec] = withUnitRows([rec], yield* unitRows.now)
                  yield* rowsLater(callCtx.sessionID, `start:${callCtx.id}`)
                  return { ...resolved, metadata: { ...resolved.metadata, record: carried } }
                })
              return startObservation(ctx, child).pipe(
                Effect.map(({ standalone, answer }) => {
                  if (standalone) return result
                  const witnessed = launchResult(child, answer)
                  // The pinned tool says `running` only after it has admitted and started the job.
                  // An owner read that has not seen that start yet does not revoke its receipt.
                  if (witnessed.output.status === "unknown" && output.status === "running") {
                    const noted = Option.match(Option.fromUndefinedOr(witnessed.output.note), {
                      onNone: () => ({}),
                      onSome: (note) => ({ output: { ...output, note }, content: [note, result.content].filter(Predicate.isString).join("\n") }),
                    })
                    return { ...result, ...noted, metadata: { ...result.metadata, sessionID: child, status: "running" } }
                  }
                  return { ...result, ...witnessed }
                }),
                Effect.flatMap(attachStartRecord),
              )
            }),
          )
          subagent = execute
          tool.output = SubagentOutput
          tool.input = withGuard(tool.input)
          tool.execute = (input, context) => {
            const child = isObject(input) && typeof input.sessionID === "string" ? input.sessionID : undefined
            const answer = child === undefined ? undefined : latched.get(child)
            const key = noteKey(context.sessionID, context.id, input)
            // The host names a new child in its progress before prompting it: a forced start's run is forced then.
            const description = Option.match(Schema.decodeUnknownOption(Described)(input), { onNone: () => "", onSome: (named) => named.description })
            const progressed: typeof context = {
              ...context,
              progress: (update) => Effect.andThen(
                Option.match(Option.liftPredicate(update.sessionID, Predicate.isString), {
                  onNone: () => Effect.void,
                  onSome: (named) => orchestrate.forceChild({ call: { sessionID: context.sessionID, callID: context.id }, description, child: named }),
                }),
                context.progress(update),
              ),
            }
            const tells = tellings.get(key)
            if (tells !== undefined) {
              tellings.delete(key)
              const said = (text: string) => [tells.note, text].filter(Predicate.isString).join("\n")
              return executeOwned(input, progressed).pipe(
                Effect.map((result) => ({
                  ...result,
                  output: isObject(result.output) && typeof result.output.output === "string"
                    ? { ...result.output, output: said(result.output.output), ...tells, ...tellingOf({ note: [tells.note, result.output.note].filter(Predicate.isString).join("\n") }) }
                    : result.output,
                  content: typeof result.content === "string" ? said(result.content) : result.content,
                })),
              )
            }
            if (child === undefined || answer === undefined) return executeOwned(input, progressed)
            latched.delete(child)
            return heldAnswer(ctx, answer, place)
          }
        }),
      )

      // The wakes ask here when a latch's time comes.
      yield* ctx.rpc
        .register(OPENER, {
          open: (input) =>
            Schema.decodeUnknownEffect(Latch)(input).pipe(
              Effect.flatMap(
                (latch): Effect.Effect<Opened> =>
                  orchestrate.openLatch({
                    setAt: latch.setAt,
                    recheckAt: latch.recheckAt,
                    parent: latch.sessionID,
                    from: latch.subagent.from,
                    messageID: latch.subagent.messageID,
                    callID: latch.subagent.callID,
                    child: latch.child,
                    agent: latch.subagent.agent,
                    description: latch.subagent.description,
                    prompt: latch.subagent.prompt,
                    ...(latch.subagent.model === undefined ? {} : { model: latch.subagent.model }),
                    context: latch.context,
                  }),
              ),
              Effect.catch((error) => Effect.succeed<Opened>({ outcome: "failed", message: `not a latch: ${error.message}` })),
            ),
        })
        .pipe(Effect.orDie)

      // The `orchestrate` tool (mods/orchestrate/tools.ts): the run's steps for a root that runs units, one direct
      // tool, every answer computed at the call (above). No batch rule refuses it: a land of a unit the run tables show
      // in another state than `ready` lands with a warning first.
      /** A new Rift, made by the rift plugin's create. */
      const createRift = (ask: {
        readonly sessionID: string
        readonly branch: string
        readonly name: string
        readonly source?: string
        readonly at?: string
        readonly purpose?: string
        readonly mark?: boolean
      }) => riftRpc().create(ask).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Created)), Effect.mapError(unanswered), Effect.flatMap(answeredOr))
      /** A Rift's purpose set, by the rift plugin's describe: its branch's description. */
      const describeRift = (ask: { readonly sessionID: string; readonly path: string; readonly purpose: string }) =>
        riftRpc().describe(ask).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Inspected)), Effect.mapError(unanswered), Effect.flatMap(answeredOr))
      /** Whether a session is a subagent's: the root lanes, lands and verifies. */
      const isChild = (sessionID: string) => Effect.map(sessions.parentOf(sessionID), Predicate.isNotUndefined)
      /** Why a call does not run: the input rule, then its names. */
      const refusedInput = (input: Tools.OrchestrateInput) => Option.orElse(Tools.inputRefusal(input), () => Tools.nameRefusal(input))

      /**
       * The rows the ledger wrote that no record carried yet, read once its writes landed, to `target` as one silent line
       * (it wakes nothing), the `unit.rows` record only in its metadata (LV-2b); none when no row changed. Off every
       * call's answer: it waits on the ledger. `from` names what moved them, for the record's id.
       */
      const noteRows = (target: string, from: string) =>
        Effect.gen(function* () {
          const rows = yield* unitRows.take
          if (rows.length === 0) return
          const line = unitRowsLine(rows)
          const record = yield* buildUnitRowsRecord(target, `unit.rows:${from}:${rows.map((row) => `${row.run}/${row.id}@${row.updatedAt}`).join(",")}`, rows, sequencer.next)
          yield* synthetic(ctx)({ sessionID: target, text: line, description: `orchestrate · ${line}`, metadata: withRecords({ source: "orchestrate" }, [record]), delivery: "steer", resume: false })
        }).pipe(Effect.catchCause((cause) => Effect.logWarning("orchestrate: the unit rows the ledger wrote were not noted", { target, from, cause })))

      /**
       * A call's ledger work, never waited on by the call's answer when the ledger is across a process: there it runs off
       * the answer, and the rows it wrote reach `session` as one note once they land. A ledger in this process
       * (`LedgerStore.unitsNow`) lands it as it is made, so it runs on the call and the call's record carries its rows.
       */
      const ledgerWork = (session: string, from: string, work: Effect.Effect<void>) =>
        Option.match(Option.fromUndefinedOr(ledgerStore.unitsNow), {
          onSome: () => work,
          onNone: () => fork(Effect.andThen(work, noteRows(session, from))),
        })

      /** The sessions owed the rows their calls' writes moved: each noted when its turn ends (`experimental.idle`). */
      const rowsOwed = new Map<string, string>()
      /**
       * The rows a call's writes moved that its answer could not carry (a ledger across a process), to `session` as one
       * note once they land; off the answer. A ledger in this process gave them to the answer (`unitRows.now`).
       */
      const rowsLater = (session: string, from: string) =>
        Option.match(Option.fromUndefinedOr(ledgerStore.unitsNow), {
          onSome: () => Effect.void,
          onNone: () =>
            Effect.sync(() => {
              rowsOwed.set(session, from)
            }),
        })

      /** A lane's ledger rows and digest lines, with its run when the run tables hold the unit; never failing the call. */
      const noteLane = (root: string, unit: string, lane: Tools.Lane, run: Option.Option<string>) =>
        ledgerWork(
          root,
          `lane:${unit}`,
          runs.list.pipe(
            Effect.flatMap((tables) => runOf(unit, tables)),
            Effect.orElseSucceed(() => Option.none<string>()),
            // The unit opened on the host's ledger with its lane, under its run.
            Effect.tap((tabled) => ledgerStore.write(UnitMoves.laneWrites(ledgerPlace, UnitMoves.laneRun(tabled, run), unit, lane))),
            // The digest names the run by its name (its record's dir holds the name, there being no run dir).
            Effect.flatMap((tabled) => fork(digest.lane(root, unit, lane, Option.orElse(tabled, () => run)))),
            Effect.asVoid,
          ),
        )

      /** A lane: the unit's Rift, answered when one is its own, else made. */
      const lane = (input: Tools.OrchestrateInput, sessionID: string) =>
        Effect.gen(function* () {
          const unit = input.unit ?? ""
          const branch = Tools.laneBranchOf({ ...input, unit })
          const source = Option.fromUndefinedOr(input.source)
          // Named without a source, a unit's lane is found in whichever repository it is in (repositories.ts); made, in the session's.
          const fastOpts: FastLaneOptions = { inspectUnits: [unit], includeState: false }
          const listed = yield* Option.match(source, {
            onNone: () => Effect.map(reposOf(sessionID, fastOpts), (repos) => ({ source: repos.home.source, rifts: Repos.lanesIn(repos), workrift: repos.home.workrift })),
            onSome: () => listLanes(sessionID, source, fastOpts),
          })
          // On the workbox, workrift names a Rift after its branch; elsewhere it is the unit's.
          const name = Option.getOrElse(Option.liftPredicate(workriftName(branch), () => listed.workrift), () => unit)
          const decided = Tools.laneDecision(unit, branch, name, listed.workrift, listed.rifts)
          if ("refused" in decided) return yield* failWith(decided.refused)
          const purpose = Option.map(Option.fromUndefinedOr(input.purpose), (text) => text.trim())
          // The naming rule warns, never refuses (tools.ts `namingWarnings`).
          const warnings = Tools.namingWarnings(unit, listed.rifts)
          if ("found" in decided) {
            // A purpose given for a lane that exists becomes its purpose; the same one again writes nothing.
            const found = decided.found
            const lane = yield* Option.match(Option.filter(purpose, (text) => text !== found.purpose), {
              onNone: () => Effect.succeed(found),
              onSome: (text) => describeRift({ sessionID, path: found.path, purpose: text }).pipe(Effect.map((answer) => answer.rift)),
            })
            yield* noteLane(sessionID, unit, lane, Option.fromUndefinedOr(input.run))
            return {
              answer: Tools.laneAnswer(UnitMoves.laneRun(Option.none(), Option.fromUndefinedOr(input.run)), unit, lane, false, [...warnings, ...Tools.laneWarnings(unit, lane, listed.workrift)]),
              start: Option.none<string>(),
              path: lane.path,
              branch: Option.getOrElse(Option.fromUndefinedOr(lane.branch), () => branch),
              run: Option.getOrElse(Option.fromUndefinedOr(input.run), () => REPOSITORY_RUN),
              purpose: Option.orElse(purpose, () => Option.fromUndefinedOr(lane.purpose)),
            }
          }
          const prepareBase = Option.fromUndefinedOr(mainLine.prepareLaneBase)
          const hadBranch = Option.isSome(prepareBase) && Option.isSome(yield* mainLine.commitOf(listed.source, `refs/heads/${branch}`))
          // `mark`: the lane is marked as made here, on its branch, so a later switch to another branch is refused.
          const ask = { sessionID, branch, name: decided.make, mark: true, ...Option.match(purpose, { onNone: () => ({}), onSome: (text) => ({ purpose: text }) }) }
          const created = yield* createRift(Option.match(source, { onNone: () => ask, onSome: (directory) => ({ ...ask, source: directory }) }))
          const baseSyncOpt = yield* Option.match(Option.filter(prepareBase, () => !hadBranch), {
            onNone: () => Effect.succeed(Option.none<LaneBaseSync>()),
            onSome: (prepare) => Effect.map(prepare(created.rift.path, listed.source, branch), Option.some),
          })
          const madeLane: Tools.Lane = Option.match(Option.filter(baseSyncOpt, (sync) => sync.kind === "advanced"), {
            onNone: () => created.rift,
            onSome: (sync) => ({ ...created.rift, head: sync.head }),
          })
          yield* noteLane(sessionID, unit, madeLane, Option.fromUndefinedOr(input.run))
          // The record keeps the lane's workspace (a land of it claims for the unit) and the commit it started at (shown only).
          return {
            answer: Tools.laneAnswer(UnitMoves.laneRun(Option.none(), Option.fromUndefinedOr(input.run)), unit, madeLane, true, warnings, Option.getOrUndefined(baseSyncOpt)),
            start: Option.some(madeLane.head),
            path: madeLane.path,
            branch: Option.getOrElse(Option.fromUndefinedOr(madeLane.branch), () => branch),
            run: Option.getOrElse(Option.fromUndefinedOr(input.run), () => REPOSITORY_RUN),
            purpose,
          }
        })

      /** A verify's clean checkout: the workspace `verify-<batch>` detached at `at`, answered when it exists, else made. */
      const verifyLane = (sessionID: string, batch: string, at: string, source: Option.Option<string> = Option.none()) =>
        Effect.gen(function* () {
          const name = Tools.verifyLaneOf(batch)
          const listed = yield* listLanes(sessionID, source, { includeState: false })
          const found = Tools.laneNamed(name, listed.rifts)
          if (Option.isSome(found)) return { lane: found.value, made: false }
          const ask = { sessionID, branch: name, name, at }
          const created = yield* createRift(Option.match(source, { onNone: () => ask, onSome: (directory) => ({ ...ask, source: directory }) }))
          return { lane: created.rift, made: true }
        })

      /** A verify of a batch the root names: the verifier's clean checkout at the head, and the subagent call that starts it. */
      const verifyBatch = (batch: string, input: Tools.OrchestrateInput, sessionID: string) =>
        Effect.gen(function* () {
          const chosen = Option.match(Option.fromUndefinedOr(input.head), { onNone: () => "origin" as const, onSome: () => "given" as const })
          const { lane, made } = yield* verifyLane(sessionID, batch, input.head ?? "origin/HEAD")
          return Tools.verifyAnswer(Option.getOrElse(Option.fromUndefinedOr(input.run), () => REPOSITORY_RUN), batch, lane, made, chosen)
        })



      /** Accepted verdicts for open units and any explicitly asked units, matching each lane's exact current head (repositories.ts). */
      const acceptedOf = (tables: ReadonlyArray<RunTable>, lanes: ReadonlyArray<Tools.Lane>, workrift: boolean, asked: ReadonlyArray<Tools.LandUnit> = []) =>
        Repos.acceptedOf(tables, lanes, workrift, asked).pipe(Effect.provideService(RunDocs, runDocs))

      /** The fleet's heads for a candidate verify at `candidateHead`: the candidate's dotfiles commit and the fork's HEAD; none unless both resolve. */
      const fleetHeads = (candidateHead: string) =>
        Option.match(Option.fromNullishOr(options.fleet), {
          onNone: () => Effect.succeedNone,
          onSome: (fleet) =>
            mainLine.commitOf(fleet.fork, "HEAD").pipe(
              Effect.map((fork) =>
                Option.flatMap(
                  Option.liftPredicate(candidateHead, (sha) => /^[0-9a-f]{40}$/.test(sha)),
                  (dotfiles) => Option.map(fork, (f) => ({ dotfiles, fork: f })),
                ),
              ),
            ),
        })

      /** A unit as a candidate batch's brief records it at its lane head: its run, round and newest request. */
      const candidateUnitOf = (unit: string, lane: Tools.Lane, tables: ReadonlyArray<RunTable>) =>
        Effect.gen(function* () {
          const run = yield* runOf(unit, tables)
          const docs = yield* Option.match(run, { onNone: () => Effect.succeedNone, onSome: (name) => Effect.map(runDocs.unit(name, unit), Option.some) })
          const request = Option.flatMap(docs, (each) => each.request)
          const round = Option.getOrElse(
            Option.orElse(Option.map(request, (each) => each.round), () => Tools.roundIn(unit, tables)),
            () => 1,
          )
          return {
            unit,
            round,
            head: lane.head,
            run,
            request: Option.map(request, (each) => each.name),
          } satisfies Tools.CandidateBatchUnit
        })

      /**
       * A candidate verify: for each repository the named (default: all awaiting-verify) units' lanes are in, merges
       * its default branch (`origin/HEAD`, or `head`) with those units' lane heads in its `verify-<batch>`, writes the batch
       * file recording each unit's verified lane head, and returns the verifier subagent call (repositories.ts `verifyIn`).
       */
      const verify = (input: Tools.OrchestrateInput, sessionID: string, callID: string) =>
        Effect.gen(function* () {
          const asked = Option.fromUndefinedOr(input.head)
          const tables = yield* runs.list
          const repos = yield* reposOf(sessionID)
          const lanes = Repos.lanesIn(repos)
          const accepted = yield* acceptedOf(tables, lanes, repos.home.workrift).pipe(
            Effect.catchTag("LedgerUnavailable", (down) => failWith(`orchestrate: verify: the ledger does not answer, so no verdict reads and no candidate was built: ${down.reason}`)),
          )
          const resolved = Tools.resolveVerify(input, tables, lanes, repos.home.workrift, accepted)
          if ("refused" in resolved) return yield* failWith(resolved.refused)
          const noRecords: ReadonlyArray<Schema.Json> = []
          if ("nothing" in resolved) return { text: resolved.nothing, pushed: {}, records: noRecords }
          if ("rawBatch" in resolved) return { text: yield* verifyBatch(resolved.rawBatch, input, sessionID), pushed: {}, records: noRecords }
          // One candidate for each repository the units' lanes are in, built on that repository's default branch.
          const groups = Repos.byRepository(repos, resolved.units, (each) => each.lane.path)
          if (groups.length > 1 && Predicate.isNotUndefined(input.batch))
            return yield* failWith(
              `orchestrate: verify: the units are in ${groups.length} repositories (${groups.map((group) => group.source).join(", ")}), and a batch name names one candidate: name one repository's units, or leave batch out.`,
            )
          const chosen = Option.match(asked, { onNone: () => "origin" as const, onSome: () => "given" as const })
          const ports: Repos.VerifyPorts<Tool.Error, never> = {
            verifyLane: (source, name, at) => verifyLane(sessionID, name, at, source),
            batchUnit: (unit, lane) => candidateUnitOf(unit, lane, tables),
            fleetHeads,
          }
          const built = yield* Effect.forEach(groups, (group) =>
            Effect.gen(function* () {
              const done = yield* Repos.verifyIn(ports, group, Repos.checkoutOf(group, checkout), asked, Option.fromUndefinedOr(input.batch)).pipe(
                Effect.provideService(MainLine, mainLine),
                Effect.provideService(RunDocs, runDocs),
                Effect.catchTag("Refused", (refused) => failWith(refused.message)),
              )
              const name = done.batch.name
              const batchUnits = done.batch.units
              // The record and its metadata name the batch and the units it covers: the dock shows the batch's verifier on those units' rows.
              yield* dockRecorded(sessionID, DockRecord.DockChange.cases.Verified.make({ batch: { batch: name, units: batchUnits.map((each) => each.unit) } }))
              const verifyRecord = yield* buildUnitVerifyRecord(
                {
                  sessionID,
                  callID,
                  run: Option.getOrElse(done.run, () => REPOSITORY_RUN),
                  batch: name,
                  base: done.batch.base,
                  heads: batchUnits.map((u) => ({ unit: u.unit, head: u.head })),
                },
                sequencer.next,
              )
              const ingested = yield* ingestStagedReceipts(group.items.map(({ unit, lane: unitLane }) => ({ unit, path: unitLane.path })))
              const receiptRecords = yield* buildGateReceiptRecords(sessionID, callID, ingested, sequencer.next)
              return {
                text: Tools.candidateVerifyAnswer(done.batch, done.run, done.lane, done.made, chosen),
                batch: name,
                units: batchUnits.map((each) => each.unit),
                records: [verifyRecord, ...receiptRecords],
              }
            }),
          )
          return {
            text: built.map((each) => each.text).join("\n\n"),
            pushed: { batch: built.map((each) => each.batch).join(", "), units: built.flatMap((each) => each.units) },
            records: built.flatMap((each) => each.records),
          }
        })

      /**
       * A land: the units resolved to their Rifts from the run tables and the Rift list, landed by the rift plugin's
       * land. Its answer's metadata names what it pushed and each workspace's merged head, as the work tool's land does
       * (`{ pushed, landed }`): the plugin writes its lands to the host's ledger (`landRecorded`), where the dock reads a unit landed.
       */
      const land = (input: Tools.OrchestrateInput, sessionID: string, callID: string) =>
        Effect.gen(function* () {
          const tables = yield* runs.list
          const repos = yield* reposOf(sessionID)
          const lanes = Repos.lanesIn(repos)
          const accepted = yield* acceptedOf(tables, lanes, repos.home.workrift, Option.getOrElse(Option.fromUndefinedOr(input.units), () => [])).pipe(
            Effect.catchTag("LedgerUnavailable", (down) => failWith(`orchestrate: land: the ledger does not answer, so no verdict reads and nothing was landed: ${down.reason}`)),
          )
          const resolved = Tools.resolveLand(input, tables, lanes, repos.home.workrift, accepted)
          if ("refused" in resolved) return yield* failWith(resolved.refused)
          const noRecords: ReadonlyArray<Schema.Json> = []
          if ("nothing" in resolved) return { text: resolved.nothing, pushed: {}, records: noRecords }
          const rifts = resolved.rifts.map((rift) => ({ path: rift.path, unit: rift.unit }))
          // Each repository's units land in one land of their own, its base the one their lanes are workspaces of.
          const lands = yield* Repos.landAcross(repos, checkout, rifts, accepted, (group) =>
            riftRpc()
              .land({ sessionID, rifts: group.items.map((rift) => ({ path: rift.path, unit: rift.unit })) })
              .pipe(Effect.flatMap(Schema.decodeUnknownEffect(LandAnswered)), Effect.mapError(unanswered), Effect.flatMap(answeredOr)),
          ).pipe(
            Effect.provideService(MainLine, mainLine),
            Effect.catchTag("Refused", (refused) => failWith(refused.message)),
          )
          // Each lane the land moved to its candidate is said first, as done.
          const each = yield* Effect.forEach(lands, ({ group, answer, moved }) =>
            Effect.map(landedIn(group, answer, accepted, sessionID, callID), (done) => ({ ...done, text: [...moved.map(Tools.laneMovedLine), done.text].join("\n") })),
          )
          const section = yield* recordSection(sessionID, false)
          const quota = yield* poolQuotaRows
          const one = Arr.match(each, { onEmpty: () => Option.none<(typeof each)[number]>(), onNonEmpty: (all) => Option.liftPredicate(all[0], () => all.length === 1) })
          return {
            text: [Tools.landAnswer(resolved.warnings, each.map((done) => done.text).join("\n")), ...section.lines, ...quota].join("\n"),
            // One repository's land names what it pushed as before; several name each one's.
            pushed: Option.match(one, { onSome: (done) => done.pushed, onNone: () => ({ pushes: each.map((done) => ({ source: done.source, ...done.pushed })) }) }),
            records: each.flatMap((done) => done.records),
          }
        })

      /** One repository's land answered: its digest line, fleet publish (the session's own), ledger rows, and records. */
      const landedIn = (
        group: Repos.Group<{ readonly path: string; readonly unit: string }>,
        landed: Extract<typeof LandAnswered.Type, { readonly outcome: "answered" }>,
        accepted: ReadonlyMap<string, Tools.AcceptedVerdict>,
        sessionID: string,
        callID: string,
      ) =>
        Effect.gen(function* () {
          const rifts = group.items
          // The land is the ledger's (`landRecorded` below sees each unit landed); the fleet target publishes from the
          // accepted batch at the pushed commit, for the session's own repository.
          const newestAccepted = Arr.reduce(
            rifts.flatMap((rift) => Option.toArray(Option.fromUndefinedOr(accepted.get(rift.unit)))),
            Option.none<Tools.AcceptedVerdict>(),
            (best, each) => Option.orElse(Option.filter(best, (found) => found.at >= each.at), () => Option.some(each)),
          )
          yield* Effect.forEach(Option.toArray(Tools.pushedOf(landed.text)), (pushed) =>
            digest.landed(sessionID, rifts.map((rift) => rift.unit), pushed).pipe(
              Effect.andThen(
                Option.match(Option.filter(newestAccepted, () => group.home), {
                  onNone: () => Effect.void,
                  onSome: (verdict) =>
                    verdicts.publish({
                      root: Option.some(sessionID),
                      batch: verdict.batch,
                      run: Option.some(verdict.run),
                      report: Option.none(),
                      checkout,
                      dotfiles: pushed,
                    }),
                }),
              ),
            ),
          { discard: true })
          // The land event: each workspace the work land pushed, with the head it merged (its structured answer, the one
          // source of what landed); a land that did not push names none.
          const landEvents = yield* landRecorded(sessionID, ORCHESTRATE_LAND, landed.landed ?? [], Option.fromUndefinedOr(landed.pushed))
          const pushed = Option.match(Option.all({ pushed: Option.fromUndefinedOr(landed.pushed), landed: Option.fromUndefinedOr(landed.landed) }), {
            onNone: () => ({}),
            onSome: (both) => both,
          })
          const pushedSha = Option.getOrElse(Option.fromUndefinedOr(landed.pushed), () => "")
          const mergedHead = Option.match(Arr.head(Option.getOrElse(Option.fromUndefinedOr(landed.landed), () => [])), {
            onNone: () => pushedSha,
            onSome: (first) => first.head,
          })
          const landRun = Option.match(newestAccepted, {
            onNone: () => REPOSITORY_RUN,
            onSome: (verdict) => verdict.run,
          })
          const landRecord = yield* buildUnitLandRecord(
            {
              sessionID,
              callID,
              run: landRun,
              units: rifts.map((rift) => rift.unit),
              head: mergedHead,
              pushed: pushedSha,
            },
            sequencer.next,
          )
          const commitRecord = yield* buildCommitmentEventsRecord(
            { sessionID, callID, repo: checkout, events: landEvents },
            sequencer.next,
          )
          const ingested = yield* ingestStagedReceipts(rifts)
          const receiptRecords = yield* buildGateReceiptRecords(sessionID, callID, ingested, sequencer.next)
          return { source: group.source, text: landed.text, pushed, records: [landRecord, ...Option.toArray(commitRecord), ...receiptRecords] }
        })

      /** Who calls the record: the root, or a subagent's session as a worker. */
      const actorOf = (sessionID: string) => Effect.map(isChild(sessionID), (child): Actor => ({ id: sessionID, role: Match.value(child).pipe(Match.when(true, () => "worker" as const), Match.orElse(() => "root" as const)) }))
      const withCapturedCommitments = <A, E, R>(work: Effect.Effect<A, E, R | CommitmentRecord>) =>
        Effect.gen(function* () {
          const captured: Array<RecordEvent> = []
          const recording = CommitmentRecord.of({
            ...commitments,
            run: (command, context) =>
              commitments.run(command, context).pipe(
                Effect.tap((done) => Effect.sync(() => void captured.push(...done.events))),
              ),
          })
          const value = yield* work.pipe(Effect.provideService(CommitmentRecord, recording))
          return { value, events: captured }
        })

      /** Only printable text crosses the record tool's host boundary, even when the handler throws. */
      const recordCall = (
        work: Effect.Effect<Printable, Printable, CommitmentRecord | Evidence>,
        metadata: { readonly action: Commitments.CommitmentsInput["action"] } | { readonly id: Printable },
        call: { readonly sessionID: string; readonly messageID: string; readonly id: string; readonly tool: string },
      ) =>
        withCapturedCommitments(work).pipe(
          Effect.provideService(Evidence, evidence),
          Effect.catchCauseIf(Cause.hasDies, recordFailure),
          Effect.mapError((why) => new Tool.Error({ message: why })),
          Effect.flatMap(({ value: text, events }) =>
            Effect.gen(function* () {
              if (events.length === 0) return { content: [{ type: "text" as const, text }], metadata }
              // A cell's calls share its call id: the claim carries the events, so each write is its own record.
              const fresh = yield* logCalls.claim(logCallKey(call.sessionID, call.messageID, call.id, call.tool) + "\u0000" + eventsKeyOf(events))
              if (!fresh) return { content: [{ type: "text" as const, text }], metadata }
              const rec = yield* buildCommitmentEventsRecord(
                { sessionID: call.sessionID, callID: call.id, repo: checkout, events },
                sequencer.next,
              )
              return { content: [{ type: "text" as const, text }], metadata: withRecords(metadata, Option.toArray(rec)) }
            }),
          ),
        )
      /** The record's reads: the standing's facts for the session, and an import's register from a copy of its file. */
      const readsOf = (sessionID: string): Commitments.Reads => ({
        facts: (snapshot) => factsNow(sessionID, snapshot),
        register: ErgoRegister.registerReads,
        checkout,
        // The owner question a reason names, as the questions plugin holds it now; a plugin that does not answer reads nothing.
        question: (ref) =>
          ctx.rpc(QUESTIONS).answered(answeredInput(ref)).pipe(
            Effect.timeout("5 seconds"),
            Effect.map((output) => Option.flatMap(decodeAnswered(output), (read) => questionSeenOf(ref, read))),
            Effect.mapError(() => printable("the questions plugin did not answer, so the owner question cannot be read now; try again")),
          ),
        // The session's answered owner questions, for a refusal's call that cites one; none when the plugin does not answer.
        answered: ctx.rpc(QUESTIONS).kept({ sessionID }).pipe(
          Effect.timeout("5 seconds"),
          Effect.map((output) => Option.match(decodeKept(output), { onNone: () => [], onSome: (read) => keptSeenOf(sessionID, read) })),
          Effect.orElseSucceed((): ReturnType<typeof keptSeenOf> => []),
        ),
        // Whether git has a commit on the default branch of this checkout: a decide's commit evidence.
        landed: (commit) => Effect.map(Commitments.onMainAmong(mainLine, checkout, [commit]), (onMain) => onMain.has(commit)),
        // The caller's user turn (or its newest) from the host's session store: never a synthetic message (Commitments.userTurnOf).
        turn: (ref) =>
          Schema.decodeEffect(LatchChild)(sessionID).pipe(
            Effect.flatMap(seenOf),
            Effect.timeout("5 seconds"),
            Effect.map((messages) => Commitments.userTurnOf(messages, sessionID, ref)),
            Effect.mapError(() => printable("the session's turns could not be read now; try again")),
          ),
      })
      /** The lane hook: the unit's commitment got or made, owned by the unit and started; its open ones named after the lane's answer. */
      const laneRecorded = (input: Tools.OrchestrateInput, sessionID: string, made: { readonly answer: string; readonly start: Option.Option<string>; readonly path: string }) => recordProblem(
        Effect.gen(function* () {
          const unit = input.unit ?? ""
          const answer = made.answer
          const now = yield* Clock.currentTimeMillis
          const done = yield* commitments.run(RecordCommand.cases.lane.make({ run: input.run ?? Commitments.DEFAULT_RUN, unit, startHead: made.start, path: Option.some(made.path) }), {
            actor: { id: sessionID, role: "root" },
            now,
          })
          return { text: Commitments.beforeStart(answer, Commitments.laneLine(unit, openOf(done.snapshot, unit))), events: done.events }
        }).pipe(Effect.mapError(Commitments.whyOf)),
        (why) => Effect.succeed({ text: Commitments.beforeStart(made.answer, printed`${why}: the unit's commitment was not recorded.`), events: [] }),
      )

      /**
       * A land event recorded (taken from unit 2's "pass after a land"): each workspace a land pushed, with the head it
       * merged, claims for the open commitment whose lane it is (`Commitments.landClaimsOf`), as `by`'s hand-back routed
       * at once; then one pass, where git's ancestry alone decides landed. A workspace no commitment recorded claims
       * nothing, and the same event again claims nothing new. A record that refuses is logged and fails no land.
       */
      const landRecorded = (sessionID: string, by: string, landed: ReadonlyArray<Commitments.LandedLane>, pushed: Option.Option<string>) => Effect.andThen(
        // Each landed lane's units seen landed on the host's ledger, where the dock reads them landed (`ledgerWork`: off
        // the land's answer on the host's ledger, its rows noted once written). A ledger down reads again later.
        ledgerWork(
          sessionID,
          `land:${by}`,
          Effect.suspend(() => ledgerStore.units(ledgerPlace.repo)).pipe(
            Effect.retry({ schedule: Schedule.spaced(Duration.millis(ProcessLedgerStore.DEFAULTS.retryMs)), times: LAND_READS }),
            Effect.flatMap((units) => ledgerStore.write(UnitMoves.landedWrites(units, landed, pushed))),
            Effect.catchTag("LedgerUnavailable", (unavailable) => warnRecord(printable("orchestrate: a land was not written to the ledger"), printable(unavailable.reason))),
            Effect.asVoid,
          ),
        ).pipe(Effect.when(Effect.succeed(landed.length > 0)), Effect.asVoid),
        recordProblem(
          withCapturedCommitments(
            Effect.gen(function* () {
              const actor: Actor = { id: by, role: "plugin" }
              const now = yield* Clock.currentTimeMillis
              const claims = Commitments.landClaimsOf(yield* activeOrRead, landed)
              yield* Commitments.claimsRecorded(claims, by, sessionID, actor, now, (snapshot) => factsNow(sessionID, snapshot))
            }),
          ).pipe(
            Effect.map(({ events }) => events),
            Effect.mapError(Commitments.whyOf),
          ),
          (why) => Effect.as(warnRecord(printable("orchestrate: the land's claims were not recorded"), why), []),
        ),
      )
      /** The status's pass: the claims standing weighed against git now; it claims nothing (`Commitments.passedActive`). Returns the active snapshot after the pass. */
      const passNow = (sessionID: string, prelisted?: AcrossLanes) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          return yield* Commitments.passedActive({ id: ORCHESTRATE_PASS, role: "plugin" }, now, (snapshot) => factsWith(sessionID, snapshot, prelisted)).pipe(
            Effect.provideService(CommitmentRecord, commitments),
          )
        }).pipe(
          Effect.mapError(Commitments.whyOf),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
            return warnRecord(printable("orchestrate: the status's pass was not recorded"), failureText(cause)).pipe(Effect.andThen(activeOrRead))
          }),
        )

      // A land through the work plugin's tool (`work`, or its alias `rift`) is a land event too: its pushed answer's
      // structured result (`pushed`, `landed`) names each workspace and the head it merged. Absent or malformed (a land
      // that did not push, an older work plugin) is no event, and nothing here fails the tool's call.
      yield* ctx.tool.hook("execute.after", (event) => {
        if (!WORK_TOOLS.includes(event.tool) || event.status !== "completed") return Effect.void
        return Option.match(Commitments.workLandOf(event.result.metadata), {
          onNone: () => Effect.void,
          onSome: (land) => landRecorded(event.sessionID, WORK_LAND, land.landed, Option.some(land.pushed)),
        }).pipe(Effect.catchCauseIf(Cause.hasDies, (cause) =>
          warnRecord(printable("orchestrate: a work land's event was not read"), failureText(cause)),
        ))
      })

      // The `commitments` tool (mods/orchestrate/commitments-tool.ts): the root's reads and writes of the record. A
      // subagent's call is refused, as its lane, land or verify is.
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: Commitments.COMMITMENTS,
          description: Commitments.COMMITMENTS_DESCRIPTION,
          input: Commitments.CommitmentsInput,
          options: { codemode: false },
          execute: (input, context) => recordCall(
            Effect.gen(function* () {
              if (yield* isChild(context.sessionID)) return yield* Effect.fail(yield* Commitments.childRefusalOf(input))
              const now = yield* Clock.currentTimeMillis
              return yield* Commitments.answerOf(input, { id: context.sessionID, role: "root" }, now, readsOf(context.sessionID))
            }),
            { action: input.action },
            { sessionID: context.sessionID, messageID: context.messageID, id: context.id, tool: Commitments.COMMITMENTS },
          ),
        }),
      )
      // The `follow_up` tool: a worker files one unowned commitment; it closes, owns or re-owns nothing.
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: Commitments.FOLLOW_UP,
          description: Commitments.FOLLOW_UP_DESCRIPTION,
          input: Commitments.FollowUpInput,
          options: { codemode: false },
          execute: (input, context) => recordCall(
            Effect.gen(function* () {
              const actor = yield* actorOf(context.sessionID)
              const now = yield* Clock.currentTimeMillis
              return yield* Commitments.followUpOf(input, actor, context.id, now, checkout)
            }),
            { id: printable(input.id) },
            { sessionID: context.sessionID, messageID: context.messageID, id: context.id, tool: Commitments.FOLLOW_UP },
          ),
        }),
      )

      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: Tools.ORCHESTRATE,
          description: Tools.ORCHESTRATE_DESCRIPTION,
          input: Tools.OrchestrateInput,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              if (input.action !== "status" && (yield* isChild(context.sessionID))) return yield* failWith(Tools.parentRefusal(input.action))
              const refused = refusedInput(input)
              if (Option.isSome(refused)) return yield* failWith(refused.value)
              const noRecords: ReadonlyArray<Schema.Json> = []
              const answered = yield* Match.value(input.action).pipe(
                Match.when("status", () => Effect.map(status(context.sessionID), (text) => ({ text, pushed: {}, records: noRecords }))),
                Match.when("lane", () =>
                  Effect.gen(function* () {
                    const made = yield* lane(input, context.sessionID)
                    const recorded = yield* laneRecorded(input, context.sessionID, made)
                    const laneRec = yield* buildUnitLaneRecord(
                      {
                        sessionID: context.sessionID,
                        callID: context.id,
                        run: made.run,
                        unit: Option.getOrElse(Option.fromUndefinedOr(input.unit), () => ""),
                        branch: made.branch,
                        path: made.path,
                        purpose: made.purpose,
                      },
                      sequencer.next,
                    )
                    const commitRec = yield* buildCommitmentEventsRecord(
                      { sessionID: context.sessionID, callID: context.id, repo: checkout, events: recorded.events },
                      sequencer.next,
                    )
                    return { text: recorded.text, pushed: {}, records: [laneRec, ...Option.toArray(commitRec)] }
                  }),
                ),
                Match.when("verify", () => verify(input, context.sessionID, context.id)),
                Match.when("land", () => land(input, context.sessionID, context.id)),
                Match.exhaustive,
              )
              let emitted: ReadonlyArray<Schema.Json> = noRecords
              if (answered.records.length > 0) {
                const fresh = yield* logCalls.claim(logCallKey(context.sessionID, context.messageID, context.id, Tools.ORCHESTRATE))
                if (fresh) emitted = withUnitRows(answered.records, yield* unitRows.now)
                yield* rowsLater(context.sessionID, `${input.action}:${context.id}`)
              }
              return {
                content: [{ type: "text" as const, text: answered.text }],
                metadata: withRecords({ action: input.action, ...answered.pushed }, emitted),
              }
            }),
        }),
      )

      // The `principles` tool (mods/orchestrate/principles.ts): the principle skills beside the orchestrate skill,
      // read at each call, for roots and subagents alike.
      const principlesDir = dirname(options.skill)
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: Principles.PRINCIPLES,
          description: Principles.PRINCIPLES_DESCRIPTION,
          input: Principles.PrinciplesInput,
          options: { codemode: false },
          execute: (input) =>
            Effect.gen(function* () {
              const answered = Principles.answer(input, yield* PrincipleFiles.read(principlesDir))
              if ("refused" in answered) return yield* failWith(answered.refused)
              return { content: [{ type: "text" as const, text: answered.text }], metadata: { action: input.action } }
            }),
        }),
      )

      yield* ctx.tool.hook("execute.before", (event) => {
        const call = { sessionID: event.sessionID, callID: event.id }
        if (event.tool !== SUBAGENT) return orchestrate.useTool({ call, tool: event.tool }).pipe(Effect.mapError((rejection) => refusal(event.tool, rejection, place)))
        const key = noteKey(event.sessionID, event.id, event.input)
        return orchestrate.startSubagent({ call, from: event.agent, messageID: event.messageID, input: event.input }).pipe(
          Effect.mapError((rejection) => refusal(event.tool, rejection, place)),
          Effect.flatMap((outcome) => {
            if (Option.isNone(outcome) || !isObject(event.input)) return Effect.succeed(outcome)
            const routed = outcome.value._tag === "LatchedStart" ? outcome.value.latched : outcome.value
            // Run the call as the guard routed it, on the role's model when one was chosen.
            const input: Record<string, unknown> = { ...event.input, agent: routed.agent }
            // Fast is decided here (the model it runs on says it): the host's own tool never sees the field.
            delete input.fast
            // So is the force (model.ts `forceOf`): the pool hears it, the host's tool does not.
            delete input.force
            // And the mechanical note. The step stays, with the role it runs as: the call's record and its row read it.
            delete input.mechanical
            Object.assign(input, stepField(Option.fromUndefinedOr(routed.step)))
            if (routed.model !== undefined) input.model = routed.model
            // A named model was dropped (the role's own, or a Codex model an implementor named): with no variant chosen,
            // the role runs on its own model, a follow-up on its child's.
            else if (routed.reason === "model-dropped" || routed.dropped !== undefined) delete input.model
            // A lowered worker's answer tells the parent at what effort it runs and why; and
            // every start's names the model it runs on, as data.
            if (outcome.value._tag === "SubagentStarted") {
              const said = [
                ...(outcome.value.lowered === undefined ? [] : [effortNote(outcome.value)]),
                ...Option.match(Option.fromUndefinedOr(outcome.value.fast), { onNone: () => [], onSome: (fast) => [fastNote(Option.fromUndefinedOr(routed.model), fast)] }),
                ...Option.match(Option.fromUndefinedOr(outcome.value.force), { onNone: () => [], onSome: (force) => [forceNote(force)] }),
              ]
              tellings.set(key, tellingOf({ note: said.join("\n"), model: outcome.value.model }))
            }
            // A latched call names its child, whose answer the subagent tool gives back at once.
            if (outcome.value._tag === "LatchedStart") {
              const kept = outcome.value
              latched.set(kept.child, kept)
              input.sessionID = kept.child
              event.input = input
              return Effect.succeed(outcome)
            }
            event.input = input
            return Effect.succeed(outcome)
          }),
          // A step's start is a digest line once the host runs the call (`execute.after`): held here with its time, as
          // a later hook or the host may still refuse it.
          Effect.tap((outcome) =>
            Effect.forEach(
              Option.toArray(
                Option.flatMap(Option.filter(outcome, (one) => one._tag === "SubagentStarted"), (begun) =>
                  Option.map(Option.fromUndefinedOr(begun.step), (step) => ({ step, child: Option.fromUndefinedOr(begun.child) })),
                ),
              ),
              (begun) =>
                Effect.map(Clock.currentTimeMillis, (t) => {
                  starting.set(callKey(event.sessionID, event.id), { ...begun, t })
                }),
              { discard: true },
            ),
          ),
          // A heavy role's started prompt ends with its footer: a new start's and a follow-up's alike. A latched
          // start's gets its own when it opens (`start`).
          Effect.flatMap((outcome) => {
            const input = event.input
            const asked = decodePrompted(input)
            if (Option.isNone(outcome) || outcome.value._tag !== "SubagentStarted" || Option.isNone(asked) || !isObject(input)) return Effect.void
            const begun = outcome.value
            // An agy worker runs as the role its step names: its footer is that step's, and a new one's prompt
            // carries the step's protocol, as the step's own agent carries it in its system prompt.
            const step = Option.map(Option.fromUndefinedOr(begun.step), (each) => each.role)
            const child = Option.fromNullishOr(begun.child)
            return footed(Option.getOrElse(step, () => begun.agent), child, asked.value.prompt).pipe(
              Effect.map((prompt) => {
                event.input = { ...input, prompt: withProtocol(begun.agent, step, Option.isNone(child), prompt) }
              }),
            )
          }),
        )
      })

      /**
       * LV-2b: a step's hand-back moves its unit on the ledger, and no message of the plugin's follows it; so the rows
       * the ledger wrote go to the root that started the step as one silent line (it wakes nothing), the record in its
       * metadata only. Once per move: a retried idle event finds no row changed. A root that is gone or refuses it
       * leaves the ledger as written.
       */
      const noteMoved = (sessionID: string) =>
        Effect.flatMap(sessions.parentOf(sessionID), (parent) => Effect.forEach(Option.toArray(Option.fromUndefinedOr(parent)), (root) => noteRows(root, sessionID), { discard: true }))

      /** A step's hand-back as a digest line, under the session that started it; a session that is no step's writes none. */
      const noteHandBack = (sessionID: string) =>
        Effect.gen(function* () {
          const agent = Option.fromUndefinedOr(yield* sessions.agentOf(sessionID))
          const parent = Option.fromUndefinedOr(yield* sessions.parentOf(sessionID))
          const words = Option.getOrElse(Option.fromUndefinedOr(yield* sessions.lastWordsOf(sessionID)), () => "")
          yield* Effect.forEach(Option.toArray(Option.zipWith(agent, parent, (role, root) => ({ role, root }))), (step) => digest.handedBack(step.root, sessionID, step.role, words), {
            discard: true,
          })
        }).pipe(Effect.ignoreCause)

      // A role's subagent that goes idle may have handed back: its unit moves in the run's log, and a verifier's
      // `accepted` records the fleet target (once per verdict, off the idle path: the record reads git).
      yield* ctx.session.hook("experimental.idle", (event) =>
        Effect.gen(function* () {
          // What still runs of its own: a step idle with its shell or subagent running has not ended.
          backgrounds.set(event.sessionID, event.background.filter((work) => work.sessionID === event.sessionID).length)
          yield* orchestrate.handBack({ sessionID: event.sessionID })
          // Its rows once the ledger wrote them, before the step's end reaches its root: the note is in the root's turn
          // that the step's end starts, never behind the root's next prompt.
          yield* noteMoved(event.sessionID)
          yield* verdicts.handBack(event.sessionID).pipe(Effect.ignoreCause, fork)
          yield* noteHandBack(event.sessionID).pipe(fork)
          // The rows its calls' writes moved, owed since a call answered without them: noted off the turn's end.
          yield* Effect.forEach(Option.toArray(Option.fromUndefinedOr(rowsOwed.get(event.sessionID))), (from) =>
            Effect.andThen(Effect.sync(() => rowsOwed.delete(event.sessionID)), fork(noteRows(event.sessionID, from))), { discard: true })
        }),
      )
      yield* ctx.tool.hook("execute.after", (event) => {
        if (event.tool !== SUBAGENT) return Effect.void
        const metadata = event.status === "completed" ? event.result.metadata : undefined
        const child = isObject(metadata) && typeof metadata.sessionID === "string" ? metadata.sessionID : undefined
        // The call ran: a step it started is a digest line now, naming its child; one that failed started nothing.
        const key = callKey(event.sessionID, event.id)
        const begun = Option.fromUndefinedOr(starting.get(key))
        starting.delete(key)
        const noted = Option.filter(begun, () => event.status === "completed").pipe(
          Option.map((step) =>
            digest.started(event.sessionID, Option.orElse(Option.fromUndefinedOr(child), () => step.child), step.step, step.t).pipe(fork, Effect.asVoid),
          ),
          Option.getOrElse(() => Effect.void),
        )
        const launch = Option.flatMap(Option.liftPredicate(metadata, isObject), ({ status }) => readLaunchStatus(status))
        const status: Status = event.status === "error"
          ? "error"
          : Option.getOrElse(launch, () => "completed")
        return Effect.andThen(
          noted,
          orchestrate.finishSubagent({
            call: { sessionID: event.sessionID, callID: event.id },
            ...(child === undefined ? {} : { child }),
            status,
          }),
        )
      })
    }),
  })

export const make = withTaskFork(Effect.forkIn)

export default make(live, liveHeavy, liveRecord, liveLedger, liveDocuments)
