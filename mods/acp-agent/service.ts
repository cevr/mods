// What the agy workers need from outside, as contracts: an ACP agent to talk
// to, the code cell that runs its tool calls, the host's sessions, the pool's
// view of agy's quota, the usage record, and the spool its tool calls arrive
// through. Implementations: process/ (agy over stdio, the spool), opencode/
// (the host's sessions, the kernel, the pool's RPC, the plugin's storage) and
// memory/ (the tests').
import { Context, type Effect, type Option, Schema, type Scope } from "effect"
import type { Said } from "./acp.ts"
import type { Law, PoolWidth } from "./admission.ts"
import { type Pace, Window } from "./logins.ts"
import type { Reply, Call } from "./spool.ts"
import type { PromptUsage } from "./turn.ts"
import type { Quota, Turn } from "./usage.ts"

/** The agent could not be started or talked to: its words, never a token. */
export class AgentFailed extends Schema.TaggedError<AgentFailed>()("AgentFailed", { message: Schema.String }) {}

/** agy's process ended while a request was waiting: what is known of its end (exit code or signal, last stderr lines). */
export class AgentExited extends Schema.TaggedError<AgentExited>()("AgentExited", { message: Schema.String }) {}

/** A child session could not be made. */
export class SessionFailed extends Schema.TaggedError<SessionFailed>()("SessionFailed", { message: Schema.String }) {}

/** How one prompt's turn ended, as the agent told it. */
export interface TurnEnd {
  readonly stopReason: string
  readonly text: string
  readonly usage: Option.Option<PromptUsage>
  readonly error: Option.Option<string>
  /** What the prompt cost in USD, when agy reported its conversation's cost during it (usage_update); never estimated. */
  readonly cost?: number
}

/** One ACP conversation with a running agent: its id, model and tier, and its prompt. */
export interface Conversation {
  readonly conversationId: string
  readonly model: string
  readonly tier: Option.Option<string>
  /** The models agy offers the login, as its session lists them (none when it lists none). */
  readonly models: ReadonlyArray<string>
  /** The conversation is one agy loaded again (`Where.resume`), its history kept; else a new one. */
  readonly resumed: boolean
  /**
   * Prompt once; what agy says as it goes (its reply's pieces, its thinking, its tool calls) goes to `onSaid` in the
   * order agy streams it. The turn's text is its reply's pieces alone.
   */
  readonly prompt: (text: string, onSaid?: (said: Said) => Effect.Effect<void>) => Effect.Effect<TurnEnd, AgentFailed | AgentExited>
  /** Ask agy to stop the turn it is on (session/cancel); never fails. */
  readonly cancel: Effect.Effect<void>
}

/** The login's home has no sign-in agy takes: agy answered "Authentication required". */
export class NeedsSignIn extends Schema.TaggedError<NeedsSignIn>()("NeedsSignIn", {}) {}

/** Where an agent runs: its working directory (the lane), and the home of the login it goes out on (agy's HOME). */
export interface Where {
  readonly cwd: string
  readonly home: string
  /** A conversation of an agy that ended, to load again (`session/load`); a new one when agy cannot. */
  readonly resume: Option.Option<string>
  /** The model the caller chose (`session/set_model`); agy's default when none. */
  readonly model: Option.Option<string>
  /**
   * A worker placed in a box (cmd/box): its workspace there, absolute in the box, which agy is given as the conversation's
   * folder (its cell's worker runs there, so the paths it sees are the box's); and agy's own file system and terminal
   * requests are refused by name, never served on this host. Absent: as before, its session's folder here.
   */
  readonly box?: Option.Option<string>
}

/** An ACP agent: open starts it and a conversation, for as long as the scope lasts; the scope's end stops its process group. */
export class Agents extends Context.Service<
  Agents,
  { readonly open: (where: Where) => Effect.Effect<Conversation, AgentFailed | AgentExited | NeedsSignIn, Scope.Scope> }
>()("@dotfiles/opencode-acp-agent/Agents") {}

/**
 * Why a usage read gave no reading, as a closed class: never agy's own words (no token, id, email or path from its
 * output is ever kept or said).
 */
export const UsageFailure = Schema.Literals([
  "signed-out",
  "network",
  "timeout",
  "rate-limited",
  "malformed-answer",
  "exit-nonzero",
  "unavailable",
  "unknown",
])
export type UsageFailure = typeof UsageFailure.Type

/**
 * What agy's `/usage` in a login's home came to: its windows, a sign-in it needs, a closed class for why nothing
 * read, or that agy is not set up on this host (no agy to run, or one too old to take the flags the plugin gives it).
 */
export const UsageRead = Schema.TaggedUnion({
  Read: { windows: Schema.Array(Window) },
  SignedOut: {},
  NotRead: { failure: UsageFailure },
  Unavailable: { failure: UsageFailure },
})
export type UsageRead = typeof UsageRead.Type

/** A login's last `/usage` reading and when it was taken, as every instance of the plugin on the host shares it. */
export const SharedReading = Schema.Struct({ at: Schema.Finite, read: UsageRead })
export type SharedReading = typeof SharedReading.Type

/**
 * The logins' last `/usage` readings, one place for every instance of the plugin on the host (each server loads it
 * more than once), so a login's agy is read at most once per READ_EVERY_MS whoever asks. `claim` lets one instance
 * read a login at a time (a claim older than its stale bound is taken over); `publish` keeps the reading and ends
 * the claim; `release` ends it without one. Never fails: a share that cannot be used reads as empty and claims as granted.
 */
export class UsageShare extends Context.Service<
  UsageShare,
  {
    readonly last: (label: string) => Effect.Effect<Option.Option<SharedReading>>
    readonly claim: (label: string, now: number) => Effect.Effect<boolean>
    readonly publish: (label: string, reading: SharedReading) => Effect.Effect<void>
    /** Gives up this instance's claim of `label` without a reading (another's, published since, is used instead). */
    readonly release: (label: string) => Effect.Effect<void>
  }
>()("@dotfiles/opencode-acp-agent/UsageShare") {}

/**
 * What `agy models` in a login's home came to: the ids it lists, a sign-in it needs, or why it listed none (agy not
 * on this host, one too old, or no answer in time).
 */
export const ModelsRead = Schema.TaggedUnion({
  Listed: { models: Schema.Array(Schema.String) },
  SignedOut: {},
  Unavailable: { why: Schema.String },
})
export type ModelsRead = typeof ModelsRead.Type

/** How a sign-in in a login's home ended. */
export const SignInEnd = Schema.TaggedUnion({
  SignedIn: {},
  AlreadySignedIn: {},
  Skipped: {},
  Failed: { why: Schema.String },
})
export type SignInEnd = typeof SignInEnd.Type

/**
 * agy's own command line in one login's home. `usage` never fails. `signIn` asks `ask` for the code once agy shows its
 * URL (none skips). `signOut` runs agy's /logout and answers whether it did.
 */
export class AgyCli extends Context.Service<
  AgyCli,
  {
    readonly usage: (home: string) => Effect.Effect<UsageRead>
    readonly signIn: (home: string, ask: (url: string) => Effect.Effect<Option.Option<string>>) => Effect.Effect<SignInEnd>
    readonly signOut: (home: string) => Effect.Effect<boolean>
    /** The models agy offers the login (`agy models`): the ids it lists, a sign-in it needs, or why it listed none. */
    readonly models: (home: string) => Effect.Effect<ModelsRead>
    /** When a sign-in made through `signIn` (this process or another) last ended signed in; none if never. No agy runs. */
    readonly signedInAt: (home: string) => Effect.Effect<Option.Option<number>>
  }
>()("@dotfiles/opencode-acp-agent/AgyCli") {}

/** A login's folder could not be listed or made. */
export class LoginsFailed extends Schema.TaggedError<LoginsFailed>()("LoginsFailed", { message: Schema.String }) {}

/** The logins' homes: one folder each, mode 700, under one parent. A label is the folder's name. */
export class LoginHomes extends Context.Service<
  LoginHomes,
  {
    /** The labels there are, in order; none when the parent is not there yet. */
    readonly labels: Effect.Effect<ReadonlyArray<string>, LoginsFailed>
    readonly home: (label: string) => string
    /** Make the login's home (and the parent) when it is not there, mode 700. */
    readonly make: (label: string) => Effect.Effect<string, LoginsFailed>
  }
>()("@dotfiles/opencode-acp-agent/LoginHomes") {}

/** The code cell a worker's tool call runs in: the kernel, bound to the worker's own session. */
export class Cells extends Context.Service<
  Cells,
  {
    /** Runs a cell in the session's kernel: whether it ran, what it said, and the kernel call's metadata (its calls). */
    readonly run: (sessionID: string, code: string) => Effect.Effect<{ readonly ok: boolean; readonly text: string; readonly metadata?: Readonly<Record<string, Schema.Json>> }>
  }
>()("@dotfiles/opencode-acp-agent/Cells") {}

/**
 * One message of a child session, as far as a turn decides on it: its kind (a user's task, a synthetic notice, a reply),
 * the words it carries (a reply's are its text parts, which the session keeps through a restart) and, for a reply whose
 * step ended, how it finished (the host's `finish`). A reply a restart cut keeps the words agy had streamed, and the
 * host settles its step as interrupted (finish "error") or leaves it unfinished (none). A host notice names its kind
 * (`notice`, the message's `metadata.notice`): the host's restart notice is RESTART_NOTICE. `ended`: the
 * message's own fields say it tells the end of the session's background work (the handle registry's letter).
 */
export const SessionMessage = Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String), finish: Schema.optionalKey(Schema.String), notice: Schema.optionalKey(Schema.String), ended: Schema.optionalKey(Schema.Boolean) })
export type SessionMessage = typeof SessionMessage.Type

/**
 * The kind the host gives the synthetic notice it writes when it resumes a turn a server restart cut ("The server
 * restarted while you were working…"): the fork's packages/core/src/session/execution/restart.ts publishes it with
 * `metadata: { notice: "restart" }`. A held step resumes without one (it sent nothing yet, and continues unfinished).
 */
export const RESTART_NOTICE = "restart"

/** The host's sessions: each worker's child session, as the host's subagent tool made it. */
export class Sessions extends Context.Service<
  Sessions,
  {
    /** A session's folder and title: an external agent's child, made by the host. */
    readonly info: (sessionID: string) => Effect.Effect<{ readonly directory: string; readonly title: string }, SessionFailed>
    /**
     * A worker placed in a box (cmd/box): its workspace there, absolute in the box; none for any other. A boxed session
     * whose box cannot say it (not made yet past its wait, failed, or the box plugin not answering) fails by name: its
     * agy never starts on a folder of this host. Absent: no session is placed.
     */
    readonly placed?: (sessionID: string) => Effect.Effect<Option.Option<string>, SessionFailed>
    /**
     * Marks a worker's session as agy's (its metadata's `agy`), and with the model agy reports it runs on once it has
     * (`agyModel`), which the dock shows; the dock never shows the host's stand-in model of a session so marked.
     */
    readonly runsOn: (sessionID: string, model: Option.Option<string>) => Effect.Effect<void>
    /**
     * Sets the worker's session note (decider/child-note.ts, which its observation carries to the start's answer and
     * its handle), or clears it with none; whether it changed.
     */
    readonly note: (sessionID: string, note: Option.Option<string>) => Effect.Effect<boolean>
    /**
     * Marks that a hold of the worker's turn ended at `at` (decider/child-hold.ts): the host shows a held Step until its
     * next one, and an external agent's turn has none, so the child's observation reads the hold as over on this mark.
     */
    readonly holdEnded: (sessionID: string, at: number) => Effect.Effect<void>
    /**
     * The session's messages as the host holds them (its context), each its kind and the words it carries: a turn reads
     * whether the period since its last reply carries a task or only the harness's own reports of background work. None
     * when the host does not answer, and then the turn's prompt decides.
     */
    readonly messages: (sessionID: string) => Effect.Effect<Option.Option<ReadonlyArray<SessionMessage>>>
  }
>()("@dotfiles/opencode-acp-agent/Sessions") {}

/**
 * The pool's one law over agy's logins: the pace and placement a tracked start is placed by (admission.ts `Law`),
 * the class of failure that is a login refusing a model (an HTTP status and error type: never a 401 or 429) and how
 * long that model stays held on that login, and the name a login is logged by (a hash: never its label).
 */
export class PoolLaw extends Context.Service<
  PoolLaw,
  {
    readonly place: Law
    readonly refuses: (status: number, errorType: Option.Option<string>) => boolean
    readonly refusalMs: number
    readonly account: (label: string) => string
  }
>()("@dotfiles/opencode-acp-agent/PoolLaw") {}

/** The pool's even weekly line, which the logins' weeks are paced on (logins.ts `Pace`). */
export class EvenPace extends Context.Service<EvenPace, { readonly pace: Pace }>()("@dotfiles/opencode-acp-agent/EvenPace") {}

/**
 * The pool's view of agy's quota: a limit seen, the worker's busy slot, and how many agy starts the pool admits now
 * (`widths`: none when the pool tracks no agy login here, is off, or does not answer). Every method answers, never fails.
 */
export class PoolQuota extends Context.Service<
  PoolQuota,
  {
    /** What the pool's gate answers the start of `sessionID`: a start its orchestrator forced is answered as one. */
    readonly widths: (sessionID: string) => Effect.Effect<Option.Option<PoolWidth>>
    /** `widths` asked as a quote: what the pool's gate would answer now, with a due login read started in the background and nothing recorded. */
    readonly quoted: Effect.Effect<Option.Option<PoolWidth>>
    readonly record: (text: string) => Effect.Effect<void>
    readonly started: (sessionID: string) => Effect.Effect<void>
    readonly ended: (sessionID: string) => Effect.Effect<void>
  }
>()("@dotfiles/opencode-acp-agent/PoolQuota") {}

/** The usage record: every turn counted, and the quota as last seen. Never fails. */
export class UsageLog extends Context.Service<
  UsageLog,
  {
    readonly add: (turn: Turn) => Effect.Effect<void>
    readonly turns: Effect.Effect<ReadonlyArray<Turn>>
    readonly quota: Effect.Effect<Quota>
    readonly setQuota: (quota: Quota) => Effect.Effect<void>
  }
>()("@dotfiles/opencode-acp-agent/UsageLog") {}

/**
 * The agy process groups this plugin started, kept beyond the server's life: a group is recorded when it starts and
 * dropped when its scope ends it. A server that died without ending them leaves records; `reap` ends each group
 * still led by its recorded pid with its recorded start time, and drops every record. Never fails.
 */
export class Groups extends Context.Service<
  Groups,
  {
    readonly started: (pid: number) => Effect.Effect<void>
    readonly ended: (pid: number) => Effect.Effect<void>
    readonly reap: Effect.Effect<number>
  }
>()("@dotfiles/opencode-acp-agent/Groups") {}

/**
 * The spool the tool server hands calls through, which every instance of the plugin on a host serves: serve answers
 * a call with `answer` only when `owns` says the call is this instance's, for as long as the scope lasts. A call no
 * instance owns is answered once, by one of them, after `UNOWNED_WAIT` (process/spool.ts).
 */
export class Spool extends Context.Service<
  Spool,
  {
    readonly serve: (
      owns: (call: Call) => Effect.Effect<boolean>,
      answer: (call: Call) => Effect.Effect<Reply>,
    ) => Effect.Effect<void, never, Scope.Scope>
  }
>()("@dotfiles/opencode-acp-agent/Spool") {}
