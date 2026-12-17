// The box supervisor's contract: what the laws in lifecycle.test.ts and tools.test.ts require of the mod.
// Unit 2 implements the layer; until then every call fails with NotImplemented, which the law tests report as
// "not implemented: <Law>".
import { Context, Data, Effect, Layer, type Option } from "effect"
import type { BoxName, Instabox, SecretName, SessionID, SnapshotName, TemplateName } from "./instabox.ts"

export interface BoxConfig {
  readonly snapshot?: SnapshotName
  readonly template?: TemplateName
  readonly secrets: ReadonlyArray<SecretName>
  readonly vcpus?: number
  readonly memMib?: number
}

export type ToolCall =
  | { readonly tool: "write"; readonly path: string; readonly content: string }
  | { readonly tool: "shell"; readonly argv: ReadonlyArray<string> }

export type ToolReason = "box-creating" | "box-paused" | "box-not-ready" | "cert-expired" | "box-removing"

export type ToolResult =
  | { readonly kind: "ran"; readonly exitCode: number; readonly stdout: string }
  | { readonly kind: "waited"; readonly reason: ToolReason }
  | { readonly kind: "failed"; readonly reason: ToolReason }

export type SessionStatus = "held" | "queued" | "creating" | "running" | "waiting" | "handback" | "cancelled" | "deleted" | "unknown"

export interface SessionState {
  readonly status: SessionStatus
  readonly box: Option.Option<BoxName>
  /** The durable record for this session's box exists (written before create). */
  readonly recorded: boolean
}

export class NotImplemented extends Data.TaggedError("NotImplemented")<{ readonly what: string }> {}
export class HomePathRefused extends Data.TaggedError("HomePathRefused")<{ readonly path: string }> {}
export class BoxFailed extends Data.TaggedError("BoxFailed")<{ readonly reason: string }> {}
export type BoxError = NotImplemented | HomePathRefused | BoxFailed

export interface BoxesService {
  /** The subagent asks for a box; held: true means the pool holds it (no box yet until admit). */
  readonly request: (sessionID: SessionID, config: BoxConfig, options?: { readonly held?: boolean }) => Effect.Effect<void, BoxError>
  /** The pool releases a held start: it queues for its box in request order. */
  readonly admit: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** One server pass: create queued boxes in order under the cap, retry removals, and reap boxes whose session is gone. */
  readonly reconcile: () => Effect.Effect<void, BoxError>
  /** Run a tool call in the subagent's own box; a home path is refused; no ready box waits or fails with a named reason. */
  readonly tool: (sessionID: SessionID, call: ToolCall) => Effect.Effect<ToolResult, BoxError>
  /** The subagent waits on a child or the owner (the box may auto-pause while it waits). */
  readonly wait: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  readonly wake: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** Hand-back: push the branch, write the request file, check both, then remove the box. */
  readonly handBack: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** Cancel: check what must leave, then remove the box. */
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  readonly sessionDeleted: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** The home server restarts: it forgets everything but its durable record; boxes live on. */
  readonly restart: () => Effect.Effect<void, BoxError>
  readonly state: (sessionID: SessionID) => Effect.Effect<SessionState, BoxError>
}

export class Boxes extends Context.Service<Boxes, BoxesService>()("dotfiles-opencode/box/Boxes") {}

const missing = (what: string): Effect.Effect<never, NotImplemented> => Effect.fail(new NotImplemented({ what }))

/** The home server's default cap on boxes that exist or are being created. */
export const DEFAULT_CAP = 2

/** The box supervisor over one instabox seam. Owed by unit 2: until then every call names the missing piece. */
export const layer = (_instabox: Instabox, _options: { readonly cap?: number } = {}): Layer.Layer<Boxes> =>
  Layer.succeed(Boxes, Boxes.of({
    request: () => missing("Boxes.request"),
    admit: () => missing("Boxes.admit"),
    reconcile: () => missing("Boxes.reconcile"),
    tool: () => missing("Boxes.tool"),
    wait: () => missing("Boxes.wait"),
    wake: () => missing("Boxes.wake"),
    handBack: () => missing("Boxes.handBack"),
    cancel: () => missing("Boxes.cancel"),
    sessionDeleted: () => missing("Boxes.sessionDeleted"),
    restart: () => missing("Boxes.restart"),
    state: () => missing("Boxes.state"),
  }))
