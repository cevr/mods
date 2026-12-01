// What the agy workers need from outside, as contracts: an ACP agent to talk
// to, the code cell that runs its tool calls, the host's sessions, the pool's
// view of agy's quota, the usage record, and the spool its tool calls arrive
// through. Implementations: process/ (agy over stdio, the spool), opencode/
// (the host's sessions, the kernel, the pool's RPC, the plugin's storage) and
// memory/ (the tests').
import { Context, type Effect, type Option, Schema, type Scope } from "effect"
import type { Reply, Call } from "./spool.ts"
import type { PromptUsage } from "./turn.ts"
import type { Quota, Turn } from "./usage.ts"

/** The agent could not be started or talked to: its words, never a token. */
export class AgentFailed extends Schema.TaggedError<AgentFailed>()("AgentFailed", { message: Schema.String }) {}

/** A child session could not be made. */
export class SessionFailed extends Schema.TaggedError<SessionFailed>()("SessionFailed", { message: Schema.String }) {}

/** How one prompt's turn ended, as the agent told it. */
export interface TurnEnd {
  readonly stopReason: string
  readonly text: string
  readonly usage: Option.Option<PromptUsage>
  readonly error: Option.Option<string>
}

/** One ACP conversation with a running agent: its id, model and tier, and its prompt. */
export interface Conversation {
  readonly conversationId: string
  readonly model: string
  readonly tier: Option.Option<string>
  readonly prompt: (text: string) => Effect.Effect<TurnEnd, AgentFailed>
}

/** Where an agent runs: its working directory (the lane). */
export interface Where {
  readonly cwd: string
}

/** An ACP agent: open starts it and a conversation, for as long as the scope lasts; the scope's end stops its process group. */
export class Agents extends Context.Service<
  Agents,
  { readonly open: (where: Where) => Effect.Effect<Conversation, AgentFailed, Scope.Scope> }
>()("@dotfiles/opencode-acp-agent/Agents") {}

/** The code cell a worker's tool call runs in: the kernel, bound to the worker's own session. */
export class Cells extends Context.Service<
  Cells,
  { readonly run: (sessionID: string, code: string) => Effect.Effect<{ readonly ok: boolean; readonly text: string }> }
>()("@dotfiles/opencode-acp-agent/Cells") {}

/** What a finished worker tells its parent. */
export interface Delivery {
  readonly parent: string
  readonly child: string
  readonly description: string
  readonly state: "completed" | "error" | "cancelled"
  readonly text: string
}

/** The host's sessions: a child session for each worker, and the result letter to its parent. */
export class Sessions extends Context.Service<
  Sessions,
  {
    /** A child of `parent` titled `title`, in `directory` (the lane), else in the parent's. */
    readonly child: (
      parent: string,
      title: string,
      directory: Option.Option<string>,
    ) => Effect.Effect<{ readonly sessionID: string; readonly directory: string }, SessionFailed>
    readonly deliver: (delivery: Delivery) => Effect.Effect<void>
  }
>()("@dotfiles/opencode-acp-agent/Sessions") {}

/** The pool's view of agy's quota: a limit seen, and the worker's busy slot. Every method answers, never fails. */
export class PoolQuota extends Context.Service<
  PoolQuota,
  {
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

/** The spool the tool server hands calls through: serve answers each call with `answer` for as long as the scope lasts. */
export class Spool extends Context.Service<
  Spool,
  { readonly serve: (answer: (call: Call) => Effect.Effect<Reply>) => Effect.Effect<void, never, Scope.Scope> }
>()("@dotfiles/opencode-acp-agent/Spool") {}
