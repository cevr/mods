// The simulated host's state and its rules: sessions and their inbox, the
// executions that run them, the model, the shell, background compaction, the
// event bus, the hooks, the tool registry, RPC and storage. sim/context.ts
// gives a plugin its context onto it; sim/world.ts drives it.
//
// Each rule comes from the fork's source and is held to real OpenCode by a law
// in host-laws.ts:
// - Sessions and their inbox (packages/core/src/session/inbox.ts,
//   session.ts). Every admission publishes `session.inbox.enqueued`, and the
//   first admission of an id wins. A prompt, a synthetic message with
//   `resume`, or a compaction wakes an idle session. A synthetic message
//   without `resume` waits for the next execution, but what waits as a turn
//   ends goes on with it, `resume` or not. A held notice (`HELD_SOURCE`)
//   starts nothing and goes on with nothing: a turn other input starts
//   takes it first. A running execution takes the other pending messages at
//   its next step (a root's background results at its next turn) and
//   publishes `session.inbox.delivered` for each one.
// - An execution publishes `session.execution.started`, makes one model
//   request per step (`experimental.step` before what waits is delivered, a
//   part it adds left out; then the `model.request` hook, of the session's location's
//   copies only, in the order they registered), runs a step's tool call and
//   steps again, runs `experimental.idle` with the background shells still
//   running, then publishes `session.execution.succeeded`. `time.busy` is
//   its start and `time.idle` its end.
// - A compaction is an inbox item, one pending per session. It runs as an
//   execution of its own: a `compaction` request (or the summary the host
//   held from a background compaction, with no request), then a completed
//   compaction message. The context starts at the newest completed one.
// - A tool call runs the host's input repair first (packages/core/src/plugin/
//   tool-input-repair.ts: `bash` runs as `shell` when no `bash` tool is
//   offered, its answer then naming `shell`; an input sent as a JSON string of
//   an object is parsed), then the registry's `execute.before` hooks of the
//   session's location's copies in the order they registered, each on the
//   call as the one before left it (packages/core/src/tool.ts); a failure
//   refuses the call and is what the model reads.
// - The shell runs its `create.before` hooks on each command it spawns, each
//   seeing the program the one before left (packages/core/src/shell.ts
//   `create`); the command runs as they leave it, with that program.
// - A background shell's end steers a notice into its session, which wakes it, unless a `wait` or a `kill` took the
//   end on itself (packages/core/src/tool/plugin/shell.ts `act`, `answered`).
// - Plugin storage is the host's, per plugin id, and outlives a restart.
// - A session's events reach its location's copies, others every copy
//   (sim/locations.ts); hooks run only the session's location's.
// - An execution of a session with a parent reports its end to the parent,
//   which the report wakes (sim/subagents.ts).
import { Tool } from "@opencode/schema/tool"
import type { SimulationProtocol } from "@opencode/simulation/protocol"
import type { Plugin } from "@opencode/plugin/effect"
import type { AgentEditor } from "@opencode/plugin/effect/agent"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import { Agent } from "@opencode/schema/agent"
import type { Provider } from "@opencode/schema/provider"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Automation } from "@opencode/schema/automation"
import { ProjectID } from "@opencode/schema/project-id"
import { Array as Arr, Cause, Data, DateTime, Deferred, Duration, Effect, Exit, Fiber, Match, Option, Order, Predicate, Queue, Result, Scheduler, Schema, type Types } from "effect"
import { actionDenied } from "../mods/kernel/tools.ts"
import { AUTOMATION_TOOLS } from "../mods/wake/automations.ts"
import * as Faults from "./faults.ts"
import * as Http from "./http.ts"
import * as Locations from "./locations.ts"
import * as Subagents from "./subagents.ts"
import { below, type JsonObject, line, lineWith, plain, record as recordOf, type Runtime, type SimError } from "./runtime.ts"
import { framesOf } from "./socket.ts"
import * as System from "./system.ts"

// ── The model ──

/** A reply's items, in the simulated provider's own wire form (`@opencode/simulation`'s `Backend.Item`). */
export type Item = SimulationProtocol.Backend.Item

/** What a reply reports it used: the prompt's tokens, those read from the cache and those written to it. */
export interface Usage {
  readonly input: number
  readonly read: number
  readonly write: number
}

/** The model's answer to one request: text, or one tool call, and its usage. */
export interface Reply {
  readonly items: ReadonlyArray<Item>
  readonly usage?: Usage
}

export type Kind = "primary" | "compaction" | "title" | "generate"

/** One model request, as the script reads it. */
export interface Request {
  readonly sessionID: string
  readonly kind: Kind
  readonly agent: string
  /** The model the session runs on, its variant with it. */
  readonly model: ModelRef
  /** The conversation the request carries, as text: each message in order. */
  readonly text: string
  /** The system prompt the request carries, one part per line: the host's instructions, the agent's own prompt when it has one, then what the request hooks left. */
  readonly system: string
  /** The tool names the request offers. */
  readonly tools: ReadonlyArray<string>
}

/**
 * The model: its reply to a request, or an Effect that answers it later (a provider holding its answer until the test
 * lets it go, as tests/orchestrate/sim.ts's gates hold a response). Either way the stream's latency runs first.
 */
type ModelAnswer = Reply | { readonly failure: Http.Failure }
export type Script = (request: Request) => ModelAnswer | Effect.Effect<ModelAnswer>

/** An HTTP request, as the fetch API has it (this module's `Request` is a model request). */
type WebRequest = globalThis.Request

/** A request as the world kept it: when it started, ms since the world's start. */
export interface Asked {
  readonly at: number
  readonly sessionID: string
  readonly kind: Kind
  readonly text: string
  /** Its system prompt's parts, one per line. */
  readonly system: string
}

/** The usage a reply reports when it names none: 100 prompt tokens, 400 read from the cache, 500 written. */
export const USAGE: Usage = { input: 100, read: 400, write: 500 }

export const say = (text: string, usage: Usage = USAGE): Reply => ({ items: [{ type: "textDelta", text }], usage })
/** The retryable provider error of a Responses stream (open-responses-channel.ts, provider-error.ts). */
export const socketError = (message: string): ModelAnswer => ({ failure: {
  tag: "ProviderInternal", status: 500, message, retryable: true, retryAfterMs: 0,
} })
export const call = (id: string, name: string, input: Schema.Json, usage: Usage = USAGE): Reply => ({
  items: [{ type: "toolCall", index: 0, id, name, input }],
  usage,
})

// ── Sessions ──

export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: Schema.Json
}

export type Message =
  | { readonly type: "user"; readonly id: string; readonly created: number; readonly text: string }
  | {
      readonly type: "synthetic"
      readonly id: string
      readonly created: number
      readonly text: string
      readonly description: string
      readonly metadata: JsonObject
    }
  | {
      readonly type: "assistant"
      readonly id: string
      readonly created: number
      readonly text: string
      readonly call: Option.Option<ToolCall>
      readonly tokens: { readonly input: number; readonly cache: { readonly read: number; readonly write: number } }
      readonly model: { readonly providerID: string; readonly id: string }
      readonly agent: string
    }
  | {
      readonly type: "tool"
      readonly id: string
      readonly created: number
      readonly assistantMessageID: string
      readonly callID: string
      readonly name: string
      readonly output: string
      readonly error: boolean
      readonly errorType: string
      readonly metadata: JsonObject
    }
  | {
      readonly type: "compaction"
      readonly id: string
      readonly created: number
      readonly status: "completed"
      readonly summary: string
      /** The turns kept word for word beside the summary, as their text; empty when none was (or the world keeps none, `compactionTail`). */
      readonly recent: string
      readonly reason: Reason
    }
  | {
      /** A compaction that failed (session-message.ts `CompactionFailed`): kept in the transcript, never a context's start, read by no request. */
      readonly type: "compaction"
      readonly id: string
      readonly created: number
      readonly status: "failed"
      /** None was written: empty, so a reader of every compaction's summary reads nothing from it. */
      readonly summary: ""
      readonly reason: Reason
    }
  | {
      /** The session's model changed (`session.model.selected`): the transcript's record, read by no request. */
      readonly type: "model-switched"
      readonly id: string
      readonly created: number
      readonly model: ModelRef
      readonly previous: ModelRef
    }
  | {
      /** A step that failed and was not retried: the error the transcript shows. */
      readonly type: "error"
      readonly id: string
      readonly created: number
      readonly tag: string
      readonly message: string
    }

export type Reason = "auto" | "manual"

/** How an inbox item is delivered: `steer` at the session's next step, `queue` at a turn's start with no steer waiting. */
export type Delivery = "steer" | "queue"

/** `delivery` is absent until a client changes it: every admission here is steered. */
export type InboxItem =
  | { readonly id: string; readonly type: "prompt"; readonly text: string; readonly resume: true; readonly delivery?: Delivery }
  | {
      readonly id: string
      readonly type: "synthetic"
      readonly text: string
      readonly description: string
      readonly metadata: JsonObject
      readonly resume: boolean
      readonly delivery?: Delivery
    }
  | { readonly id: string; readonly type: "compaction"; readonly reason: Option.Option<Reason>; readonly resume: true }

export interface Shell {
  readonly id: string
  readonly command: string
}

/** A model as a session selects it: its provider, id and variant. */
export interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** A subagent child's run, as the fork's subagent job keeps it: the parent it reports to and the call that started it. */
export interface Job {
  readonly parentID: string
  readonly agent: string
  readonly description: string
}

export interface Session {
  readonly id: string
  readonly parentID: Option.Option<string>
  /** The agent it runs as: the one it was created with, else `build`. */
  agent: string
  /** Whether it was created on an agent, or a subagent call put it on one: `session.get` names its agent only then (the fork's `agent` is optional). */
  named: boolean
  /** The model it selected, when it selected one; else the host's default. */
  model: Option.Option<ModelRef>
  /** A subagent child's job: each time it goes idle, its parent gets a `<background-result kind="subagent">` notice. */
  job: Option.Option<Job>
  /** None until the first execution asks for one; then the title request's answer. */
  title: Option.Option<string>
  /** Its location: a move changes it. */
  directory: string
  metadata: JsonObject
  busy: Option.Option<number>
  idle: Option.Option<number>
  /**
   * The last update, as the fork's projector bumps `time_updated` (packages/core/src/session/projector.ts):
   * at creation, an inbox admission, a step's start and end, a rename and a metadata update; never for an
   * execution's start or end or a compaction. `session.list` orders by it.
   */
  updated: number
  readonly messages: Array<Message>
  readonly inbox: Array<InboxItem>
  /** Every inbox id ever admitted: the first admission of an id wins. */
  readonly admitted: Set<string>
  running: boolean
  /** A summary a background compaction holds for the next compaction. */
  held: Option.Option<string>
  /** The message a compaction hook chose to keep the conversation from (`metadata.keepID`), for the compaction running. */
  keepID: Option.Option<unknown>
  readonly shells: Array<Shell>
}

/** What a command run in the world's shell prints, by its text and the virtual time. */
export interface Process {
  readonly exitCode: number
  readonly stdout: string
  /** How long it runs, ms of virtual time. */
  readonly ms: number
}

/** `sleep N` sleeps N seconds; `true` and `echo` are themselves; anything else is not found. */
export const PROCESSES = (command: string): Process => {
  const sleep = /^sleep (\d+(?:\.\d+)?)$/.exec(command.trim())
  if (sleep) return { exitCode: 0, stdout: "", ms: Number(sleep[1]) * 1_000 }
  if (command.trim() === "true") return { exitCode: 0, stdout: "", ms: 10 }
  const echo = /^echo (.*)$/.exec(command.trim())
  if (echo) return { exitCode: 0, stdout: `${echo[1]}\n`, ms: 10 }
  return { exitCode: 127, stdout: `sh: ${command}: not found\n`, ms: 10 }
}

// ── The catalog ──

export interface CatalogModel {
  readonly providerID: string
  readonly id: string
  readonly modelID: string
  readonly limit: { readonly context: number; readonly input?: number }
  /** USD per million tokens, as the fork's `Model.Info.cost` lists them: an entry with `tier` prices a prompt above its size. */
  readonly cost: ReadonlyArray<{
    readonly tier?: { readonly size: number }
    readonly input: number
    readonly output: number
    readonly cache: { readonly read: number; readonly write: number }
  }>
  /** The provider settings the world reads: the cache's TTL, and `transport: "websocket"` for a provider whose turns stream over a socket (sim/socket.ts). */
  readonly settings?: { readonly cache?: { readonly ttl?: string }; readonly transport?: "websocket" }
  /** The reasoning variants it offers; none by default. */
  readonly variants?: ReadonlyArray<{ readonly id: string }>
  /** Its family (such as `gpt-sol`), as its config names it; none by default. */
  readonly family?: string
  /** When it was released (epoch ms), as the fork lists a configured `releaseDate`; none by default. */
  readonly time?: { readonly released: number }
}

export const SIM_MODEL: CatalogModel = { providerID: "sim", id: "sim-model", modelID: "sim-model", limit: { context: 128_000 }, cost: [] }

// ── Failures, as the fork tags them ──

export class SessionNotFound extends Data.TaggedError("Session.NotFoundError")<{ readonly sessionID: string; readonly message: string }> {}
/** The fork's refusal of a plugin's synthetic message to an archived session (core/src/session/admission.ts `ArchivedError`): nothing admitted. */
export class SessionArchived extends Data.TaggedError("Session.ArchivedError")<{ readonly sessionID: string; readonly message: string }> {}
export class CatalogNotFound extends Data.TaggedError("NotFoundError")<{ readonly message: string }> {}
export class RpcNotFound extends Data.TaggedError("RpcNotFoundError")<{ readonly message: string }> { readonly type = "rpc.method_not_found" }
/** An RPC whose handler died: the call fails, as the fork's `rpc.internal`. */
export class RpcInternal extends Data.TaggedError("RpcInternalError")<{ readonly message: string }> { readonly type = "rpc.internal" }

/**
 * A fault the world sets on one RPC method: its handler dies, never answers, runs to its end and its answer is lost on
 * the way back (`lost`: the call waits on the caller's own timeout), or its answer reaches the caller `late` ms after
 * the handler ended (a stalled loop). A script picks a fault for each call by its number on the method (from 1).
 */
export type RpcFault = "die" | "hang" | "lost" | { readonly late: number }
/** A fault for each call of a method, by its number on the method (from 1); `none` lets that call through. */
export type RpcFaults = (call: number) => RpcFault | "none"
const faulted = (fault: RpcFault, answer: ReturnType<Handler>): ReturnType<Handler> => {
  if (fault === "die") return Effect.die(new Error("sim: the RPC handler died (a world fault)"))
  if (fault === "hang") return Effect.never
  if (fault === "lost") return Effect.andThen(answer, Effect.never)
  return Effect.tap(answer, () => Effect.sleep(fault.late))
}

/** An HTTP hook that died, as the request carries it out of the hooks: its message, as an error's or the value's own. */
class HookDied extends Data.TaggedError("HookDied")<{ readonly name: string; readonly message: string }> {}

// ── The host's registrations ──

export interface HostEvent {
  readonly type: string
  readonly data: JsonObject
  /** The Location an event of one Location's state names (a catalog change), as the fork's bus tags it. */
  readonly location?: { readonly directory: string }
}

/** An event as a subscriber gets it: with its own id, as every event of the fork's bus carries one. */
export interface Published extends HostEvent {
  readonly id: string
}

export interface Subscriber {
  /** The location of the copy that subscribed: it hears its own location's events and global ones. */
  readonly directory: string
  readonly types: Option.Option<ReadonlySet<string>>
  readonly queue: Queue.Queue<Published>
}

export interface ModelRequestInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly kind: Kind
  readonly headers: { readonly [key: string]: string }
}

export type Background =
  | { readonly kind: "shell"; readonly sessionID: string; readonly shellID: string; readonly command: string }
  | { readonly kind: "subagent"; readonly sessionID: string; readonly childSessionID: string; readonly agent: string; readonly description: string }

export interface IdleInput {
  readonly sessionID: string
  readonly background: ReadonlyArray<Background>
}

/** A tool call as the registry's `execute.before` hooks see it (`@opencode/plugin/effect/tool` `ToolHooks`): a hook may rename the tool and replace its input, or fail to refuse it. */
export interface ToolBefore {
  tool: string
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  input: unknown
}

/** A tool call's end as the `execute.after` hooks see it: a hook may change its result. */
export type ToolAfter = {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly input: unknown
} & ({ readonly status: "completed"; result: Tool.Result } | { readonly status: "error"; error: Tool.Error })

/** A command the shell is about to spawn, as its `create.before` hooks see it (`@opencode/plugin/effect/shell` `ShellCreateBefore`): they may change its command, program and environment. */
export type ShellBefore = ShellCreateBefore

export interface HttpRequestInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly kind: Kind
  readonly step?: RouteStep
  refuse?: Refusal
  request: WebRequest
}

interface Refusal { readonly reason: string; readonly until: number }
interface RouteStep { readonly id: string; readonly attempt: number }
interface ModelResolveInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: ModelRef
  readonly kind: Kind
  readonly step?: RouteStep
  defer?: Refusal
  /** Compact before this Step's request (the fork's `SessionModelResolve.compact`): once per Step. */
  compact?: true
}

/** A socket turn's connection, before it opens or is reused (`experimental.ws.handshake`). */
interface SocketHandshakeInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: ModelRef
  readonly kind: Kind
  url: string
  headers: Record<string, string>
}

interface SocketSendInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: ModelRef
  readonly kind: Kind
  readonly step?: RouteStep
  frame: string
  refuse?: Refusal
}

export interface HttpResponseInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly kind: Kind
  readonly request: WebRequest
  response: Response
}

/** A frame a provider's socket sent, before the provider driver reads it (`experimental.ws.receive`). */
export interface SocketReceiveInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly kind: Kind
  frame: string
}

export type RetryDecision = { readonly retry: false } | { readonly retry: true; readonly delay: number }

export interface RetryInput {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly error: { readonly type: string; readonly message: string }
  readonly attempt: number
  decision: RetryDecision
}

/** A completed compaction, as `experimental.compaction.ended` sees it: the model it ran under and its recorded reason. */
export interface CompactionEndedInput {
  readonly sessionID: string
  readonly agent: string
  readonly reason: Reason
  readonly model: ModelRef
}

/** An execution starting on input, as `experimental.wake` sees it. */
export interface WakeInput {
  readonly sessionID: string
}

/** A step about to be recorded, as `experimental.step` sees it; the sim passes no messages. */
export interface StepInput {
  readonly sessionID: string
  readonly first: boolean
  readonly messages: ReadonlyArray<never>
}

export type HookInput =
  | ModelRequestInput
  | StepInput
  | IdleInput
  | CompactionEndedInput
  | WakeInput
  | HttpRequestInput
  | HttpResponseInput
  | RetryInput
  | SocketReceiveInput
  | SocketHandshakeInput
  | SocketSendInput
  | ModelResolveInput
  | ToolBefore
  | ToolAfter
  | ShellBefore
  | System.SystemInput

/** The hook names of the tool registry and the shell, as the world keeps them beside the session's. */
export const TOOL_BEFORE = "tool:execute.before"
export const TOOL_AFTER = "tool:execute.after"
export const SHELL_CREATE = "shell:create.before"

/** A command the world's shell spawned: the session, the command as it ran, the program it ran with, where. */
export interface Spawned {
  readonly at: number
  readonly sessionID: string
  readonly command: string
  readonly shell: string
  readonly cwd: string
}

export interface Hook {
  readonly instance: number
  readonly directory: string
  readonly name: string
  readonly callback: (input: HookInput) => Effect.Effect<void, unknown>
}

/** An RPC method as the host calls it: its input and answer cross the wire as JSON. */
export type Handler = (input: Schema.Json) => Effect.Effect<unknown, unknown>

export interface Options {
  readonly seed: number
  /** The epoch ms the clock starts at. */
  readonly start?: number
  /** The model. */
  readonly script: Script
  /** How long a model request streams, ms of virtual time: the seed picks within it. */
  readonly latency?: readonly [number, number]
  /** What the shell and a monitor's checks run. */
  readonly processes?: (command: string, now: number) => Process
  /** The program the shell spawns a command with before any `create.before` hook (the config's shell); default `/bin/zsh`. */
  readonly shell?: string
  /** The fork records a compaction's `reason`; a host without it records every compaction `manual`. */
  readonly compactionReason?: boolean
  /**
   * The tokens of recent conversation a compaction keeps word for word beside its summary (the fork's
   * `compaction.keep`; its hosts run 15,000), from the message the fork's rule or the compaction hook's own
   * `metadata.keepID` names. Absent, a compaction keeps none.
   */
  readonly compactionTail?: number
  /** Background compaction: a session idle with a prompt at or past `trigger` and under `ceiling` gets a summary written ahead. */
  readonly backgroundCompaction?: { readonly trigger: number; readonly ceiling: number }
  /** `automations` on: the automation tools are built in. */
  readonly automations?: boolean
  readonly models?: ReadonlyArray<CatalogModel>
  /** The model sessions run on; default `sim/sim-model`, answered by `script`. */
  readonly model?: { readonly providerID: string; readonly id: string }
  /** How deep subagents nest, as the fork's `experimental.subagent_depth` ("unbounded": no limit); default 1 (a subagent starts none). */
  readonly subagentDepth?: number | "unbounded"
  /** The world's provider for `model`'s provider: its requests go over HTTP to it, through the HTTP hooks (sim/http.ts). */
  readonly provider?: { readonly id: string; readonly baseURL: string; readonly handle: (request: WebRequest) => Effect.Effect<Response, SimError> }
  /** Observe a request that passed the final hook; the callback at handler entry checks the simulated handoff. */
  readonly admitHttp?: (request: WebRequest) => Option.Option<() => Effect.Effect<void, SimError>>
  /** Model the host's typed unsent Step deferral. Absent on the installed host. */
  readonly sendRefusal?: boolean
  /** The logins OpenCode holds, by integration: each connection with its credential, the first one active. */
  readonly integrations?: { readonly [integrationID: string]: ReadonlyArray<Login> }
  /**
   * The project a directory is in, as the fork's project id names it (one per repository, every clone and worktree of
   * it alike). Default: every directory is outside a repository, the fork's `global` project.
   */
  readonly projects?: (directory: string) => string
  /** The config's `default_agent`: it wins over a plugin's choice, as the fork's config agent plugin runs last. */
  readonly defaultAgent?: string
  /** The host answers `session.awaited`. Absent on the installed host, whose plugin context lacks the operation. */
  readonly awaited?: boolean
}

/** The fork's project for a directory outside any repository (packages/schema/src/project-id.ts `global`). */
export const GLOBAL_PROJECT = "global"

/** The pin's automation constants (packages/core/src/automation.ts, automation/code.ts). */
export const AUTOMATION = {
  /** `MIN_CODE_INTERVAL`: an `every` code row's floor. */
  minCodeInterval: 15_000,
  /** `LATE_AFTER`: a run this far past its due time is `late`. */
  lateAfter: 60_000,
  /** `MAX_SLEEP`: the loop reads the table at least this often. */
  maxSleep: 30_000,
  /** `FAILED_RETRY`: a run that died waits this long. */
  failedRetry: 5 * 60_000,
  /** `TICK_CONCURRENCY`. */
  tickConcurrency: 4,
  /** `TIMEOUT_MS`: one Code Mode run's cap. */
  codeTimeout: 30_000,
} as const

/** The pin's `Automation.InvalidError`: a create the store refuses, and why. */
export class AutomationInvalid extends Data.TaggedError("Automation.InvalidError")<{ readonly reason: string; readonly message: string }> {}
/** The pin's `Automation.NotFoundError`. */
export class AutomationNotFound extends Data.TaggedError("Automation.NotFoundError")<{ readonly message: string }> {}
/** A tool a program called failed: its answer, which the program reads as the error it throws. */
class ProgramToolFailed extends Data.TaggedError("ProgramToolFailed")<{ readonly message: string }> {}

const AtTrigger = Schema.Struct({ type: Schema.Literal("at"), at: Schema.String })
const EveryTrigger = Schema.Struct({ type: Schema.Literal("every"), every: Schema.String })
const CodeAction = Schema.Struct({ type: Schema.Literal("code"), code: Schema.String.check(Schema.isMinLength(1)), args: Schema.optional(Schema.Json) })
/** A create the world models: a code row of a session, timed by `at` or `every` (the pin's `Automation.CreateInput`, narrowed). */
export const AutomationCreateInput = Schema.Struct({
  sessionID: Schema.optional(Schema.String),
  name: Schema.String.check(Schema.isMinLength(1)),
  trigger: Schema.Union([AtTrigger, EveryTrigger]),
  action: CodeAction,
})
export type AutomationCreate = typeof AutomationCreateInput.Type
/** A list's filter: the rows of a session, or of a directory. */
export const AutomationListInput = Schema.Struct({ sessionID: Schema.optional(Schema.String), directory: Schema.optional(Schema.String) })
export type AutomationList = typeof AutomationListInput.Type

/** A row of the host's automation store, as the pin's `AutomationTable` keeps it. */
export interface AutomationRow {
  readonly id: string
  readonly name: string
  readonly sessionID: string
  readonly directory: string
  readonly trigger: AutomationCreate["trigger"]
  readonly action: typeof CodeAction.Type
  readonly status: Automation.Status
  readonly nextDueAt: Option.Option<number>
  readonly runCount: number
  readonly failures: number
  readonly retryAt: Option.Option<number>
  readonly lastRunAt: Option.Option<number>
  readonly lastOutcome: Option.Option<Automation.Outcome>
  readonly lastOutput: Option.Option<string>
  readonly state: Option.Option<Schema.Json>
  readonly created: number
  readonly updated: number
}

/** What one Code Mode run came to: the program's result and logs, a failure, or a tool missing now (the run is skipped). */
type ProgramOutcome = Data.TaggedEnum<{
  Ran: { readonly result: typeof Automation.CodeResult.Type; readonly output: Option.Option<string> }
  Failed: { readonly error: string; readonly output: Option.Option<string> }
  Unavailable: { readonly error: string }
}>
const ProgramOutcome = Data.taggedEnum<ProgramOutcome>()

const decodeDuration = Schema.decodeUnknownOption(Schema.DurationFromString)
/** Milliseconds in a duration string ("15 seconds"), as the pin's `Automation.durationMillis`. */
const durationMillis = (value: string) => Option.map(decodeDuration(value), Duration.toMillis)
/** A log line of a program's `console.log` argument: a string as it is, anything else as JSON. */
const logText = (value: Schema.Json) => Match.value(value).pipe(Match.when(Match.string, (text) => text), Match.orElse(Schema.encodeSync(Schema.fromJsonString(Schema.Json))))
/** A program's source as the function Code Mode runs: its bindings as parameters, its body an async function's. */
/** What a program is called with: its JSON bindings, its tools and its console. */
type Binding = Schema.Json | Readonly<Record<string, (input: Schema.Json) => PromiseLike<string>>> | { readonly log: (...parts: ReadonlyArray<Schema.Json>) => void }
const programOf = (code: string) => {
  const made = Reflect.construct(Function, ["tools", "input", "state", "now", "runs", "args", "console", `return (async () => {\n${code}\n})()`])
  return (...values: ReadonlyArray<Binding>): PromiseLike<Schema.Json> => made.call(globalThis, ...values)
}
/** The ids of rows in order of creation, as the pin's list orders them. */
const byCreation = Order.combine(
  Order.mapInput(Order.Number, (row: AutomationRow) => row.created),
  Order.mapInput(Order.String, (row: AutomationRow) => row.id),
)
const byDue = Order.mapInput(Order.Number, (row: AutomationRow) => Option.getOrElse(row.nextDueAt, () => 0))

/** A login OpenCode holds for an integration: its connection and its OAuth credential, or an API key. */
export interface Login {
  readonly id: string
  readonly label: string
  readonly access: string
  readonly refresh: string
  /** Epoch ms. */
  readonly expires: number
  /** The sign-in method that made it. Default `claude-max`. */
  readonly methodID?: string
  /** What the method kept beside the tokens (a ChatGPT login's `accountID`). Default none. */
  readonly metadata?: JsonObject
  /** `key`: an API key (OpenCode Go's), `access` its key; default an OAuth sign-in. */
  readonly method?: "key"
}

/** 2001-09-09T01:46:40Z: every world's clock starts here unless told otherwise, years from any wall-clock reading. */
export const START = 1_000_000_000_000

/** The built-in tools the registry starts with (real OpenCode has more; our plugins reach only these). */
export const BUILTIN = ["shell", "subagent"]

/** The subagent tool's first line to a new child (packages/core/src/tool/plugin/subagent.ts). */
export const SPAWNED = "You are a subagent spawned by another session."

/** The subagent tool's answer: the child works in the background, and its notices wake the parent. */
export const backgroundText = (sessionID: string) =>
  [
    `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`,
    "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n")

const SubagentInput = Schema.Struct({
  agent: Schema.String,
  description: Schema.String,
  prompt: Schema.String,
  model: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
})

/** A `providerID/modelID[#variant]` reference, as the fork's `Model.Ref.parse` reads one. */
const refOf = (input: string): Option.Option<ModelRef> => {
  const providerEnd = input.indexOf("/")
  if (providerEnd <= 0) return Option.none()
  const variantStart = input.indexOf("#", providerEnd + 1)
  const providerID = input.slice(0, providerEnd)
  if (variantStart === -1) return Option.liftPredicate({ providerID, id: input.slice(providerEnd + 1) }, (ref) => ref.id !== "" && !providerID.includes("#"))
  const id = input.slice(providerEnd + 1, variantStart)
  if (id === "" || providerID.includes("#")) return Option.none()
  const variant = input.slice(variantStart + 1)
  if (variant === "" || variant.includes("#")) return Option.none()
  return Option.some({ providerID, id, variant })
}

export type MutableAgent = Types.DeepMutable<Agent.Info>

/** The agent editor a transform gets: the fork's own (packages/plugin/src/effect/agent.ts). */
export type { AgentEditor }

/** A new agent as the fork's `Agent.Info.default` makes it: primary, every tool allowed but `.env` reads. */
const agentOf = (id: string): MutableAgent => {
  const made = Agent.Info.default(Agent.ID.make(id))
  return {
    id: made.id,
    name: made.name,
    request: { settings: {}, headers: {}, body: {} },
    mode: made.mode,
    hidden: made.hidden,
    permissions: made.permissions.map((rule) => ({ ...rule })),
  }
}

/** Whether an agent's permissions deny a tool outright, as the registry decides (the fork's PermissionPolicy `isActionDenied`). */
const denied = (name: string, agent: Types.DeepMutable<Agent.Info>) => actionDenied(name, agent.permissions)

const ShellInput = Schema.Struct({
  command: Schema.String,
  workdir: Schema.optional(Schema.String),
  background: Schema.optional(Schema.Boolean),
  /** A foreground command's: how long it may run before it moves to the background. The world waits to its end when it names none. */
  timeout: Schema.optional(Schema.Number),
})
/** A call on a shell an earlier call started. */
const ShellAct = Schema.Struct({ action: Schema.Literals(["check", "wait", "kill"]), id: Schema.String, ms: Schema.optional(Schema.Number) })

/** A background shell as the host keeps it: its command's run, and whether a call took its end on itself (packages/core/src/tool/plugin/shell.ts `answered`), so no notice tells it. */
interface ShellRun {
  readonly id: string
  readonly sessionID: string
  readonly process: Process
  readonly startedAt: number
  readonly done: Deferred.Deferred<void>
  state: "running" | "exited" | "killed"
  endedAt: number
  answered: boolean
  /** Whether a handle showed its output. */
  shown: boolean
}
/** How long a `wait` that names no time waits, ms (the fork's DEFAULT_WAIT_MS). */
const SHELL_WAIT_MS = 600_000

/** The program the shell runs a command with when the options name none. */
export const SHELL = "/bin/zsh"

/**
 * Tool names a model carries over from other harnesses, run as the host's own tool when no tool has that name, as the
 * fork's input repair does (packages/core/src/plugin/tool-input-repair.ts `aliases`).
 */
const ALIASES: ReadonlyMap<string, string> = new Map([["bash", "shell"]])

/** An input a model sent as a JSON string of an object, which the repair parses (its "stringified root object"). */
const decodeObjectText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))

/** The note the repair adds to an aliased call's answer, in the fork's words. */
export const aliasNote = (called: string, ran: string) => `There is no "${called}" tool, so this ran as "${ran}". Call "${ran}" directly.`

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
const MODEL = { providerID: "sim", id: "sim-model" }
/** Where the host sends a provider's model requests before a hook moves them: Anthropic's API, as the fork's catalog names it. */
const BASE_URL = "https://api.anthropic.com/v1"

/** A tool's answer as the model reads it. */
export interface Answer {
  readonly output: string
  readonly error: boolean
  /** The result's metadata, which the call's part keeps; none for a call that failed. */
  readonly metadata: JsonObject
}

/** The text of a tool's result: its content, a string or the text parts. */
const resultText = (result: Tool.Result) => {
  if (Schema.is(Schema.String)(result.content)) return result.content
  return (result.content ?? []).flatMap(contentText).join("\n")
}

/** A content part's text: a text part's, none of a file's. */
const contentText = (part: Tool.Content): ReadonlyArray<string> => {
  if (part.type === "text") return [part.text]
  return []
}

/** A reply item's text: a text delta's, none of a tool call's. */
const itemText = (item: Item): ReadonlyArray<string> => {
  if (item.type === "textDelta") return [item.text]
  return []
}

/** A reply's tool call, as the conversation keeps it. */
const callOf = (reply: Reply): Option.Option<ToolCall> => {
  for (const item of reply.items) if (item.type === "toolCall") return Option.some({ id: item.id, name: item.name, input: plain(item.input) })
  return Option.none()
}

/** The host's one class of input that starts nothing (the fork's inbox.ts `HELD_SOURCE`): it names a child, and rides with a turn other input starts. */
const HELD_SOURCE = "subagent-waiting"

/** The child a synthetic item is news of, by its metadata. */
const childOf = (item: InboxItem): Option.Option<string> => {
  if (item.type !== "synthetic") return Option.none()
  return Option.liftPredicate(item.metadata["childID"], Predicate.isString)
}

/** The child a held item names; none for any other input. */
const heldOf = (item: InboxItem): Option.Option<string> => Option.filter(childOf(item), () => item.type === "synthetic" && item.metadata["source"] === HELD_SOURCE)

/** Whether input that is not held waits: a turn's end goes on with it, `resume` or not (the fork's inbox.ts `has`). */
const waits = (session: { readonly inbox: ReadonlyArray<InboxItem> }) => session.inbox.some((item) => Option.isNone(heldOf(item)))

/**
 * What a boundary takes of `inbox`, and the held items it drops (the fork's inbox.ts `plan` and `held`). A root's
 * background results wait in the queue: only a turn's start takes them, all at once, as the escape mod's digest has
 * them. Simplified here: that start takes the steers that wait too, where the fork takes the steers alone and leaves
 * the queue to the next turn. An item a client queued (`changeDelivery`) is as in the fork: a turn's start takes it only
 * when nothing else waits, the first one alone. The held items ride with a turn's start, before what starts it: the
 * newest of each child, none of a child that input is news of.
 */
const boundaryOf = (inbox: ReadonlyArray<InboxItem>, root: boolean, starts: boolean) => {
  const input = inbox.filter((item) => Option.isNone(heldOf(item)))
  const queued = (item: InboxItem) => root && item.type === "synthetic" && item.metadata["background"] === true
  const ready = input.filter((item) => (item.type === "compaction" || item.delivery !== "queue") && (starts || !queued(item)))
  // With nothing ready, a start takes the queue's head alone.
  const taken = [...ready, ...input.slice(0, Number(starts && ready.length === 0))]
  if (taken.length === 0) return { taken, dropped: [] }
  const news = new Set(taken.flatMap((item) => Option.toArray(childOf(item))))
  const held = inbox.filter((item) => Option.isSome(heldOf(item)))
  const live = (item: InboxItem) => Option.exists(heldOf(item), (child) => !news.has(child) && held.findLast((each) => Option.contains(heldOf(each), child)) === item)
  return { taken: [...held.filter((item) => starts && live(item)), ...taken], dropped: held.filter((item) => !live(item)) }
}

/** What an inbox item carries as text: a compaction none. */
const inboxText = (item: InboxItem) => {
  if (item.type === "compaction") return ""
  return item.text
}

const MessageParts = Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })) })
const MessageString = Schema.Struct({ content: Schema.String })

/** A request message as a hook adds it: its content a string, or parts of which the text ones are read. */
const AddedMessage = Schema.Union([MessageString, MessageParts])

/** A compaction hook's own summary (the plugin API's `SessionCompaction.result`), which skips the model request. */
const HookSummary = Schema.Struct({ result: Schema.Struct({ summary: Schema.String, metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) }) })

/** The most characters of a tool's output a kept turn carries (the fork's recent-text.ts). */
const RECENT_OUTPUT = 1_250

/** One message as the kept part of a compaction shows it (the fork's recent-text.ts `messageToText`); empty for one it leaves out. */
const recentText = (message: Message): string => {
  switch (message.type) {
    case "user":
      return `[User]: ${message.text}`
    case "synthetic":
      return `[Synthetic context]: ${message.text}`
    case "assistant":
      return [...Arr.filter([`[Assistant]: ${message.text}`], () => message.text !== ""), ...Option.toArray(message.call).map((used) => `[Assistant tool call]: ${used.name}(${line(used.input)})`)].join("\n")
    case "tool":
      return `[Tool result]: ${message.output.slice(0, RECENT_OUTPUT)}`
    default:
      return ""
  }
}

/**
 * The turns a compaction of `context` keeps, as their text (the fork's core session/compaction.ts `recentStart` and
 * history.ts `withRecentText`): from the message `chosen` names, a name no message has keeping none; else the newest
 * within `keep` tokens from a user's turn on, only the latest exchange when all fit, and with no user's turn past the
 * first nothing, unless the compaction before kept some, when everything is kept.
 */
const recentOf = (context: ReadonlyArray<Message>, keep: number, chosen: Option.Option<unknown>): string => {
  const entries = context.filter((message) => recentText(message) !== "")
  const from = (at: number) => entries.slice(at).map(recentText).join("\n\n")
  const none = entries.length
  if (Option.isSome(chosen)) {
    return from(Option.getOrElse(Arr.findFirstIndex(entries, (message) => message.id === chosen.value), () => none))
  }
  let used = 0
  let dropped = entries.length
  while (dropped > 0) {
    used += Math.round(entries.slice(dropped - 1, dropped).map(recentText).join("").length / 4)
    if (used > keep) break
    dropped--
  }
  const boundary = entries.findLastIndex((message, at) => at <= Math.min(dropped, entries.length - 1) && message.type === "user")
  if (boundary > 0) return from(boundary)
  const latest = entries.findLastIndex((message) => message.type === "user")
  if (latest > 0) return from(latest)
  if (context.some((message) => message.type === "compaction" && message.status === "completed" && message.recent !== "")) return from(0)
  return from(none)
}

/** A completed compaction as a request carries it: its summary, then the turns it kept. */
const checkpointText = (message: Extract<Message, { readonly status: "completed" }>): string => [message.summary, ...Arr.filter([message.recent], (recent) => recent !== "")].join("\n\n")

/** An added message's text: its string content, or its text parts. */
const addedText = (message: typeof AddedMessage.Type): ReadonlyArray<string> => {
  if (Predicate.isString(message.content)) return [message.content]
  return message.content.flatMap((part) => Arr.filter(Option.toArray(Option.fromUndefinedOr(part.text)), () => part.type === "text"))
}

/** An inbox item as `session.inbox.enqueued` carries it (packages/schema/src/session-inbox.ts `Item`). */
const itemOf = (item: InboxItem): JsonObject => {
  if (item.type === "prompt") return { type: "user", payload: { text: item.text }, delivery: item.delivery ?? "steer" }
  if (item.type === "synthetic")
    return { type: "synthetic", payload: { text: item.text, description: item.description, metadata: item.metadata }, delivery: item.delivery ?? "steer" }
  return { type: "compaction", payload: Option.match(item.reason, { onNone: () => ({}), onSome: (reason) => ({ reason }) }), delivery: "steer" }
}

const RESERVE_MIN = 16_000
const RESERVE_SHARE = 0.15

/**
 * The largest prompt a window takes before automatic compaction (packages/core/src/session/compaction.ts
 * `calculateCeiling`): less `RESERVE_SHARE` of it, or `RESERVE_MIN` when that is more and the window holds it twice.
 */
const ceilingOf = (window: number) => {
  let reserve = Math.floor(window * RESERVE_SHARE)
  if (window >= 2 * RESERVE_MIN) reserve = Math.max(reserve, RESERVE_MIN)
  return window - reserve
}

/** How a tool call ended, as `execute.after` sees it. */
type ToolEnd = { readonly status: "completed"; result: Tool.Result } | { readonly status: "error"; error: Tool.Error }

const toolError = (message: string) => new Tool.Error({ message })
const completed = (result: Tool.Result): ToolEnd => ({ status: "completed", result })
const failed = (message: string): ToolEnd => ({ status: "error", error: toolError(message) })

const ExitCode = Schema.Struct({ exitCode: Schema.Number })

/** A call's answer as the model reads it: its result's text, or its error's; a shell's failed exit is an error too. */
const answerOf = (ended: ToolEnd): Answer => {
  if (ended.status === "error") return { output: `Error: ${ended.error.message}`, error: true, metadata: {} }
  const exit = Schema.decodeUnknownOption(ExitCode)(ended.result.metadata)
  return { output: resultText(ended.result), error: Option.exists(exit, (value) => value.exitCode !== 0), metadata: recordOf(ended.result.metadata) }
}

/** The metadata key whose `true` on a finished call ends the turn once its step is recorded (packages/core/src/session/runner/step.ts `TURN_ENDS`). */
const TURN_ENDS = "turnEnds"

/** A failed tool's message: its first failure's, else the cause's text. */
const causeText = <E>(cause: Cause.Cause<E>) => {
  for (const reason of cause.reasons) if (reason._tag === "Fail") return failureText(reason.error)
  return String(cause)
}

/** A session's busy and idle times, as `session.get` answers them. */
interface SessionTime {
  /** The last update (`Session.Info.time.updated`, packages/schema/src/session.ts), which `session.list` orders by. */
  readonly updated: DateTime.Utc
  busy?: DateTime.Utc
  idle?: DateTime.Utc
  /** When it was archived; absent while it is not (`Session.Info.time.archived`, packages/schema/src/session.ts). */
  archived?: DateTime.Utc
}

/** A session as `session.get` answers it. */
interface SessionInfo {
  readonly id: string
  readonly projectID: string
  parentID?: string
  title?: string
  readonly location: { readonly directory: string }
  readonly metadata: JsonObject
  agent?: string
  model?: ModelRef
  readonly time: SessionTime
}

/** A tool failure's message. */
const failureText = (cause: unknown) => {
  const message = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))(cause)
  return Option.getOrElse(
    Option.map(message, (value) => value.message),
    () => String(cause),
  )
}

/** The host: its state, its rules, and the trace of what happened. */
export const makeHost = (options: Options, runtime: Runtime, start: number) => {
  const trace: Array<string> = []
  const asked: Array<Asked> = []
  const sessions = new Map<string, Session>()
  /** Where each child's last report was sent: the length of its messages then (the fork's `told` mark, kept across a restart). */
  const told = new Map<string, number>()
  const storage = new Map<string, Map<string, Schema.Json>>()
  const hooks: Array<Hook> = []
  const tools = new Map<number, Map<string, Tool.Info>>()
  const removed = new Map<number, Set<string>>()
  /** Each copy's tool updates, in the order its transform made them. */
  const updates = new Map<number, Array<{ readonly id: string; readonly change: (tool: Types.Mutable<Tool.Info>) => void }>>()
  const rpcs = new Map<string, ReadonlyArray<{ readonly directory: string; readonly methods: Readonly<Record<string, Handler>> }>>()
  /** The faults set on RPC methods, by `<id>.<method>`. */
  const rpcFaults = new Map<string, RpcFaults>()
  /** How many calls each faulted method took, by `<id>.<method>`: a script's call number. */
  const rpcCalls = new Map<string, number>()
  const subscribers = new Set<Subscriber>()
  const directories = new Map<number, string>()
  /** Each copy's plugin, by its instance: the ids a location lists (`plugin.list`) are those of its copies. */
  const plugins = new Map<number, string>()
  const pluginsAt = (directory: string) => [...plugins].flatMap(([instance, id]) => Arr.filter([id], () => directories.get(instance) === directory))
  const fibers = new Set<Fiber.Fiber<unknown, unknown>>()
  const executions = new Map<string, Fiber.Fiber<unknown, unknown>>()
  const processes = options.processes ?? PROCESSES
  const shellProgram = options.shell ?? SHELL
  /** Every command the shell spawned, in order. */
  const spawned: Array<Spawned> = []
  const latency = options.latency ?? [100, 2_000]
  /** The catalog: a test may change an entry (`forgetLifetime`). */
  const models: Array<CatalogModel> = [...(options.models ?? [SIM_MODEL])]
  /** The sessions whose next compaction fails (a world fault), by id. */
  const failing = new Set<string>()
  /** The Steps a routing hook's `compact` was honored for: the fork's runner honors it once per Step. */
  const forced = new Set<string>()
  const model = options.model ?? MODEL
  const state = { up: true, counter: 0 }
  /** The faults a test put into the host (sim/faults.ts). */
  const faults = Faults.make()
  /** What a plugin reached for that the world does not model: the world's next operation fails naming it. */
  const unmodelled: Array<string> = []
  /** The logins OpenCode holds, by integration, in order, and the active one's id. */
  const integrations = new Map(
    Object.entries(options.integrations ?? {}).map(([id, logins]) => [id, { logins: [...logins], active: Option.fromNullishOr(logins[0]?.id), marks: new Map<string, Schema.Json>() }] as const),
  )
  /** Each RPC's event subscribers, by its id: a registered handler's `events.emit` reaches them. */
  const rpcEvents = new Map<string, Set<{ readonly name: string; readonly queue: Queue.Queue<Schema.Json> }>>()
  /** What plugins changed in the catalog and the integrations' methods: recorded, as a transform's effect. */
  const activations = new Map<string, Provider.Activation>([
    ["anthropic", "auto"],
    ["openai", "auto"],
  ])
  const catalogNotFound = (what: string) => new CatalogNotFound({ message: `${what} not found` })
  /** A session removed: gone from the host, and `session.deleted` published. */
  const removeSession = (session: Session) =>
    Effect.suspend(() => {
      sessions.delete(session.id)
      record("session-removed", { sessionID: session.id })
      return publish({ type: "session.deleted", data: { sessionID: session.id } }, session.directory)
    })

  /**
   * The sessions archived, by a client or a plugin's `session.update` with `archived` (the fork's plugin host since upstream
   * 3c019e9199), each with when: `session.get` answers it as `time.archived`, as the fork's projector sets
   * `time_archived` on `session.archived` and clears it on `session.unarchived`.
   */
  const archived = new Map<string, number>()
  /** A client or a plugin archives the session: `session.archived` once; an archived session's archive is nothing (the fork's Session.archive). */
  const archive = (session: Session) =>
    Effect.suspend(() => {
      if (archived.has(session.id)) return Effect.void
      archived.set(session.id, runtime.now())
      return publish({ type: "session.archived", data: { sessionID: session.id } })
    })
  /** A client or a plugin unarchives it: `session.unarchived` once; a session not archived is nothing. */
  const unarchive = (session: Session) =>
    Effect.suspend(() => {
      if (!archived.delete(session.id)) return Effect.void
      return publish({ type: "session.unarchived", data: { sessionID: session.id } })
    })

  /** Each copy's agent transform, in load order: the agents are rebuilt from them for each read. */
  const agentTransforms: Array<{ readonly instance: number; readonly callback: (editor: AgentEditor) => void }> = []
  const skills = new Map<string, Plugin.Context["skill"]>()

  /**
   * The agents of a location: build, then each of the location's copies' transforms in load order, then the config's
   * `default_agent` (the config's agent plugin runs after every package plugin: packages/core/src/plugin/supervisor.ts).
   * The default comes first, as the fork's `Agent.list` puts it: the one a transform or the config chose when it is
   * primary and shown, else build, else the first such agent (packages/core/src/agent.ts `selectedDefault`).
   */
  const agentsOf = (directory: string) => {
    const all = new Map<string, MutableAgent>([["build", agentOf("build")]])
    let chosen = Option.none<string>()
    const editor: AgentEditor = {
      list: () => [...all.values()],
      get: (id) => all.get(id),
      default: (id) => {
        chosen = Option.fromUndefinedOr(id)
      },
      update: (id, change) => {
        const current = all.get(id) ?? agentOf(id)
        all.set(id, current)
        change(current)
        current.id = Agent.ID.make(id)
      },
      remove: (id) => void all.delete(id),
    }
    for (const transform of agentTransforms) if (directories.get(transform.instance) === directory) transform.callback(editor)
    const picked = Option.orElse(Option.fromUndefinedOr(options.defaultAgent), () => chosen)
    const entries = [...all]
    const selectable = ([, agent]: readonly [string, MutableAgent]) => agent.mode !== "subagent" && !agent.hidden
    const entryOf = (id: string) => Option.filter(Arr.findFirst(entries, ([key]) => key === id), selectable)
    const selected = Option.flatMap(picked, entryOf).pipe(
      Option.orElse(() => entryOf("build")),
      Option.orElse(() => Arr.findFirst(entries, selectable)),
    )
    return Option.match(selected, {
      onNone: () => all,
      onSome: (entry) => new Map([entry, ...entries.filter(([id]) => id !== entry[0])]),
    })
  }

  /** The agent a session created on none runs as: its location's default, read at each request (the fork's `Agent.select()`). */
  const defaultAgentOf = (directory: string) => Option.getOrElse(Arr.head([...agentsOf(directory).keys()]), () => "build")

  /** The agent a session runs as, or the default one when its own is gone. */
  const agentFor = (session: Session) => agentsOf(session.directory).get(requestAgent(session)) ?? agentOf(requestAgent(session))

  /** The model a session's requests go to: its own selection, else the host's default. */
  const modelOf = (session: Pick<Session, "model">): ModelRef => Option.getOrElse(session.model, () => model)

  /** Appends one trace line: its virtual time, its kind, its data as JSON. */
  const record = <A>(kind: string, data: A) => {
    trace.push(lineWith({ t: runtime.now() - start, kind }, data))
  }

  /**
   * An id in the host's shape: the prefix, a counter, then letters the seed picks. A session id's counter
   * descends, as the fork's session ids do (packages/schema/src/session-id.ts `descending()`); every other
   * id's ascends.
   */
  const mint = (prefix: string) => {
    state.counter += 1
    const letters = Array.from({ length: 6 }, () => ALPHABET[below(runtime.world, ALPHABET.length)]).join("")
    let counter = state.counter
    if (prefix === "ses_") counter = 99_999 - state.counter
    return `${prefix}${counter.toString().padStart(5, "0")}${letters}`
  }

  /** Marks the session updated now, where the fork's projector bumps its `time_updated`. */
  const touch = (session: Session) => {
    session.updated = runtime.now()
  }

  /** The agent a session's requests run as: its own when it was created on one or switched, else its location's default. */
  const requestAgent = (session: Session) => {
    if (session.named) return session.agent
    return defaultAgentOf(session.directory)
  }
  /** The model a session's requests run on (`modelOf`). */
  const requestModel = modelOf

  /** A host fiber (an execution, a background shell, a title): it lives until it ends or the host goes down. */
  const spawn = <A, E>(effect: Effect.Effect<A, E>) => {
    const fiber = runtime.fork(effect.pipe(Effect.catchCause((cause) => Effect.sync(() => record("host-failure", { cause: String(cause) })))))
    fibers.add(fiber)
    fiber.addObserver(() => fibers.delete(fiber))
    return fiber
  }

  /** Each event with an id of its own, from a counter (no seed drawn, so the ids move no other choice). */
  const published = { count: 0 }
  /**
   * Publishes an event to the subscribers of its location: a session's event to its session's directory's
   * (`at`, when the session is already gone), one of no session to every copy (sim/locations.ts); `also`, a second
   * location that hears it (a move's: its source and its destination both hear `session.moved`).
   */
  const publish = (event: HostEvent, at?: string, also?: string) =>
    Effect.gen(function* () {
      const where = Locations.whereOf(event, Option.fromNullishOr(at), (sessionID) =>
        Option.map(Option.fromNullishOr(sessions.get(sessionID)), (session) => session.directory),
      )
      published.count += 1
      const sent: Published = { id: `evt_${published.count.toString().padStart(6, "0")}`, ...event }
      record("event", { type: event.type, data: event.data })
      for (const subscriber of subscribers)
        if (Option.match(subscriber.types, { onNone: () => true, onSome: (types) => types.has(event.type) }) && (Locations.hears(subscriber.directory, where) || subscriber.directory === also))
          yield* Queue.offer(subscriber.queue, sent)
    })

  /**
   * Runs a routing or transport hook of the session's location's copies on
   * one event, in the order they registered: each sees what the one before left. A hook that fails fails the
   * request, as the host's `hooks.trigger` does in the model request's build and its HTTP call.
   */
  const runRequestHooks = (
    name: "model.request" | "http.request" | "http.response" | "experimental.model.resolve" | "experimental.ws.handshake" | "experimental.ws.send" | "experimental.ws.receive" | System.RequestHook,
    session: Session,
    event: ModelRequestInput | ModelResolveInput | HttpRequestInput | HttpResponseInput | SocketHandshakeInput | SocketReceiveInput | SocketSendInput | System.SystemInput,
    detail: JsonObject = {},
  ) =>
    Effect.gen(function* () {
      record("hook", { name, sessionID: session.id, ...detail })
      for (const hook of hooks.filter((entry) => entry.name === name && entry.directory === session.directory))
        yield* Effect.orDie(hook.callback(event)).pipe(
          Effect.catchDefect((defect) =>
            Effect.die(
              new HookDied({
                name,
                message: Option.getOrElse(
                  Option.map(Option.liftPredicate(defect, (value): value is Error => value instanceof Error), (error) => error.message),
                  () => String(defect),
                ),
              }),
            ),
          ),
        )
    })

  /** Runs the hook `name` of the session's location's copies, in the order they registered; a failing hook is the host's log, not the turn's end. */
  const runHooks = (name: string, session: Session, input: HookInput, detail: JsonObject = {}) =>
    Effect.gen(function* () {
      record("hook", { name, sessionID: session.id, ...detail })
      for (const hook of hooks.filter((entry) => entry.name === name && entry.directory === session.directory))
        yield* hook.callback(input).pipe(Effect.catchCause((cause) => Effect.sync(() => record("hook-failure", { name, cause: String(cause) }))))
    })

  const renderOf = (message: Message): string => {
    switch (message.type) {
      case "user":
        return `user: ${message.text}`
      case "synthetic":
        return `synthetic: ${message.text}`
      case "assistant":
        return Option.match(message.call, {
          onNone: () => `assistant: ${message.text}`,
          onSome: (used) => `assistant call ${used.id} ${used.name} ${line(used.input)}`,
        })
      case "tool":
        return `tool ${message.callID} ${message.name}: ${message.output}`
      case "compaction":
        if (message.status === "failed") return ""
        return `compaction: ${checkpointText(message)}`
      case "error":
        return `error ${message.tag}: ${message.message}`
      // The transcript's record of a switch: a request carries it only as an effort change between variants (the
      // fork's to-llm-message `modelSwitched`), which the world does not model.
      case "model-switched":
        return ""
    }
  }

  /** The session's context: from its newest completed compaction on. */
  const contextOf = (session: Session) =>
    session.messages.slice(
      Math.max(
        0,
        session.messages.findLastIndex((message) => message.type === "compaction" && message.status === "completed"),
      ),
    )

  /** The tools a request in `directory` offers: the built-ins, then each copy's transform there, in load order. */
  // OpenCode's automation tools are built in only under `automations` (real OpenCode's top-level `automations` key, on
  // by default in every build since upstream cb82da7cde; the owner's hosts turn the plugin off, `-opencode.tool.automation`).
  const builtIn = [...BUILTIN, ...Arr.filter(AUTOMATION_TOOLS, () => options.automations === true)]
  const toolsOf = (directory: string) => {
    const offered = new Map<string, Option.Option<Tool.Info>>(builtIn.map((name) => [name, Option.none()]))
    offered.set("subagent", Option.some(subagentTool))
    for (const [instance, at] of directories) {
      if (at !== directory) continue
      for (const name of removed.get(instance) ?? []) offered.delete(name)
      for (const [name, tool] of tools.get(instance) ?? []) offered.set(name, Option.some(tool))
      // An update edits a copy of the tool as the transforms before it left it; a missing id is ignored.
      for (const update of updates.get(instance) ?? [])
        Option.map(Option.flatten(Option.fromNullishOr(offered.get(update.id))), (tool) => {
          const edited: Types.Mutable<Tool.Info> = { ...tool }
          update.change(edited)
          offered.set(update.id, Option.some(edited))
        })
    }
    return offered
  }

  /** The tools a request of `session` offers: its location's, less those its agent denies outright. */
  const offeredTo = (session: Session) => {
    const agent = agentFor(session)
    return [...toolsOf(session.directory).keys()].filter((name) => !denied(name, agent))
  }

  const textOf = (reply: Reply) => reply.items.flatMap(itemText).join("")

  /** The stream's time: the seed picks within the latency. */
  const streaming = Effect.suspend(() => {
    const [low, high] = latency
    return Effect.sleep(low + below(runtime.world, Math.max(1, high - low + 1)))
  })

  /** The conversation as Anthropic's messages API carries it. */
  const wireOf = (message: Message): ReadonlyArray<{ readonly role: "user" | "assistant"; readonly content: ReadonlyArray<Schema.Json> }> => {
    switch (message.type) {
      case "user":
      case "synthetic":
        return [{ role: "user", content: [{ type: "text", text: message.text }] }]
      case "compaction":
        // A failed compaction is no message to the model (the fork's to-llm-message skips all but a completed one).
        if (message.status === "failed") return []
        return [{ role: "user", content: [{ type: "text", text: checkpointText(message) }] }]
      case "error":
      case "model-switched":
        return []
      case "tool":
        return [{ role: "user", content: [{ type: "tool_result", tool_use_id: message.callID, content: message.output }] }]
      case "assistant":
        return Option.match(message.call, {
          onNone: () => [{ role: "assistant" as const, content: [{ type: "text", text: message.text }] }],
          onSome: (used) => [{ role: "assistant" as const, content: [{ type: "tool_use", id: used.id, name: used.name, input: used.input }] }],
        })
    }
  }

  /** Keep the same primary Step across the unsent retries of one turn. */
  const routeStep = (session: Session, kind: Kind, attempt: number) => Option.filter(
    Option.some({ id: `${session.id}:${session.messages.filter((message) => message.type !== "compaction").length}`, attempt }),
    () => options.sendRefusal === true && kind === "primary",
  )
  const stepField = (session: Session, kind: Kind, attempt: number) =>
    Option.match(routeStep(session, kind, attempt), { onNone: () => ({}), onSome: (step) => ({ step }) })
  const deferred = (refusal: Refusal): Result.Result<never, Http.Failure> =>
    Result.fail({ tag: "Unknown", message: refusal.reason, status: 0, retryable: false, retryAfterMs: 0, heldUntil: refusal.until })

  /** A request over HTTP to the world's provider, through the HTTP hooks of the session's location's copies: the reply, or the failure. */
  const overHttp = (
    session: Session,
    provider: NonNullable<Options["provider"]>,
    event: { readonly kind: Kind; readonly baseURL: string; readonly headers: { readonly [key: string]: string } },
    tools: ReadonlyArray<string>,
    extra: string,
    system: ReadonlyArray<string>,
    attempt: number,
  ) =>
    Effect.gen(function* () {
      const scope = { sessionID: session.id, agent: requestAgent(session), model: requestModel(session) }
      const conversation = contextOf(session).flatMap(wireOf)
      const messages = [...conversation, ...Arr.filter([{ role: "user" as const, content: [{ type: "text", text: extra }] }], () => extra !== "")]
      const sent = new Request(`${event.baseURL}/messages`, {
        method: "POST",
        headers: { ...event.headers, "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: Http.bodyOf({ model: scope.model.id, system, messages, tools }),
      })
      const before: HttpRequestInput = { ...scope, kind: event.kind, ...stepField(session, event.kind, attempt), request: sent }
      yield* runRequestHooks("http.request", session, before)
      const refusal = Option.fromUndefinedOr(before.refuse)
      if (Option.isSome(refusal)) return deferred(refusal.value)
      const entry = options.admitHttp?.(before.request) ?? Option.none()
      // The answer arrives at once: a refusal is whole then; an answer streams for the seed's latency before it is read.
      // A data: URL is answered in the process, as the host's fetch reads one, never by the provider.
      const answered = yield* Effect.exit(Option.match(Http.dataOf(before.request.url), {
        onNone: () => Option.match(entry, {
          onNone: () => provider.handle(before.request),
          onSome: (observe) => observe().pipe(Effect.andThen(provider.handle(before.request))),
        }),
        onSome: Effect.succeed,
      }))
      if (Exit.isFailure(answered)) return Result.fail(Http.unreachable(String(answered.cause)))
      const after: HttpResponseInput = { ...scope, kind: event.kind, request: before.request, response: answered.value }
      yield* runRequestHooks("http.response", session, after)
      const text = yield* Http.textOf(after.response)
      if (!after.response.ok) return Result.fail(Http.classify(after.response.status, after.response.headers, text))
      yield* streaming
      const streamed = Http.readStream(text)
      const items = streamed.items.map((item): Item => {
        if (item.type === "tool") return { type: "toolCall", index: 0, id: item.id, name: item.name, input: item.input }
        if (item.type === "thinking") return { type: "reasoningDelta", text: item.text }
        return { type: "textDelta", text: item.text }
      })
      return Result.succeed<Reply>({ items, usage: streamed.usage })
    })

  /** Whether a model's provider streams a turn over a WebSocket (its catalog entry's `transport`), as the fork's session runner asks for one. */
  const socketed = (ref: ModelRef) =>
    models.some((entry) => entry.providerID === ref.providerID && entry.id === ref.id && entry.settings?.transport === "websocket")

  /**
   * A reply streamed over the provider's socket: each frame (sim/socket.ts) through `experimental.ws.receive` of the
   * session's location's copies, in order. A hook that replaces a frame changes what the fork's driver reads; the
   * world reads the script's reply, so a replacement is unmodelled.
   */
  const overSocket = (session: Session, scope: { readonly kind: Kind; readonly agent: string; readonly model: ModelRef }, reply: Reply) =>
    Effect.forEach(
      framesOf(reply, mint("resp_"), reply.usage ?? USAGE),
      (frame) =>
        Effect.gen(function* () {
          const input: SocketReceiveInput = { sessionID: session.id, agent: scope.agent, model: { providerID: scope.model.providerID, id: scope.model.id }, kind: scope.kind, frame }
          yield* runRequestHooks("experimental.ws.receive", session, input, { requestKind: scope.kind })
          if (input.frame === frame) return
          const path = "experimental.ws.receive: a replaced frame"
          unmodelled.push(path)
          record("unmodelled", { path })
          return yield* Effect.die(new Error(`sim: the world does not model ${path}; add it with a law in sim/host-laws.ts`))
        }),
      { discard: true },
    )

  /** A plugin's hook read what the world does not model: recorded for the world to fail on. */
  const reached = (path: string) => {
    unmodelled.push(path)
    record("unmodelled", { path })
  }

  /**
   * One model request: its kind's request hook on its system parts (sim/system.ts), `model.request`, the request in the
   * trace, the stream's time, the reply (the script's, or the provider's over HTTP), or its failure.
   */
  const attempt = (session: Session, kind: Kind, extra = "", number = 1) =>
    Effect.gen(function* () {
      // A Step a hook asks to compact first (`compact`, once per Step): an automatic compaction whatever the context's
      // size, then routing again on the compacted history; one that fails leaves the request to go uncompacted (the
      // fork's runner/llm.ts `force`).
      for (let routing = number; ; routing += 1) {
        const route: ModelResolveInput = { sessionID: session.id, agent: requestAgent(session), model: requestModel(session), kind, ...stepField(session, kind, routing) }
        yield* runRequestHooks("experimental.model.resolve", session, route)
        const hold = Option.filter(Option.fromUndefinedOr(route.defer), () => Option.isSome(Option.fromUndefinedOr(route.step)))
        if (Option.isSome(hold)) return { outcome: deferred(hold.value), startedAt: runtime.now() }
        const ask = Option.filter(Option.fromUndefinedOr(route.step), (step) => route.compact === true && !forced.has(step.id))
        if (Option.isNone(ask)) break
        forced.add(ask.value.id)
        yield* compaction(session, { id: mint("msg_"), type: "compaction", reason: Option.some("auto"), resume: true })
      }
      const scope = { sessionID: session.id, agent: requestAgent(session), model: requestModel(session) }
      // A compaction's hooks see the conversation it summarizes and may add messages after it, which the request
      // carries before its own words (the summary prompt); each added message is read as a request message, and one of
      // another shape adds no text.
      const conversation = contextOf(session).flatMap(wireOf)
      const prompted = System.eventOf(scope, System.HOOK_OF[kind], reached, agentFor(session).system ?? "", conversation)
      yield* runRequestHooks(System.HOOK_OF[kind], session, prompted)
      if (kind === "primary" && System.editedOf(prompted, conversation)) reached("session.hook(context).messages edited")
      const system = System.textsOf(prompted)
      const added = Arr.filter([prompted], () => kind === "compaction")
        .flatMap((event) => event.messages ?? [])
        .slice(conversation.length)
        .flatMap((message) => Option.match(Schema.decodeUnknownOption(AddedMessage)(message), { onNone: () => [], onSome: addedText }))
      const words = [...added, extra].filter((part) => part !== "").join("\n")
      const event = { ...scope, kind, baseURL: options.provider?.baseURL ?? BASE_URL, headers: {} }
      yield* runRequestHooks("model.request", session, event, { requestKind: kind })
      // A compaction hook that supplied the summary itself (`result.summary`): the fork builds the request (its
      // `model.request` hook runs) and then takes that summary with no model call (core session/compaction.ts `deliver`
      // → `fromHook`), so nothing is recorded as asked and the script is not called; `LAW.compactionResult` holds this.
      const hooked = Option.filter(Schema.decodeUnknownOption(HookSummary)(prompted), () => kind === "compaction")
      const supplied = Option.map(hooked, (by) => by.result.summary)
      // The range the hook chose to keep (`metadata.keepID`), for the compaction this request serves.
      session.keepID = Option.flatMap(hooked, (by) => Option.fromUndefinedOr(by.result.metadata?.["keepID"]))
      if (Option.isSome(supplied)) return { outcome: Result.succeed<Reply>({ items: [{ type: "textDelta", text: supplied.value }], usage: { input: 0, read: 0, write: 0 } }), startedAt: runtime.now() }
      const startedAt = runtime.now()
      const text = [...contextOf(session).map(renderOf), words].filter((part) => part !== "").join("\n")
      record("request", { sessionID: session.id, requestKind: kind })
      asked.push({ at: startedAt - start, sessionID: session.id, kind, text, system: system.join("\n") })
      const offered = offeredTo(session)
      const tools = Arr.filter(offered, () => kind === "primary" || kind === "generate")
      const asking: Request = { sessionID: session.id, kind, agent: event.agent, system: system.join("\n"), model: event.model, text, tools: offered }
      const outcome = yield* Option.match(
        Option.filter(Option.fromNullishOr(options.provider), (provider) => provider.id === event.model.providerID),
        {
          onNone: () => Effect.gen(function* () {
            const socket = kind === "primary" && socketed(event.model)
            if (socket) {
              // Before each turn's first frame, on a reused socket too (host law: socket). The world opens no real
              // connection, so only the hooks read the address and the headers `model.request` left.
              const opening: SocketHandshakeInput = { ...scope, kind, url: `${event.baseURL.replace(/^http/, "ws")}/responses`, headers: { ...event.headers } }
              yield* runRequestHooks("experimental.ws.handshake", session, opening)
              const frame = line({ type: "response.create", input: conversation })
              const sending: SocketSendInput = { ...scope, kind, ...stepField(session, kind, number), frame }
              yield* runRequestHooks("experimental.ws.send", session, sending)
              const refusal = Option.fromUndefinedOr(sending.refuse)
              if (Option.isSome(refusal)) return deferred(refusal.value)
              if (sending.frame !== frame) return yield* Effect.die(new Error("sim: replacement WebSocket sends are not modelled"))
            }
            yield* streaming
            const provided = options.script(asking)
            const reply = yield* Effect.suspend(() => {
              if (Effect.isEffect(provided)) return provided
              return Effect.succeed(provided)
            })
            if ("failure" in reply) return Result.fail(reply.failure)
            if (socket) yield* overSocket(session, event, reply)
            return Result.succeed<Reply>(reply)
          }),
          onSome: (provider) => overHttp(session, provider, event, tools, words, system, number),
        },
      )
      Result.match(outcome, {
        onSuccess: (reply) => record("reply", { sessionID: session.id, requestKind: kind, items: reply.items }),
        onFailure: (failure) => record("request-failed", { sessionID: session.id, requestKind: kind, ...failure }),
      })
      return { outcome, startedAt }
    })

  /**
   * One model request that must answer (a compaction's, a title's): a failure answers nothing, a hook that died too;
   * `failed` says it failed.
   */
  const request = (session: Session, kind: Kind, extra = "") =>
    Match.value(kind).pipe(
      // The fork's compaction sends its request again under the session's retry policy (compaction.ts `deliver`).
      Match.when("compaction", () => retried(session, kind, extra)),
      Match.orElse(() => attempt(session, kind, extra)),
    ).pipe(
      Effect.map(({ outcome, startedAt }) => ({ reply: Result.getOrElse(outcome, (): Reply => ({ items: [] })), startedAt, failed: Result.isFailure(outcome) })),
      Effect.catchDefect((defect) => {
        if (!(defect instanceof HookDied)) return Effect.die(defect)
        record("request-failed", { sessionID: session.id, requestKind: kind, tag: "Unknown", message: defect.message })
        const none: Reply = { items: [] }
        return Effect.succeed({ reply: none, startedAt: runtime.now(), failed: true })
      }),
    )

  /**
   * A request and its retries (a primary's, a compaction's): each failure goes to the `retry` hook with the policy's
   * decision (sim/http.ts), and a retry waits its gap and asks again, the `model.request` hook running again. Only a
   * primary's retry is published (the fork's runner `wait`); a compaction's waits unannounced (compaction.ts `deliver`).
   */
  const retried = (session: Session, kind: Kind, extra = "") =>
    Effect.gen(function* () {
      for (let retries = 0; ; retries += 1) {
        const { outcome, startedAt } = yield* attempt(session, kind, extra, retries + 1)
        if (Result.isSuccess(outcome)) return { outcome, startedAt }
        const failure = outcome.failure
        const recheck = Option.fromUndefinedOr(failure.heldUntil)
        if (Option.isSome(recheck)) {
          const at = Math.max(runtime.now() + 1_000, recheck.value)
          // A Step's hold: only a primary has one. The fork shows it as a deferred route with the holder's reason
          // (runner/llm.ts `awaitHold`: `error: { type: "route.deferred", message: hold.reason }`).
          yield* publish({ type: "session.retry.scheduled", data: { sessionID: session.id, attempt: retries + 2, at, error: { type: "route.deferred", message: failure.message } } })
          yield* Effect.sleep(at - runtime.now())
          continue
        }
        const gap = Http.gapOf(runtime, retries, failure)
        if (Option.isNone(gap)) return { outcome, startedAt }
        const event: RetryInput = {
          sessionID: session.id,
          agent: requestAgent(session),
          model: requestModel(session),
          error: { type: failure.tag, message: failure.message },
          attempt: retries + 2,
          decision: Option.match(Option.liftPredicate(gap.value, () => failure.retryable), {
            onNone: (): RetryDecision => ({ retry: false }),
            onSome: (delay): RetryDecision => ({ retry: true, delay }),
          }),
        }
        yield* runHooks("retry", session, event, { attempt: event.attempt })
        const decision = event.decision
        record("retry-decision", { sessionID: session.id, ...decision })
        if (!decision.retry) return { outcome, startedAt }
        let delay = gap.value
        if (Number.isFinite(decision.delay) && decision.delay >= 0) delay = Math.ceil(decision.delay)
        if (kind === "primary") yield* publish({ type: "session.retry.scheduled", data: { sessionID: session.id, attempt: event.attempt, at: runtime.now() + delay } })
        yield* Effect.sleep(delay)
      }
    })

  /** A primary request and its retries (`retried`): its reply, or the last failure. */
  const primary = (session: Session) =>
    Effect.map(retried(session, "primary"), ({ outcome, startedAt }) => Result.map(outcome, (reply) => ({ reply, startedAt })))

  /** Every background shell, by id. */
  const shellRuns = new Map<string, ShellRun>()

  /**
   * A background shell: it runs on its own, from `ran` ms before now; its end publishes `shell.exited` and steers a
   * notice into the session, which wakes it, unless a call took the end on itself.
   */
  const background = (session: Session, command: string, ran = 0) => {
    const shell = { id: mint("sh_"), command }
    session.shells.push(shell)
    const now = runtime.now()
    const run: ShellRun = {
      id: shell.id,
      sessionID: session.id,
      process: processes(command, now - ran),
      startedAt: now - ran,
      done: Deferred.makeUnsafe<void>(),
      state: "running",
      endedAt: 0,
      answered: false,
      shown: false,
    }
    shellRuns.set(shell.id, run)
    spawn(
      Effect.gen(function* () {
        yield* publish({ type: "shell.created", data: { info: { id: shell.id, command, status: run.state } } }, session.directory)
        yield* Effect.raceFirst(Effect.sleep(Math.max(0, run.process.ms - ran)), Deferred.await(run.done))
        if (run.state === "running") run.state = "exited"
        run.endedAt = runtime.now()
        session.shells.splice(session.shells.indexOf(shell), 1)
        yield* Deferred.succeed(run.done, void 0)
        yield* publish({ type: "shell.exited", data: { id: shell.id, status: run.state, ...Option.getOrElse(Option.liftPredicate({ exit: run.process.exitCode }, () => run.state === "exited"), () => ({})) } })
        record("shell-ended", { sessionID: session.id, id: shell.id, answered: run.answered })
        if (run.answered) return
        yield* admit(session, {
          id: mint("msg_"),
          type: "synthetic",
          text: `Background shell ${shell.id} finished (exit ${run.process.exitCode}): \`${command}\`\n${run.process.stdout}`,
          description: `shell ${shell.id} finished`,
          metadata: { source: "shell", shellID: shell.id },
          resume: true,
        })
      }),
    )
    return run
  }

  /** A client removes a shell: one still running is killed first, then `shell.deleted` (the fork's shell.ts `forget`). */
  const forgetShell = (id: string) =>
    Effect.gen(function* () {
      const run = shellRuns.get(id)
      if (run === void 0) return
      shellRuns.delete(id)
      if (run.state === "running") {
        run.state = "killed"
        run.answered = true
        yield* Deferred.succeed(run.done, void 0)
      }
      yield* publish({ type: "shell.deleted", data: { id } }, Option.getOrUndefined(Option.map(Option.fromUndefinedOr(sessions.get(run.sessionID)), (session) => session.directory)))
    })

  /** A client's new login, active at once: held by its integration, then told to every location. */
  const connect = (integrationID: string, login: Login) =>
    Effect.gen(function* () {
      const held = Option.getOrElse(Option.fromUndefinedOr(integrations.get(integrationID)), () => ({ logins: [], marks: new Map<string, Schema.Json>() }))
      integrations.set(integrationID, { ...held, logins: [...held.logins.filter((each) => each.id !== login.id), login], active: Option.some(login.id) })
      const data = { integrationID, credentialID: login.id }
      yield* publish({ type: "credential.updated", data })
      yield* publish({ type: "credential.switched", data })
    })

  /** A shell's handle as a call answers it (the fork's shell.ts `shellState` and `header`): its state, and its output once it ended and no handle showed it. */
  const handleOf = (run: ShellRun) => {
    const running = run.state === "running"
    const exited = Option.liftPredicate({ exitCode: run.process.exitCode }, () => run.state === "exited")
    const output = Option.getOrElse(Option.liftPredicate(run.process.stdout, () => !running && !run.shown), () => "")
    if (!running) run.shown = true
    const state = { id: run.id, state: run.state, ...Option.getOrElse(exited, () => ({})), runtimeMs: Option.getOrElse(Option.liftPredicate(run.endedAt, () => !running), () => runtime.now()) - run.startedAt }
    const words = Option.match(exited, { onNone: () => run.state, onSome: ({ exitCode }) => `exited ${exitCode}` })
    return { handle: { ...state, next: 0, truncated: false, output }, words: `${run.id} · ${words}`, state }
  }

  /** A check, a wait or a kill of a background shell (the fork's shell.ts `act`): a wait or a kill of a running one takes its end on itself, and hands it back when it answers without it. */
  const actOnShell = (session: Session, { action, id, ms }: typeof ShellAct.Type) =>
    Effect.gen(function* () {
      const found = Option.filter(Option.fromNullishOr(shellRuns.get(id)), (each) => each.sessionID === session.id)
      if (Option.isNone(found)) return failed(`No shell ${id} in this session`)
      const run = found.value
      const claims = action !== "check" && run.state === "running"
      if (claims) run.answered = true
      if (claims && action === "kill") {
        run.state = "killed"
        yield* Deferred.succeed(run.done, void 0)
      }
      if (claims && action === "wait") yield* Deferred.await(run.done).pipe(Effect.timeoutOption(ms ?? SHELL_WAIT_MS), Effect.ensuring(Effect.sync(() => void (run.answered = run.state !== "running"))))
      const { handle, words, state } = handleOf(run)
      return completed({ output: handle, content: `${words}\n${handle.output || "(no new output)"}`, metadata: state })
    })

  /**
   * The shell's spawn: its `create.before` hooks of the session's location's copies, in the order they registered, on
   * one invocation, each seeing what the one before left (packages/core/src/shell.ts `create`); then the command as the
   * hooks left it runs with the program they left, in the trace. The hooks may not fail (the shell domain has no failures).
   */
  const spawnShell = (session: Session, command: string, workdir: Option.Option<string>) =>
    Effect.gen(function* () {
      const invocation: ShellBefore = {
        command,
        cwd: Option.match(workdir, {
          onNone: () => session.directory,
          onSome: (dir) => Option.getOrElse(Option.liftPredicate(dir, (absolute) => absolute.startsWith("/")), () => `${session.directory}/${dir}`),
        }),
        timeout: 0,
        shell: shellProgram,
        env: { TERM: "xterm-256color", OPENCODE_TERMINAL: "1" },
      }
      for (const hook of hooks.filter((entry) => entry.name === SHELL_CREATE && entry.directory === session.directory)) yield* Effect.orDie(hook.callback(invocation))
      const ran: Spawned = { at: runtime.now() - start, sessionID: session.id, command: invocation.command, shell: invocation.shell, cwd: invocation.cwd }
      spawned.push(ran)
      record("spawned", { sessionID: session.id, command: ran.command, shell: ran.shell, cwd: ran.cwd })
      return ran
    })

  /** The built-in shell: foreground runs it and answers its output; background starts it and answers at once. */
  const shellTool = (session: Session, call: ToolBefore) =>
    Effect.gen(function* () {
      const act = Schema.decodeUnknownOption(ShellAct)(call.input)
      if (Option.isSome(act)) return yield* actOnShell(session, act.value)
      const decoded = Schema.decodeUnknownExit(ShellInput)(call.input)
      if (Exit.isFailure(decoded)) return failed("invalid shell input")
      const { command } = yield* spawnShell(session, decoded.value.command, Option.fromNullishOr(decoded.value.workdir))
      const moved = (ran: number) => {
        const { handle, state } = handleOf(background(session, command, ran))
        return completed({ output: handle, content: `Started ${handle.id} in the background: \`${command}\``, metadata: { ...state, shellID: handle.id } })
      }
      if (decoded.value.background === true) return moved(0)
      const run = processes(command, runtime.now())
      const { timeout } = decoded.value
      if (timeout !== void 0 && run.ms > timeout) {
        yield* Effect.sleep(timeout)
        return moved(timeout)
      }
      yield* Effect.sleep(run.ms)
      return completed({ content: `exit ${run.exitCode}\n${run.stdout}`, metadata: { exitCode: run.exitCode } })
    })

  /** The call's context, as the host gives a tool. */
  const contextOfCall = (session: Session, messageID: string, call: ToolBefore, automation: Option.Option<string> = Option.none()): Tool.Context => ({
    // A call an automation's program makes carries the row's id and Code Mode's mark (packages/core/src/automation/code.ts).
    ...Option.match(automation, { onNone: () => ({}), onSome: (id) => ({ codemode: true, automation: { id: Automation.ID.make(id) } }) }),
    sessionID: SessionID.make(session.id),
    agent: Agent.ID.make(requestAgent(session)),
    messageID: SessionMessage.ID.make(messageID),
    id: Tool.CallID.make(call.id),
    progress: () => Effect.void,
    // The host's `tool.call` (a tool calling another through the registry) is not modelled in the world.
    tool: { call: (name) => Effect.fail(toolError(`sim: ${call.tool}'s call of ${name} is not modelled in the world`)) },
  })

  /** A plugin's tool (or a built-in one the world defines as a tool): its input decoded with its own schema, then its execute on the call's context. */
  const pluginTool = (session: Session, messageID: string, call: ToolBefore, tool: Tool.Info, automation: Option.Option<string> = Option.none()) =>
    Effect.gen(function* () {
      if (!Schema.isSchema(tool.input)) return yield* Effect.die(new Error(`sim: ${call.tool}'s input is not an Effect schema; the world decodes only those`))
      const decoded = Schema.decodeUnknownExit(tool.input)(call.input)
      if (Exit.isFailure(decoded)) return failed(`invalid input for ${call.tool}: ${String(decoded.cause)}`)
      const context = contextOfCall(session, messageID, call, automation)
      const reach = Option.map(Option.liftPredicate(tool, isRuntime), () => ({ runtime: runtimeOf(session, messageID, call) }))
      const result = yield* Effect.exit(tool.execute(decoded.value, { ...context, ...Option.getOrElse(reach, () => ({})) }))
      if (Exit.isSuccess(result)) return completed(result.value)
      return failed(causeText(result.cause))
    })

  /** Whether a tool is its agent's runtime (packages/core/src/tool.ts `isRuntime`). */
  const isRuntime = (tool: Tool.Info) => tool.options?.runtime === true || Predicate.isObject(tool.options?.runtime)

  /**
   * What a runtime tool's call reaches (packages/core/src/tool.ts `runtimeSnapshot`): every other tool the session is
   * offered, run through its `execute.before` and `execute.after` hooks on the runtime call's context; it answers the
   * result as the hooks left it, or fails with the tool's error. The world still offers the model every tool.
   */
  const runtimeOf = (session: Session, messageID: string, outer: ToolBefore): Tool.Runtime => ({
    tools: offeredTo(session)
      .filter((name) => name !== outer.tool)
      .map((name) => ({ name, description: name, input: { type: "object" } })),
    call: (name, input) =>
      Effect.gen(function* () {
        const before = yield* beforeTool(session, messageID, { id: outer.id, name, input: plain(input) })
        if (Result.isFailure(before)) return yield* toolError(before.failure)
        const after = yield* executeTool(session, messageID, before.success)
        if (after.status === "error") return yield* after.error
        return after.result
      }),
  })

  /** A call past its `execute.before` hooks: the tool it names run on the input they left, then the `execute.after` hooks of the session's location's copies. */
  const executeTool = (session: Session, messageID: string, call: ToolBefore, automation: Option.Option<string> = Option.none()): Effect.Effect<ToolAfter> =>
    Effect.gen(function* () {
      const name = call.tool
      const offered = toolsOf(session.directory).get(name)
      let ended: ToolEnd = failed(`unknown tool ${name}`)
      if (offered !== void 0 && Option.isSome(offered)) ended = yield* pluginTool(session, messageID, call, offered.value, automation)
      else if (offered !== void 0 && name === "shell") ended = yield* shellTool(session, call)
      else if (offered !== void 0) ended = failed(`${name} is not modelled in the world`)
      const after: ToolAfter = { tool: name, sessionID: session.id, agent: requestAgent(session), messageID, id: call.id, input: call.input, ...ended }
      yield* runHooks(TOOL_AFTER, session, after, { tool: name })
      return after
    })

  /**
   * The host's input repair, the first `execute.before` hook (the fork's `ToolInputRepairPlugin` is first among the
   * internal plugins, before any config plugin): a name with no tool runs as its alias's tool when that is offered, and
   * an input sent as a JSON string of an object is parsed. Its other repairs (numeric and boolean strings, nested
   * fields) are not modelled: such an input reaches the tool as the model sent it.
   */
  const repair = (session: Session, event: ToolBefore) => {
    const offered = toolsOf(session.directory)
    const alias = ALIASES.get(event.tool)
    if (!offered.has(event.tool) && alias !== void 0 && offered.has(alias)) event.tool = alias
    if (!offered.has(event.tool)) return
    if (Predicate.isString(event.input)) event.input = Option.getOrElse(decodeObjectText(event.input), () => event.input)
  }

  /**
   * The registry's `execute.before` hooks of the session's location's copies, after the repair, in the order they
   * registered, on one event (packages/core/src/tool.ts `beforeExecute`), each seeing the call the one before left:
   * the call as they leave it, or the first failure's message, which refuses it before the tool runs. A hook that dies
   * is not modelled: it dies here.
   */
  const beforeTool = (session: Session, messageID: string, used: ToolCall) =>
    Effect.gen(function* () {
      const event: ToolBefore = { tool: used.name, sessionID: session.id, agent: requestAgent(session), messageID, id: used.id, input: used.input }
      repair(session, event)
      record("hook", { name: TOOL_BEFORE, sessionID: session.id, tool: event.tool })
      for (const hook of hooks.filter((entry) => entry.name === TOOL_BEFORE && entry.directory === session.directory)) {
        const exit = yield* Effect.exit(hook.callback(event))
        if (Exit.isFailure(exit)) {
          if (!exit.cause.reasons.some((reason) => reason._tag === "Fail")) return yield* Effect.failCause(exit.cause).pipe(Effect.orDie)
          return Result.fail(causeText(exit.cause))
        }
      }
      return Result.succeed(event)
    })

  /**
   * One tool call, as the fork's registry runs it (packages/core/src/tool.ts): the repair and the `execute.before`
   * hooks (`beforeTool`; one that fails refuses the call, and no `execute.after` runs); then the tool the call names
   * as they left it, on the input they left; then the `execute.after` hooks of the session's location's copies, in
   * load order, which may change its result. An aliased call's answer names the tool that ran (the repair's own
   * `execute.after`). Its answer, in the trace with its input.
   */
  const runTool = (session: Session, messageID: string, used: ToolCall, automation: Option.Option<string> = Option.none()) =>
    Effect.gen(function* () {
      record("tool", { sessionID: session.id, name: used.name, input: used.input })
      const before = yield* beforeTool(session, messageID, used)
      if (Result.isFailure(before)) {
        const refused: Answer = { output: `Error: ${before.failure}`, error: true, metadata: {} }
        record("tool-refused", { sessionID: session.id, name: used.name, message: before.failure })
        record("tool-answer", { sessionID: session.id, name: used.name, output: refused.output, error: refused.error })
        return refused
      }
      const call = before.success
      const name = call.tool
      if (name !== used.name || call.input !== used.input) record("tool-hooked", { sessionID: session.id, name, input: plain(call.input) })
      let answer = answerOf(yield* executeTool(session, messageID, call, automation))
      if (name !== used.name) answer = { ...answer, output: `${answer.output}\n\n${aliasNote(used.name, name)}` }
      record("tool-answer", { sessionID: session.id, name: used.name, output: answer.output, error: answer.error })
      return answer
    })

  /**
   * The built-in subagent tool, as the fork's (packages/core/src/tool/plugin/subagent.ts): a new child session of
   * the caller, on the agent asked, its model the one asked, else the agent's, else the parent's; or, with a
   * `sessionID`, a follow-up to the caller's child. The child is prompted and runs in the background; the call
   * answers at once, and each time the child goes idle its parent gets a `<background-result kind="subagent">` notice that wakes it.
   */
  /** How many parents a session has: a root's depth is 0. */
  const depthOf = (session: Session): number =>
    Option.match(session.parentID, {
      onNone: () => 0,
      onSome: (id) => 1 + Option.match(Option.fromUndefinedOr(sessions.get(id)), { onNone: () => 0, onSome: depthOf }),
    })

  const subagentTool: Tool.Info<typeof SubagentInput> = {
    name: "subagent",
    description: "Spawns an agent in a child session to work on the specified task.",
    input: SubagentInput,
    execute: (input, context) =>
      Effect.gen(function* () {
        const parent = yield* sessionOr(context.sessionID).pipe(Effect.mapError(() => toolError(`Parent session not found: ${context.sessionID}`)))
        const limit = Option.getOrElse(Option.fromUndefinedOr(options.subagentDepth), () => 1)
        if (limit !== "unbounded" && depthOf(parent) >= limit)
          return yield* toolError(`Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`)
        const agent = agentsOf(parent.directory).get(input.agent)
        if (agent === void 0) return yield* toolError(`Unknown agent: ${input.agent}`)
        if (agent.mode === "primary") return yield* toolError(`Agent ${input.agent} cannot run as a subagent`)
        const existing = yield* Option.match(Option.fromNullishOr(input.sessionID), {
          onNone: () => Effect.succeed(Option.none<Session>()),
          onSome: (id) => sessionOr(id).pipe(Effect.map(Option.some), Effect.mapError(() => toolError(`Subagent session not found: ${id}`))),
        })
        if (Option.isSome(existing) && Option.getOrElse(existing.value.parentID, () => "") !== parent.id)
          return yield* toolError(`Session ${existing.value.id} is not a child of the current session`)
        const override = yield* Option.match(Option.fromNullishOr(input.model), { onNone: () => Effect.succeed(Option.none<ModelRef>()), onSome: resolveModel })
        const child = yield* Option.match(existing, {
          onNone: () =>
            createSession({
              directory: parent.directory,
              parentID: parent.id,
              title: input.description,
              agent: agent.id,
              model: Option.getOrUndefined(Option.orElse(override, () => Option.orElse(Option.fromNullishOr(agent.model), () => parent.model))),
            }),
          onSome: (found) =>
            Effect.sync(() => {
              // A follow-up with another agent switches the child; a model asked, or the new agent's, wins.
              const switched = found.agent !== agent.id
              found.agent = agent.id
              found.named = true
              found.model = Option.orElse(Option.orElse(override, () => Option.filter(Option.fromNullishOr(agent.model), () => switched)), () => found.model)
              return found
            }),
        })
        child.job = Option.some({ parentID: parent.id, agent: agent.name, description: input.description })
        // The call names its child before the child is prompted, as the fork's does: a plugin's progress hook hears it first.
        yield* context.progress({ sessionID: child.id, status: "running" })
        let text = input.prompt
        if (Option.isNone(existing)) text = `${SPAWNED}\n${input.prompt}`
        yield* admit(child, { id: mint("msg_"), type: "prompt", text, resume: true })
        const output = { sessionID: child.id, status: "running" as const, output: backgroundText(child.id) }
        return { output, content: output.output, metadata: { sessionID: child.id, status: "running" } }
      }),
  }

  /** A model the subagent call names: one the catalog offers, its variant one the model has. */
  const resolveModel = (input: string) =>
    Effect.gen(function* () {
      const ref = yield* Effect.fromOption(refOf(input)).pipe(
        Effect.mapError(() => toolError(`Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`)),
      )
      const found = models.find((entry) => entry.providerID === ref.providerID && entry.id === ref.id)
      if (found === void 0) return yield* toolError(`Model "${ref.providerID}/${ref.id}" is not available. Use the models tool to see what is available.`)
      const variants = found.variants ?? []
      if (ref.variant !== void 0 && !variants.some((variant) => variant.id === ref.variant))
        return yield* toolError(`Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}".`)
      return Option.some(ref)
    })

  /** A compaction: the held summary, else a `compaction` request (its hook may add messages, `attempt`); then its completed message. */
  const compaction = (session: Session, item: Extract<InboxItem, { type: "compaction" }>): Effect.Effect<void> =>
    Effect.gen(function* () {
      let reason: Reason = "manual"
      if (options.compactionReason !== false) reason = Option.getOrElse(item.reason, (): Reason => "manual")
      // As the fork's runner and compaction publish them (session-event.ts `Compaction.Started`, `Compaction.Ended`).
      yield* publish({ type: "session.compaction.started", data: { sessionID: session.id, reason, inputID: item.id } })
      const held = session.held
      session.held = Option.none()
      session.keepID = Option.none()
      // The model the compaction runs under: the hook's event names it (`trigger.context.model.ref`).
      const under = modelOf(session)
      let summary = ""
      let failed = false
      if (Option.isSome(held)) {
        summary = held.value
        record("held-summary-used", { sessionID: session.id })
      } else {
        const asked = yield* request(session, "compaction", "summarize the conversation above")
        summary = textOf(asked.reply)
        failed = asked.failed
      }
      // A compaction whose request failed, or one the test made fail (`failNextCompaction`): its summary is dropped
      // and it stays in the transcript as failed, as the fork's `publish` records `Compaction.Failed` and its
      // message-updater keeps the message; no completed compaction, no hook.
      if (failing.delete(session.id) || failed) {
        session.messages.push({ type: "compaction", id: item.id, created: runtime.now(), status: "failed", summary: "", reason })
        record("compaction-failed", { sessionID: session.id })
        return yield* publish({ type: "session.compaction.failed", data: { sessionID: session.id, reason, inputID: item.id } })
      }
      const recent = Option.getOrElse(Option.map(Option.fromUndefinedOr(options.compactionTail), (keep) => recentOf(contextOf(session), keep, session.keepID)), () => "")
      session.messages.push({ type: "compaction", id: item.id, created: runtime.now(), status: "completed", summary, recent, reason })
      record("compacted", { sessionID: session.id })
      yield* publish({ type: "session.compaction.ended", data: { sessionID: session.id, reason, text: summary } })
      // Awaited after the compaction is recorded and before the next request is built, from the session as the hooks
      // left it (the fork's compaction.ts `ended`): a model switched there serves the next request.
      const ended: CompactionEndedInput = { sessionID: session.id, agent: requestAgent(session), reason, model: under }
      yield* runHooks("experimental.compaction.ended", session, ended)
    })

  /** Takes the inbox up to its first compaction into the conversation, each one delivered. */
  const deliver = (session: Session, starts: boolean) =>
    Effect.gen(function* () {
      const compaction = session.inbox.findIndex((item) => item.type === "compaction")
      let count = session.inbox.length
      if (compaction !== -1) count = compaction
      const { taken, dropped } = boundaryOf(session.inbox.slice(0, count), Option.isNone(session.parentID), starts)
      const gone = new Set([...taken, ...dropped])
      session.inbox.splice(0, count, ...session.inbox.slice(0, count).filter((item) => !gone.has(item)))
      for (const item of dropped) yield* publish({ type: "session.inbox.cancelled", data: { sessionID: session.id, inboxID: item.id } })
      for (const item of taken) {
        if (item.type === "prompt") session.messages.push({ type: "user", id: item.id, created: runtime.now(), text: item.text })
        if (item.type === "synthetic")
          session.messages.push({
            type: "synthetic",
            id: item.id,
            created: runtime.now(),
            text: item.text,
            description: item.description,
            metadata: item.metadata,
          })
        yield* publish({ type: "session.inbox.delivered", data: { sessionID: session.id, inboxID: item.id } })
      }
      return taken.length
    })

  /** The title, asked once for a root session as its first execution starts, on a fiber of its own. */
  const title = (session: Session) => {
    if (Option.isSome(session.title) || Option.isSome(session.parentID)) return
    session.title = Option.some("")
    spawn(
      request(session, "title").pipe(
        Effect.map(({ reply }) => {
          session.title = Option.some(textOf(reply))
          touch(session)
        }),
      ),
    )
  }

  /** A tool's durable terminal state and its then-visible event. */
  const commitTool = (session: Session, messageID: string, used: ToolCall, answer: Answer, failureType = "unknown") =>
    Effect.gen(function* () {
      session.messages.push({
        type: "tool",
        id: mint("msg_"),
        created: runtime.now(),
        assistantMessageID: messageID,
        callID: used.id,
        name: used.name,
        output: answer.output,
        error: answer.error,
        errorType: failureType,
        metadata: answer.metadata,
      })
      // Like the fork's bus/projector: subscribers see the already-committed part when the terminal event arrives.
      const ended = { sessionID: session.id, assistantMessageID: messageID, id: used.id, executed: false }
      if (answer.error) yield* publish({ type: "session.tool.failed", data: { ...ended, error: { type: failureType, message: answer.output } } })
      else yield* publish({ type: "session.tool.success", data: { ...ended, content: [{ type: "text", text: answer.output }] } })
    }).pipe(Effect.uninterruptible)

  /** One step: a primary request, its assistant message, and its tool call's answer; whether the turn goes on, or it failed. */
  const step = (session: Session) =>
    Effect.gen(function* () {
      title(session)
      session.held = Option.none()
      touch(session)
      // The step's assistant message is named as it starts (the fork's Step.Started), its model the request's.
      const messageID = mint("msg_")
      const ref = requestModel(session)
      yield* publish({
        type: "session.step.started",
        data: {
          sessionID: session.id,
          assistantMessageID: messageID,
          agent: requestAgent(session),
          model: { providerID: ref.providerID, id: ref.id, ...Option.match(Option.fromNullishOr(ref.variant), { onNone: () => ({}), onSome: (variant) => ({ variant }) }) },
          started: runtime.now(),
        },
      })
      // An HTTP hook that died ends the execution failed, past the retry policy, its message the session's error (the
      // fork's `toSessionError` of the squashed cause: `unknown`).
      const answered = yield* primary(session).pipe(
        Effect.catchDefect((defect) => {
          if (!(defect instanceof HookDied)) return Effect.die(defect)
          return Effect.succeed(Result.fail<Http.Failure>({ tag: "Unknown", status: 0, message: defect.message, retryable: false, retryAfterMs: 0 }))
        }),
      )
      // A step's end bumps the session's update time, failed or not (the projector's Step.Ended and Step.Failed).
      touch(session)
      if (Result.isFailure(answered)) {
        const failure = answered.failure
        session.messages.push({ type: "error", id: messageID, created: runtime.now(), tag: failure.tag, message: failure.message })
        record("step-failed", { sessionID: session.id, tag: failure.tag })
        yield* publish({ type: "session.step.failed", data: { sessionID: session.id, assistantMessageID: messageID, error: { type: failure.tag, message: failure.message } } })
        return "failed" as const
      }
      const { reply, startedAt } = answered.success
      const usage = reply.usage ?? USAGE
      const used = callOf(reply)
      session.messages.push({
        type: "assistant",
        id: messageID,
        created: startedAt,
        text: textOf(reply),
        call: used,
        tokens: { input: usage.input, cache: { read: usage.read, write: usage.write } },
        model: { providerID: requestModel(session).providerID, id: requestModel(session).id },
        agent: requestAgent(session),
      })
      // What the step's stream published, all at the reply's end here: the world has no moment inside a stream.
      const part = { sessionID: session.id, assistantMessageID: messageID }
      if (reply.items.length > 0) yield* publish({ type: "session.step.first-token", data: part })
      if (reply.items.some((item) => item.type === "reasoningDelta")) yield* publish({ type: "session.reasoning.started", data: { ...part, ordinal: 0 } })
      if (textOf(reply) !== "") yield* publish({ type: "session.text.started", data: { ...part, ordinal: 0 } })
      for (const call of Option.toArray(used)) yield* publish({ type: "session.tool.called", data: { ...part, id: call.id, input: call.input, executed: false } })
      const answers = Option.match(used, {
        onNone: () => Effect.succeedNone,
        onSome: (call) =>
          Effect.uninterruptibleMask((restore) =>
            restore(runTool(session, messageID, call)).pipe(
              Effect.onInterrupt(() => commitTool(session, messageID, call, { output: "Tool execution interrupted", error: true, metadata: {} }, "aborted")),
              Effect.tap((answer) => commitTool(session, messageID, call, answer)),
              Effect.asSome,
            ),
          ),
      })
      const answer = yield* answers
      // The step's end: its finish, its tokens (the reply's usage; no output or reasoning counted) and no cost.
      yield* publish({
        type: "session.step.ended",
        data: {
          sessionID: session.id,
          assistantMessageID: messageID,
          finish: Option.match(used, { onNone: () => "stop", onSome: () => "tool-calls" }),
          cost: 0,
          tokens: { input: usage.input, output: 0, reasoning: 0, cache: { read: usage.read, write: usage.write } },
        },
      })
      // A result marked `turnEnds` ends the turn as an answer in text does: no request reads it (the fork's TURN_ENDS).
      return Option.match(Option.filter(answer, (each) => each.metadata[TURN_ENDS] !== true), { onNone: () => "answered" as const, onSome: () => "called" as const })
    })

  /** The turn: compactions and steps until a step answers with text; whether it did model work (not only control work), or a step failed. */
  const turn = (session: Session) =>
    Effect.gen(function* () {
      for (let stepped: "control" | "model" = "control"; ;) {
        // A steered compaction goes ahead of every steered prompt waiting before it, so their text stays verbatim
        // after the checkpoint (the fork's inbox.ts `plan`); every item here is steered.
        const queued = session.inbox.findIndex((item) => item.type === "compaction")
        const first = session.inbox[queued]
        if (first?.type === "compaction") {
          session.inbox.splice(queued, 1)
          yield* publish({ type: "session.inbox.delivered", data: { sessionID: session.id, inboxID: first.id } })
          yield* compaction(session, first)
          if (!session.inbox.some((item) => item.resume)) return stepped
          continue
        }
        // Before a step, a prompt past the ceiling of the agent's window compacts first (automatic compaction).
        if ((stepped === "model" || session.inbox.length > 0) && overWindow(session))
          yield* compaction(session, { id: mint("msg_"), type: "compaction", reason: Option.some("auto"), resume: true })
        // As the fork's runner/llm.ts `recordStep`: before each step's delivery, so what a hook admits is this step's.
        if (stepped === "model" || waits(session)) yield* runHooks("experimental.step", session, { sessionID: session.id, first: stepped === "control", messages: [] })
        const taken = yield* deliver(session, stepped === "control")
        if (taken === 0 && stepped === "control") return stepped
        stepped = "model"
        const outcome = yield* step(session)
        if (outcome === "failed") return outcome
        if (outcome === "answered") return stepped
      }
    })

  /**
   * The execution of a session: its turn; then, after model work (not after control work such as a compaction),
   * `experimental.idle` with the background still running, and the same execution goes on with what the hooks
   * admitted; then idle, and a new execution when resumable work came meanwhile.
   */
  const execute = (session: Session): Effect.Effect<void> =>
    Effect.gen(function* () {
      session.running = true
      session.busy = Option.some(runtime.now())
      const from = session.messages.length
      yield* publish({ type: "session.execution.started", data: { sessionID: session.id } })
      // An execution here always starts on input (`wake` starts one only for resumable inbox work): the hooks run
      // once, awaited, before any delivery or request (the fork's runner/llm.ts `drain`). A continuation of this
      // execution after `experimental.idle` runs none.
      yield* runHooks("experimental.wake", session, { sessionID: session.id })
      let ended: "control" | "model" | "failed" = yield* turn(session)
      while (ended === "model") {
        yield* runHooks("experimental.idle", session, { sessionID: session.id, background: backgroundOf(session) })
        if (!waits(session)) break
        ended = yield* turn(session)
      }
      session.idle = Option.some(runtime.now())
      session.running = false
      // A failed step ends the execution failed: `experimental.idle` does not run after a failure.
      if (ended === "failed") yield* publish({ type: "session.execution.failed", data: { sessionID: session.id } })
      else yield* publish({ type: "session.execution.succeeded", data: { sessionID: session.id } })
      yield* report(session, Subagents.endedOf(session.messages.slice(told.get(session.id) ?? 0), session.messages.slice(from), ended === "failed"))
      precompute(session)
      // What came as a root's turn ended starts the next one, `resume` or not (the fork's run-coordinator.ts `ask`).
      if (ended === "model" && Option.isNone(session.parentID) && waits(session)) begin(session)
      else wake(session)
    })

  /** A subagent's period ended: its report goes to its parent, which it wakes (sim/subagents.ts). */
  const report = (session: Session, ended: Subagents.Ended) =>
    Effect.suspend(() => {
      const parent = Option.flatMap(session.job, (job) => Option.fromNullishOr(sessions.get(job.parentID)))
      const sent = Option.flatMap(Option.all({ job: session.job, parent }), ({ job }) => Subagents.reportOf({ id: session.id, ...job }, ended, session.shells))
      if (Option.isNone(parent) || Option.isNone(sent)) return Effect.void
      record("subagent-report", { sessionID: parent.value.id, childID: session.id, state: sent.value.metadata["state"] ?? "" })
      told.set(session.id, session.messages.length)
      return admit(parent.value, { id: mint("msg_"), type: "synthetic", ...sent.value, resume: true })
    })

  /** What still runs of a session's own as it goes idle: its background shells, then its running subagent children. */
  const backgroundOf = (session: Session): ReadonlyArray<Background> => [
    ...session.shells.map((shell): Background => ({ kind: "shell", sessionID: session.id, shellID: shell.id, command: shell.command })),
    ...[...sessions.values()].flatMap((child) =>
      Option.match(Option.filter(child.job, (job) => job.parentID === session.id && child.running), {
        onNone: (): ReadonlyArray<Background> => [],
        onSome: (job): ReadonlyArray<Background> => [{ kind: "subagent", sessionID: session.id, childSessionID: child.id, agent: job.agent, description: job.description }],
      }),
    ),
  ]

  /** Whether the session's prompt is past the ceiling of its window: the model's, narrowed to its agent's `compactionWindow`. */
  const overWindow = (session: Session) => {
    const context = contextOf(session)
    const anchor = context.findLastIndex((message) => message.type === "assistant")
    const last = context[anchor]
    if (last?.type !== "assistant") return false
    const observedTokens = last.tokens.input + last.tokens.cache.read + last.tokens.cache.write
    const estimated = context.slice(anchor + 1).reduce((sum, message) => sum + Math.ceil(renderOf(message).length / 4), 0)
    const used = modelOf(session)
    const limit = models.find((entry) => entry.providerID === used.providerID && entry.id === used.id)?.limit
    let window = Math.min(limit?.input ?? Number.POSITIVE_INFINITY, limit?.context ?? Number.POSITIVE_INFINITY)
    const own = agentFor(session).request.settings["compactionWindow"]
    if (Predicate.isNumber(own) && Number.isInteger(own) && own > 0 && own < window) window = own
    return Number.isFinite(window) && observedTokens + estimated > ceilingOf(window)
  }

  /** Background compaction: a summary written ahead for a session idle near its window's ceiling. */
  const precompute = (session: Session) => {
    const window = options.backgroundCompaction
    // The context since the newest compaction: a compacted session has no prompt to summarize ahead.
    const last = contextOf(session).findLast((message) => message.type === "assistant")
    if (window === void 0 || last?.type !== "assistant" || Option.isSome(session.held)) return
    const prompt = last.tokens.input + last.tokens.cache.read + last.tokens.cache.write
    if (prompt < window.trigger || prompt >= window.ceiling) return
    spawn(
      request(session, "compaction", "summarize the conversation above").pipe(
        Effect.map(({ reply }) => {
          if (!session.running) session.held = Option.some(textOf(reply))
          record("held-summary", { sessionID: session.id })
        }),
      ),
    )
  }

  /** Starts an execution for an idle session with resumable work waiting, while the host is up. */
  const wake = (session: Session) => {
    if (!state.up || session.running || !sessions.has(session.id)) return
    if (!session.inbox.some((item) => item.resume)) return
    begin(session)
  }

  /** Starts an execution of a session that runs none, while the host is up. */
  const begin = (session: Session) => {
    if (!state.up || session.running || !sessions.has(session.id)) return
    session.running = true
    const fiber = spawn(execute(session))
    executions.set(session.id, fiber)
    fiber.addObserver(() => {
      if (executions.get(session.id) === fiber) executions.delete(session.id)
    })
  }

  /** An inbox admission: the first of an id wins; each publishes `session.inbox.enqueued`; a resumable one wakes the session. */
  const admit = (session: Session, item: InboxItem) =>
    Effect.gen(function* () {
      if (session.admitted.has(item.id)) return record("admission-repeated", { sessionID: session.id, id: item.id })
      session.admitted.add(item.id)
      touch(session)
      session.inbox.push(item)
      record("admitted", { sessionID: session.id, id: item.id, type: item.type, resume: item.resume, text: inboxText(item) })
      yield* publish({ type: "session.inbox.enqueued", data: { sessionID: session.id, inboxID: item.id, item: itemOf(item) } })
      if (item.resume) wake(session)
    })

  const sessionOr = (sessionID: string): Effect.Effect<Session, SessionNotFound> => {
    const session = sessions.get(sessionID)
    if (session === void 0) return Effect.fail(new SessionNotFound({ sessionID, message: `Session not found: ${sessionID}` }))
    return Effect.succeed(session)
  }

  /** A compaction asked for: the pending one's id when one waits, else a new one admitted. */
  const compact = (session: Session, reason: Option.Option<Reason>) => {
    const pending = session.inbox.find((item) => item.type === "compaction")
    if (pending !== void 0) return Effect.succeed({ id: pending.id })
    const id = mint("msg_")
    return admit(session, { id, type: "compaction", reason, resume: true }).pipe(Effect.as({ id }))
  }

  /**
   * The session's model selected (packages/core/src/session/session.ts `switchModel`): the same model at the same
   * variant changes nothing; another publishes `session.model.selected` with the one before, the transcript records
   * a `model-switched` message, and the next request goes to it. The catalog is not checked.
   */
  const switchModel = (session: Session, ref: ModelRef) =>
    Effect.suspend(() => {
      const previous = modelOf(session)
      const next = { ...ref, variant: ref.variant ?? "default" }
      if (previous.providerID === next.providerID && previous.id === next.id && (previous.variant ?? "default") === next.variant) return Effect.void
      session.model = Option.some(next)
      session.messages.push({ type: "model-switched", id: mint("msg_"), created: runtime.now(), model: next, previous })
      touch(session)
      record("model-selected", { sessionID: session.id, model: next, previous })
      return publish({ type: "session.model.selected", data: { sessionID: session.id, model: next, previous: { ...previous } } })
    })

  /**
   * The session's agent selected (packages/core/src/session/session.ts `switchAgent`): the agent it runs as already
   * changes nothing; another publishes `session.agent.selected` with the one before, `session.get` names it from then
   * on, and the next request runs as it. Its model stays. The catalog is not checked.
   */
  const switchAgent = (session: Session, agent: string) =>
    Effect.suspend(() => {
      const previous = requestAgent(session)
      if (previous === agent) return Effect.void
      const data = Option.match(Option.liftPredicate(session.agent, () => session.named), {
        onNone: () => ({ sessionID: session.id, agent }),
        onSome: (stored) => ({ sessionID: session.id, agent, previous: stored }),
      })
      session.agent = agent
      session.named = true
      touch(session)
      record("agent-selected", { sessionID: session.id, agent, previous })
      return publish({ type: "session.agent.selected", data })
    })

  /** The session's next compaction fails after its request (a world fault). */
  const failNextCompaction = (session: Session) =>
    Effect.sync(() => {
      failing.add(session.id)
      record("compaction-fault", { sessionID: session.id })
    })

  /** The model loses its configured cache lifetime (a world change): its provider's default, if any, stands. */
  const forgetLifetime = (ref: { readonly providerID: string; readonly id: string }) =>
    Effect.sync(() => {
      const at = models.findIndex((entry) => entry.providerID === ref.providerID && entry.id === ref.id)
      const entry = models[at]
      if (entry === void 0) return
      const { cache: _cache, ...settings } = entry.settings ?? {}
      models[at] = { ...entry, settings }
      record("lifetime-forgotten", { providerID: ref.providerID, id: ref.id })
    })

  const createSession = (input: {
    readonly id?: string
    readonly directory: string
    readonly parentID?: string
    readonly title?: string
    readonly metadata?: JsonObject
    readonly agent?: string
    readonly model?: ModelRef
  }) =>
    Effect.gen(function* () {
      const existing = sessions.get(input.id ?? "")
      if (existing !== void 0) return existing
      const session: Session = {
        id: input.id ?? mint("ses_"),
        parentID: Option.fromNullishOr(input.parentID),
        agent: input.agent ?? "build",
        named: input.agent !== void 0,
        // A model selected with no variant is named at its `default`, as the fork's session store records it.
        model: Option.map(Option.fromNullishOr(input.model), (ref) => ({ ...ref, variant: ref.variant ?? "default" })),
        // A child reports each completed round to its parent, however it was made (the fork's session.create).
        job: Option.map(Option.fromNullishOr(input.parentID), (parentID) => ({ parentID, agent: input.agent ?? "subagent", description: input.title ?? "Subagent" })),
        title: Option.fromNullishOr(input.title),
        directory: input.directory,
        metadata: { ...input.metadata },
        busy: Option.none(),
        idle: Option.none(),
        updated: runtime.now(),
        messages: [],
        inbox: [],
        admitted: new Set(),
        running: false,
        held: Option.none(),
        keepID: Option.none(),
        shells: [],
      }
      sessions.set(session.id, session)
      record("session-created", { sessionID: session.id, directory: session.directory, parentID: Option.getOrElse(session.parentID, () => "") })
      yield* publish({ type: "session.created", data: { sessionID: session.id } })
      return session
    })

  /**
   * Whether anyone waits on the session, as `session.awaited` answers it, by the rows the fork's restart goes by
   * (packages/core/src/session/execution/restart-wake.ts `owesReport`): a subagent owes a report while it runs, until
   * its first one, and again once a task came after its last.
   */
  const awaitedOf = (session: Session) => {
    const reported = Option.fromUndefinedOr(told.get(session.id))
    const owing = session.running || !Option.exists(reported, (at) => !session.messages.slice(at).some((message) => message.type === "user"))
    const owner = Match.value({ root: Option.isNone(session.parentID), owing }).pipe(
      Match.when({ root: true }, () => "root" as const),
      Match.when({ owing: true }, () => "owing" as const),
      Match.orElse(() => "reported" as const),
    )
    const asked = Option.fromUndefinedOr(session.messages.findLast((message) => message.type === "user"))
    return { owner, claimed: session.running, ...Option.match(asked, { onNone: () => ({}), onSome: ({ created }) => ({ askedAt: created }) }) }
  }

  /** The session as `session.get` answers it. */
  const infoOf = (session: Session) => {
    const time: SessionTime = { updated: DateTime.makeUnsafe(session.updated) }
    if (Option.isSome(session.busy)) time.busy = DateTime.makeUnsafe(session.busy.value)
    if (Option.isSome(session.idle)) time.idle = DateTime.makeUnsafe(session.idle.value)
    for (const at of Option.toArray(Option.fromUndefinedOr(archived.get(session.id)))) time.archived = DateTime.makeUnsafe(at)
    const info: SessionInfo = {
      id: session.id,
      projectID: Option.match(Option.fromNullishOr(options.projects), { onNone: () => GLOBAL_PROJECT, onSome: (projects) => projects(session.directory) }),
      location: { directory: session.directory },
      metadata: { ...session.metadata },
      time,
    }
    if (session.named) info.agent = session.agent
    if (Option.isSome(session.model)) info.model = { ...session.model.value }
    if (Option.isSome(session.parentID)) info.parentID = session.parentID.value
    if (Option.isSome(session.title)) info.title = session.title.value
    return info
  }

  /**
   * A session's messages as the fork's `session.context` returns them (session-message.ts `Info`): an assistant
   * message holds its text as a text part and
   * its call as a tool part (`AssistantTool`) whose state is the call's end once its result was recorded (`completed`,
   * or `error`), else `running`; the result is no message of its own. A failed step is its assistant message with the
   * error; a failed compaction carries its error and no summary.
   */
  const viewsOf = (session: Session, messages: ReadonlyArray<Message>) => {
    const results = new Map<string, Extract<Message, { readonly type: "tool" }>>()
    for (const message of messages) if (message.type === "tool") results.set(message.assistantMessageID, message)
    const time = (at: number) => ({ created: DateTime.makeUnsafe(at) })
    const model = (ref: ModelRef) => ({ id: ref.id, providerID: ref.providerID, ...Option.match(Option.fromUndefinedOr(ref.variant), { onNone: () => ({}), onSome: (variant) => ({ variant }) }) })
    return messages.flatMap((message): ReadonlyArray<object> => {
      switch (message.type) {
        case "tool":
          return []
        case "user":
          return [{ type: "user", id: message.id, text: message.text, time: time(message.created) }]
        case "synthetic":
          return [{ type: "synthetic", id: message.id, text: message.text, description: message.description, metadata: message.metadata, time: time(message.created) }]
        case "compaction":
          if (message.status === "failed")
            return [{ type: "compaction", id: message.id, status: "failed", reason: message.reason, error: { type: "compaction.failed", message: "Compaction failed" }, time: time(message.created) }]
          return [{ type: "compaction", id: message.id, status: "completed", reason: message.reason, summary: message.summary, time: time(message.created) }]
        case "model-switched":
          return [{ type: "model-switched", id: message.id, model: model(message.model), previous: model(message.previous), time: time(message.created) }]
        case "error":
          return [{ type: "assistant", id: message.id, agent: requestAgent(session), model: model(requestModel(session)), content: [], error: { type: message.tag, message: message.message }, time: time(message.created) }]
        case "assistant": {
          const text = Arr.filter([{ type: "text", text: message.text }], (part) => part.text.trim() !== "")
          const calls = Option.toArray(message.call).map((used) => {
            const input = Option.getOrElse(Option.liftPredicate(used.input, (value) => Predicate.isObject(value) && !Array.isArray(value)), () => ({}))
            const end = Option.fromUndefinedOr(results.get(message.id))
            const ran = DateTime.makeUnsafe(message.created)
            return Option.match(end, {
              onNone: () => ({ type: "tool", id: used.id, name: used.name, state: { status: "running", input, metadata: {} }, time: { created: ran, ran } }),
              onSome: ({ error, output, created, errorType, metadata }) => ({
                type: "tool",
                id: used.id,
                name: used.name,
                executed: false,
                state: Match.value(error).pipe(
                  Match.when(true, () => ({ status: "error", input, error: { type: errorType, message: output } })),
                  Match.orElse(() => ({ status: "completed", input, content: [{ type: "text", text: output }], metadata })),
                ),
                time: { created: ran, ran, completed: DateTime.makeUnsafe(created) },
              }),
            })
          })
          return [
            {
              type: "assistant",
              id: message.id,
              agent: message.agent,
              model: model(message.model),
              content: [...text, ...calls],
              tokens: { input: message.tokens.input, output: 0, reasoning: 0, cache: { read: message.tokens.cache.read, write: message.tokens.cache.write } },
              time: time(message.created),
            },
          ]
        }
      }
    })
  }

  /** The catalog's providers: one per provider the models name. */
  const providers = () =>
    [...new Set([...models.map((entry) => entry.providerID), ...[...activations].flatMap(([id, activation]) => Arr.filter([id], () => activation === "enabled"))])].map(
      (id) => ({ id }),
    )

  /**
   * Calls an RPC method across the wire: JSON in, JSON out. A handler that dies fails the call (`rpc.internal`), as
   * the fork's RPC turns a handler's defect into a failure; a fault the world set on the method (`rpcFaults`) makes
   * its handler die or never answer.
   */
  const callRpc = (id: string, method: string, input: Schema.Json, directory?: string) =>
    Effect.suspend(() => {
      record("rpc-call", { id, method })
      const entries = rpcs.get(id)
      const handler = (entries?.findLast((entry) => entry.directory === directory) ?? entries?.at(-1))?.methods[method]
      if (handler === void 0) return Effect.fail(new RpcNotFound({ message: `no RPC ${id}.${method}` }))
      const key = `${id}.${method}`
      const script = Option.fromUndefinedOr(rpcFaults.get(key))
      const call = (rpcCalls.get(key) ?? 0) + 1
      if (Option.isSome(script)) rpcCalls.set(key, call)
      const picked = Option.flatMap(script, (faultOf) => Option.liftPredicate(faultOf(call), (fault): fault is RpcFault => fault !== "none"))
      const answered = Option.match(picked, {
        onNone: () => handler(plain(input)),
        onSome: (kind) => faulted(kind, Effect.suspend(() => handler(plain(input)))),
      })
      return answered.pipe(
        Effect.map(plain),
        Effect.catchDefect(() => Effect.fail(new RpcInternal({ message: `the handler of ${id}.${method} failed` }))),
      )
    })

  /**
   * A session moved to another directory (packages/core/src/session/move.ts): an idle one moves at once, its location
   * the new one, with no turn, and `session.moved` published; from then on its requests, tools and hooks are that
   * location's copies'. A running one moves at its next step's boundary in the fork, which the world does not model.
   */
  const move = (session: Session, directory: string) =>
    Effect.suspend(() => {
      if (session.running) {
        unmodelled.push(`session.move of the running session ${session.id}`)
        return Effect.void
      }
      record("moved", { sessionID: session.id, from: session.directory, directory })
      const from = session.directory
      session.directory = directory
      touch(session)
      return publish({ type: "session.moved", data: { sessionID: session.id, location: { directory } } }, void 0, from)
    })

  /**
   * A client commits a history-only revert of an idle session with no queued input. The fork's
   * session/revert.ts publishes the boundary; session/projector.ts removes it and everything after it
   * before a subscriber can read the context. Staging, file restoration and inbox rewind are not modelled.
   */
  const revert = (session: Session, to: string) =>
    Effect.suspend(() => {
      const boundary = session.messages.findIndex((message) => message.type !== "tool" && message.id === to)
      if (session.running || session.inbox.length > 0 || boundary < 0) {
        unmodelled.push(`session.revert of ${session.id} needs an idle session, an empty inbox and a visible boundary (${to})`)
        return Effect.void
      }
      session.messages.splice(boundary)
      touch(session)
      return publish({ type: "session.revert.committed", data: { sessionID: session.id, to } })
    })

  /** Inbox item `inboxID` ends undelivered (`session.inbox.cancelled`); an item already taken is not in the inbox. */
  const cancel = (session: Session, inboxID: string) =>
    Effect.suspend(() => {
      const at = session.inbox.findIndex((item) => item.id === inboxID)
      if (at === -1) return Effect.sync(() => record("cancel-missed", { sessionID: session.id, id: inboxID }))
      session.inbox.splice(at, 1)
      touch(session)
      record("cancelled", { sessionID: session.id, id: inboxID })
      return publish({ type: "session.inbox.cancelled", data: { sessionID: session.id, inboxID } })
    })

  /**
   * Waiting item `inboxID`'s delivery changed by a client (the fork's inbox.ts `steer` and `queue`): published once as
   * `session.inbox.delivery.changed`, its place in the inbox kept; steered, it wakes the session, `resume` or not. The
   * fork refuses an item not waiting, or one already delivered so: here nothing changes.
   */
  const changeDelivery = (session: Session, inboxID: string, delivery: Delivery) =>
    Effect.gen(function* () {
      const at = session.inbox.findIndex((item) => item.id === inboxID)
      const item = session.inbox[at]
      if (item?.type === "compaction") return yield* Effect.die(new Error("the world does not model a compaction's delivery changed"))
      if (item === void 0 || (item.delivery ?? "steer") === delivery) return record("delivery-unchanged", { sessionID: session.id, id: inboxID })
      session.inbox[at] = { ...item, delivery }
      touch(session)
      record("delivery-changed", { sessionID: session.id, id: inboxID, delivery })
      yield* publish({ type: "session.inbox.delivery.changed", data: { sessionID: session.id, inboxID, delivery } })
      if (delivery === "steer") begin(session)
    })

  /** Over once no execution of the session runs, one that starts as another ends included (`session.wait`). */
  const settled = (session: Session): Effect.Effect<void> =>
    Effect.suspend(() =>
      Option.match(Option.fromUndefinedOr(executions.get(session.id)), {
        onNone: () => Effect.void,
        onSome: (execution) => Effect.andThen(Fiber.await(execution), settled(session)),
      }),
    )

  /** Interrupts the live execution as the user's; whether one was live. */
  const interrupt = (session: Session) =>
    Effect.gen(function* () {
      const execution = Option.filter(Option.fromUndefinedOr(executions.get(session.id)), () => session.running)
      if (Option.isNone(execution)) return false
      yield* Fiber.interrupt(execution.value)
      session.running = false
      session.idle = Option.some(runtime.now())
      yield* publish({ type: "session.execution.interrupted", data: { sessionID: session.id, reason: "user" } })
      yield* report(session, Option.some({ status: "cancelled", body: Subagents.CANCELLED }))
      return true
    })

  /** `Plugin.Context.session.generate`: one request on the session's conversation, which keeps nothing of it. */
  const generate = (session: Session, prompt: string) =>
    Effect.gen(function* () {
      const { reply, failed } = yield* request(session, "generate", prompt)
      if (failed) return yield* toolError("sim: the generate request failed")
      const { input, read, write } = reply.usage ?? USAGE
      return { text: textOf(reply), cost: 0, tokens: { input, output: 0, reasoning: 0, cache: { read, write } } }
    })

  /**
   * `Plugin.Context.session.stop`: interrupt the live execution and cancel input it did not take. A running subagent
   * reports cancelled to its parent once, as the fork's stop does (packages/core/src/session/execution/subagent-report.ts
   * `resolveBody`: an interrupted period reports status cancelled, body "Subagent cancelled"); an idle one, or a root,
   * reports nothing.
   */
  const stopSession = (session: Session) =>
    Effect.gen(function* () {
      const interrupted = yield* interrupt(session)
      yield* Effect.forEach([...session.inbox], ({ id }) => cancel(session, id), { discard: true })
      return { interrupted }
    })

  /** The owner takes the newest queued prompt back into the composer (the TUI's take-back: `session.inbox.cancel`). */
  const takeBack = (session: Session) =>
    Option.match(Option.fromUndefinedOr(session.inbox.findLast((item) => item.type === "prompt")), {
      onNone: () => Effect.void,
      onSome: (item) => cancel(session, item.id),
    })

  /**
   * The queued prompts delivered as one (packages/core/src/session/inbox.ts, `experimental.queue.deliver` with a take
   * of 2 or more, as the escape plugin answers): one prompt of their texts joined by a newline is enqueued, then each
   * original is cancelled. Fewer than two queued prompts merge into nothing.
   */
  const merge = (session: Session) =>
    Effect.gen(function* () {
      const queued = session.inbox.filter((item) => item.type === "prompt")
      if (queued.length < 2) return
      yield* admit(session, { id: mint("msg_"), type: "prompt", text: queued.map((item) => item.text).join("\n"), resume: true })
      for (const item of queued) yield* cancel(session, item.id)
    })

  // ── Automations (packages/core/src/automation.ts and automation/code.ts at the pin) ──
  //
  // The store a plugin reaches as `ctx.experimental.automation` (create, list, delete; no run-now on the plugin API),
  // the scheduler's tick and a Code Mode run of a code row, as the pin's source does them; held to it by
  // host-laws.ts `LAW.automation`. Code rows only: a prompt or shell action, a wall-clock time in a zone, a cron or
  // an event trigger, and `expires` are refused by the context's parse.
  // - create: a code action needs its session; `at` is "in <duration>" or an instant with an offset, never in the
  //   past; `every` runs first one period after the create and may not be under 15 s for code; each tool the
  //   program names must be a Code Mode tool of the session's location ("Unknown Code Mode tool: <name>").
  // - The loop ticks at its start, takes every active row due at or before that instant (`next_due_at` order, at most
  //   four at once, each read again before it runs), then sleeps until the next due time, at most 30 s, or until a
  //   create rings it. It runs while the server does: the first create starts it, and so does each start.
  // - A run: the session gone pauses the row; a tool missing now skips the run; a program that throws, or runs past
  //   30 s, fails the run; either way the schedule advances (an `at` row is then done, an `every` row keeps its
  //   phase and skips the slots it missed). A finished run keeps the program's `state` and its logs as
  //   `lastOutput`, and `done: true` ends the row. A tool call carries `context.automation.id` and the message id
  //   `msg_<row>_<run>`.
  // - delete takes the row out at once; a run already going still finishes, its result written nowhere.
  const automations = new Map<string, AutomationRow>()
  const runningRows = new Set<string>()
  const automationState = { counter: 0, calls: 0, bell: Option.none<Deferred.Deferred<void>>(), loop: Option.none<Fiber.Fiber<void>>() }
  const invalid = (reason: string) => new AutomationInvalid({ reason, message: reason })

  const automationInfo = (row: AutomationRow): Automation.Info => {
    const info: Types.Mutable<Automation.Info> = {
      id: Automation.ID.make(row.id),
      name: row.name,
      projectID: ProjectID.make(GLOBAL_PROJECT),
      sessionID: SessionID.make(row.sessionID),
      directory: row.directory,
      trigger: row.trigger,
      tz: "UTC",
      action: row.action,
      status: row.status,
      runCount: row.runCount,
      time: { created: DateTime.makeUnsafe(row.created), updated: DateTime.makeUnsafe(row.updated) },
    }
    if (Option.isSome(row.nextDueAt)) info.nextDueAt = DateTime.makeUnsafe(row.nextDueAt.value)
    if (Option.isSome(row.lastRunAt)) info.lastRunAt = DateTime.makeUnsafe(row.lastRunAt.value)
    if (Option.isSome(row.lastOutcome)) info.lastOutcome = row.lastOutcome.value
    if (Option.isSome(row.lastOutput)) info.lastOutput = row.lastOutput.value
    if (runningRows.has(row.id)) info.running = true
    if (Option.isSome(row.state)) info.state = row.state.value
    return info
  }

  /** The tools a program names, as the pin's scan finds them: `tools.<name>` and `tools["<name>"]`. */
  const programTools = (code: string) =>
    Arr.dedupe([...code.matchAll(/\btools(?:\.([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\])/g)].flatMap((match) => Arr.filter([match[1], match[2]], Predicate.isString)))
  /** A tool a program may call: offered in the location by a plugin, and not kept out of Code Mode. */
  const codeModeTool = (directory: string, name: string) =>
    Option.filter(Option.flatten(Option.fromNullishOr(toolsOf(directory).get(name))), (tool) => tool.options?.codemode !== false)

  /** Rings the loop: a create wakes a sleeping scheduler at once. */
  const ring = Effect.suspend(() => Option.match(automationState.bell, { onNone: () => Effect.void, onSome: (bell) => Deferred.succeed(bell, void 0).pipe(Effect.asVoid) }))

  /** The first due time of a create's trigger, and the trigger as stored (a relative `at` fixed to an instant). */
  const firstDue = (trigger: AutomationCreate["trigger"], now: number): Effect.Effect<{ readonly trigger: AutomationCreate["trigger"]; readonly due: number }, AutomationInvalid> =>
    Match.value(trigger).pipe(
      Match.discriminatorsExhaustive("type")({
        every: (every) =>
          Option.match(Option.filter(durationMillis(every.every), (ms) => ms > 0), {
            onNone: () => Effect.fail(invalid(`Invalid duration: ${every.every}`)),
            onSome: (ms) => {
              if (ms < AUTOMATION.minCodeInterval) return Effect.fail(invalid("every must be at least 15 seconds"))
              return Effect.succeed({ trigger: every, due: now + ms })
            },
          }),
        at: (at) => {
          const relative = Option.fromNullishOr(/^in\s+(.+)$/i.exec(at.at.trim()))
          const instant = Option.match(relative, {
            onNone: () => Option.map(Option.filter(Option.some(at.at.trim()), (text) => /\d(?:z|[+-]\d{2}:?\d{2})$/i.test(text)).pipe(Option.flatMap(DateTime.make)), DateTime.toEpochMillis),
            onSome: (match) => Option.map(Option.filter(durationMillis(match[1] ?? ""), (ms) => ms > 0), (ms) => now + ms),
          })
          return Option.match(instant, {
            onNone: () => Effect.fail(invalid(`Invalid time: ${at.at}`)),
            onSome: (due) => {
              if (due <= now) return Effect.fail(invalid(`Time is in the past: ${at.at}`))
              const stored = Option.match(relative, { onNone: () => at, onSome: () => ({ ...at, at: DateTime.formatIso(DateTime.makeUnsafe(due)) }) })
              return Effect.succeed({ trigger: stored, due })
            },
          })
        },
      }),
    )

  const createAutomation = (input: AutomationCreate) =>
    Effect.gen(function* () {
      const sessionID = yield* Option.match(Option.fromUndefinedOr(input.sessionID), { onNone: () => Effect.fail(invalid("A code action needs a session")), onSome: Effect.succeed })
      const owner = yield* sessionOr(sessionID)
      const now = runtime.now()
      const first = yield* firstDue(input.trigger, now)
      const unknown = programTools(input.action.code).filter((name) => Option.isNone(codeModeTool(owner.directory, name)))
      if (Arr.isReadonlyArrayNonEmpty(unknown)) return yield* invalid(`Unknown Code Mode tool: ${unknown[0]}`)
      automationState.counter += 1
      const row: AutomationRow = {
        id: `aut_${automationState.counter.toString().padStart(6, "0")}`,
        name: input.name,
        sessionID: owner.id,
        directory: owner.directory,
        trigger: first.trigger,
        action: input.action,
        status: "active",
        nextDueAt: Option.some(first.due),
        runCount: 0,
        failures: 0,
        retryAt: Option.none(),
        lastRunAt: Option.none(),
        lastOutcome: Option.none(),
        lastOutput: Option.none(),
        state: Option.none(),
        created: now,
        updated: now,
      }
      automations.set(row.id, row)
      record("automation-created", { id: row.id, sessionID: row.sessionID, name: row.name, trigger: row.trigger, due: first.due - start })
      yield* ring
      ensureScheduler()
      return automationInfo(row)
    })

  const listAutomations = (input: AutomationList) =>
    Effect.gen(function* () {
      if (input.sessionID !== void 0) yield* sessionOr(input.sessionID)
      const of = (row: AutomationRow) => (input.sessionID === void 0 || row.sessionID === input.sessionID) && (input.directory === void 0 || row.directory === input.directory)
      return Arr.sort([...automations.values()].filter(of), byCreation).map(automationInfo)
    })

  const deleteAutomation = (automationID: string) =>
    Effect.suspend(() => {
      if (!automations.delete(automationID)) return Effect.fail(new AutomationNotFound({ message: `Automation not found: ${automationID}` }))
      record("automation-deleted", { id: automationID })
      return Effect.void
    })

  /** Writes a run's result onto the row, unless it was deleted or run again meanwhile, or is done (paused too, unless `evenIfPaused`). */
  const settleRow = (row: AutomationRow, values: Partial<AutomationRow>, evenIfPaused: boolean) => {
    const current = automations.get(row.id)
    if (current === void 0 || current.runCount !== row.runCount || current.status === "done") return
    if (!evenIfPaused && current.status !== "active") return
    automations.set(row.id, { ...current, ...values, updated: runtime.now() })
  }

  /** The schedule after a run that ended at `ended`: an `at` row is done; an `every` row keeps its phase, skipping missed slots. */
  const advanceRow = (row: AutomationRow, ended: number, done: boolean): Partial<AutomationRow> => {
    const finished: Partial<AutomationRow> = { status: "done", nextDueAt: Option.none() }
    if (done || row.trigger.type !== "every") return finished
    const every = Option.getOrElse(durationMillis(row.trigger.every), () => AUTOMATION.minCodeInterval)
    const due = Option.getOrElse(row.nextDueAt, () => ended)
    return { nextDueAt: Option.some(due + (Math.floor((ended - due) / every) + 1) * every) }
  }

  /** One Code Mode run of the row's program: the tools it names, `input` (and its fields as globals), its logs. */
  const runProgram = (owner: Session, row: AutomationRow, messageID: string, now: number) =>
    Effect.gen(function* () {
      const names = programTools(row.action.code)
      const missing = names.filter((name) => Option.isNone(codeModeTool(owner.directory, name)))
      if (Arr.isReadonlyArrayNonEmpty(missing)) return ProgramOutcome.Unavailable({ error: `${missing[0]} unavailable` })
      // Each tool call runs on the world's scheduler with its services: a host fiber a stop interrupts.
      const scheduler = yield* Scheduler.Scheduler
      const context = yield* Effect.context<never>()
      const logs: Array<string> = []
      const call = (name: string) => (input: Schema.Json) => {
        automationState.calls += 1
        const used: ToolCall = { id: `call_aut_${automationState.calls.toString().padStart(6, "0")}`, name, input }
        const answered = runTool(owner, messageID, used, Option.some(row.id)).pipe(
          Effect.flatMap((answer) => {
            if (answer.error) return Effect.fail(new ProgramToolFailed({ message: answer.output }))
            return Effect.succeed(answer.output)
          }),
        )
        return Effect.runPromiseWith(context)(answered, { scheduler, onFiberStart: (fiber) => void fibers.add(fiber) })
      }
      const tools = Object.fromEntries(names.map((name) => [name, call(name)]))
      // As the pin's: `state` starts null, `args` is null when the row has none.
      const args = Option.getOrNull(Option.fromUndefinedOr(row.action.args))
      const state = Option.getOrNull(row.state)
      const input = { state, now, runs: row.runCount, args }
      const logger = { log: (...parts: ReadonlyArray<Schema.Json>) => void logs.push(parts.map(logText).join(" ")) }
      const program = programOf(row.action.code)
      const ran = yield* Effect.tryPromise({ try: () => program(tools, input, state, now, row.runCount, args, logger), catch: (error) => String(error) }).pipe(
        Effect.timeoutOption(AUTOMATION.codeTimeout),
        Effect.result,
      )
      const output = Option.liftPredicate(logs.join("\n"), () => logs.length > 0)
      if (Result.isFailure(ran)) return ProgramOutcome.Failed({ error: ran.failure, output })
      if (Option.isNone(ran.success)) return ProgramOutcome.Failed({ error: `Timed out after ${AUTOMATION.codeTimeout}ms`, output })
      // A program that returns nothing answers null, as the pin's Code Mode sends it (packages/core/src/codemode/tool.ts).
      const decoded = Automation.decodeCodeResult(Option.getOrNull(Option.fromUndefinedOr(ran.success.value)))
      if (Result.isFailure(decoded)) return ProgramOutcome.Failed({ error: `An automation must return nothing or { state?, done?, send? }: ${String(decoded.failure)}`, output })
      return ProgramOutcome.Ran({ result: Option.getOrElse(Option.fromNullishOr(decoded.success), (): typeof Automation.CodeResult.Type => ({})), output })
    })

  /** Runs one due row, as the pin's `runDue` and `runAction` do for a code action. */
  const runRow = (row: AutomationRow, now: number) =>
    Effect.gen(function* () {
      const owner = sessions.get(row.sessionID)
      if (owner === void 0)
        return settleRow(row, { status: "paused", lastOutcome: Option.some("failed"), lastOutput: Option.some("The session that authorized this automation's tools no longer exists"), retryAt: Option.none() }, true)
      const run = row.runCount + 1
      const late = now - Option.getOrElse(row.nextDueAt, () => now) >= AUTOMATION.lateAfter
      const messageID = `msg_${row.id}_${run}`
      record("automation-run", { id: row.id, run })
      runningRows.add(row.id)
      const outcome = yield* runProgram(owner, row, messageID, now).pipe(Effect.ensuring(Effect.sync(() => void runningRows.delete(row.id))))
      const ended = runtime.now()
      if (outcome._tag === "Unavailable")
        return settleRow(row, { lastOutcome: Option.some("skipped"), lastOutput: Option.some(`skipped: ${outcome.error}`), retryAt: Option.none(), ...advanceRow(row, ended, false) }, false)
      if (outcome._tag === "Failed") {
        const said = Option.match(outcome.output, { onNone: () => outcome.error, onSome: (logs) => `${outcome.error}\n${logs}` })
        return settleRow(row, { failures: row.failures + 1, lastOutcome: Option.some("failed"), lastOutput: Option.some(said), retryAt: Option.none(), ...advanceRow(row, ended, false) }, false)
      }
      const result = outcome.result
      if (result.send !== void 0) {
        if (result.send.to !== void 0) unmodelled.push("ctx.experimental.automation: a send to a subagent")
        yield* admit(owner, { id: `${messageID}_send`, type: "prompt", text: result.send.prompt, resume: true })
      }
      const kept: Partial<AutomationRow> = {
        failures: 0,
        lastOutput: outcome.output,
        runCount: run,
        lastRunAt: Option.some(now),
        lastOutcome: Option.some(Match.value(late).pipe(Match.when(true, (): Automation.Outcome => "late"), Match.orElse((): Automation.Outcome => "fired"))),
        retryAt: Option.none(),
        ...advanceRow(row, ended, result.done === true),
      }
      return settleRow(row, Option.match(Option.fromUndefinedOr(result.state), { onNone: () => kept, onSome: (state) => ({ ...kept, state: Option.some(state) }) }), true)
    })

  /** Whether the row runs in a tick at `from`. */
  const eligible = (row: AutomationRow, from: number) =>
    row.status === "active" && Option.exists(row.nextDueAt, (at) => at <= from) && Option.match(row.retryAt, { onNone: () => true, onSome: (at) => at <= from })

  /** One tick at `from`: each row due then, in due order, at most four at once; each read again before it runs. */
  const tickAt = (from: number) => {
    const due = Arr.sort([...automations.values()].filter((row) => eligible(row, from)), byDue)
    return Effect.forEach(
      due,
      ({ id }) =>
        Effect.suspend(() => {
          const row = automations.get(id)
          if (row === void 0 || !eligible(row, from)) return Effect.void
          const now = runtime.now()
          return runRow(row, now).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
              return Effect.sync(() => settleRow(row, { lastOutcome: Option.some("failed"), lastOutput: Option.some(causeText(cause)), retryAt: Option.some(now + AUTOMATION.failedRetry) }, false))
            }),
          )
        }),
      { discard: true, concurrency: Math.min(due.length, AUTOMATION.tickConcurrency) },
    )
  }

  /** How long the loop sleeps after a tick at `from`: to the next due time, at most 30 s. */
  const nextWake = (from: number) => {
    const next = [...automations.values()].flatMap((row) => Option.toArray(Option.filter(row.nextDueAt, (at) => row.status === "active" && at > from)))
    if (!Arr.isReadonlyArrayNonEmpty(next)) return AUTOMATION.maxSleep
    return Math.max(0, Math.min(AUTOMATION.maxSleep, Math.min(...next) - runtime.now()))
  }

  const schedulerLoop = Effect.gen(function* () {
    const bell = yield* Deferred.make<void>()
    automationState.bell = Option.some(bell)
    const from = runtime.now()
    const active = [...automations.values()].some((row) => row.status === "active")
    if (active) yield* tickAt(from)
    const wait = Match.value(active).pipe(Match.when(true, () => nextWake(from)), Match.orElse(() => AUTOMATION.maxSleep))
    if (wait > 0) yield* Deferred.await(bell).pipe(Effect.timeoutOption(Duration.millis(wait)))
  })

  /** The scheduler runs while the server does: started by the first create, and again by each start. */
  const ensureScheduler = () => {
    if (!state.up || automations.size === 0) return
    if (Option.exists(automationState.loop, (fiber) => fiber.pollUnsafe() === void 0)) return
    automationState.loop = Option.some(spawn(Effect.forever(schedulerLoop)))
  }

  /** Stops every host fiber: the server is gone. */
  const stop = () => {
    state.up = false
    for (const fiber of fibers) fiber.interruptUnsafe()
  }

  /** The server is back: sessions with resumable work start. */
  const resume = () => {
    state.up = true
    runningRows.clear()
    ensureScheduler()
    for (const session of sessions.values()) {
      session.running = false
      wake(session)
    }
  }

  return {
    trace,
    asked,
    touch,
    sessions,
    storage,
    hooks,
    tools,
    removed,
    rpcs,
    rpcFaults,
    subscribers,
    directories,
    plugins,
    pluginsAt,
    models,
    state,
    unmodelled,
    integrations,
    rpcEvents,
    activations,
    faults,
    catalogNotFound,
    removeSession,
    archive,
    unarchive,
    archived,
    processes,
    spawned,
    record,
    mint,
    publish,
    admit,
    sessionOr,
    skills,
    compact,
    switchModel,
    switchAgent,
    failNextCompaction,
    forgetLifetime,
    createSession,
    infoOf,
    awaitedOf: Option.map(Option.filter(Option.fromUndefinedOr(options.awaited), (answers) => answers), () => awaitedOf),
    viewsOf,
    contextOf,
    toolsOf,
    runTool,
    createAutomation,
    listAutomations,
    deleteAutomation,
    providers,
    callRpc,
    move,
    revert,
    takeBack,
    cancel,
    changeDelivery,
    stopSession,
    settled,
    interrupt,
    generate,
    connect,
    forgetShell,
    merge,
    stop,
    resume,
    agentTransforms,
    agentsOf,
    updates,
    model,
  }
}

export type Host = ReturnType<typeof makeHost>
