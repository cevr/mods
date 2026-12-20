// The box supervisor's contract: what the laws in lifecycle.test.ts and tools.test.ts require of the mod.
// supervisor.ts implements Boxes; the Tree layer is still a stub whose every call fails with NotImplemented, which
// the law tests report as "not implemented: <Law>".
import { Context, Data, Effect, Layer, type Option } from "effect"
import type { BoxInfo, BoxName, BoxRole, Instabox, SecretName, SessionID, SnapshotName, TemplateName } from "./instabox.ts"
import type { BoxWorkspace } from "./record.ts"

export interface BoxConfig {
  /** A box's role; a worker by default, an orchestrator box runs its own server and may start boxes. */
  readonly role?: BoxRole
  readonly snapshot?: SnapshotName
  readonly template?: TemplateName
  readonly secrets: ReadonlyArray<SecretName>
  readonly vcpus?: number
  readonly memMib?: number
  /** Path in the box (relative to its home) of an existing clone of the repository; the carry in then sends only the commits the box lacks. */
  readonly repo?: string
  /** A shell command run once in the box workspace after the carry in and before the child's first tool call (output in .box/setup.log). */
  readonly setup?: string
  /** The setup command's time limit in seconds (1..3600; 300 when absent); out of range refuses the start. */
  readonly setupTimeoutSeconds?: number
  /** The box's root disk in GiB (instabox resize --disk), applied before the carry in. */
  readonly diskGb?: number
  /** The home checkout the box gets at its branch head, and whose branch (and unit files) come home at hand-back. */
  readonly workspace?: BoxWorkspace
}

/** A call in the box; a path is relative to the box user's home, and any other path is refused (HomePathRefused). */
export type ToolCall =
  | { readonly tool: "write"; readonly path: string; readonly content: string }
  | { readonly tool: "read"; readonly path: string }
  | { readonly tool: "shell"; readonly argv: ReadonlyArray<string>; readonly stdin?: string }

export type ToolReason = "box-creating" | "box-paused" | "box-not-ready" | "cert-expired" | "box-removing" | "create-failed" | "carry-failed"

export type ToolResult =
  | { readonly kind: "ran"; readonly exitCode: number; readonly stdout: string; readonly stderr?: string; readonly bytes?: Uint8Array }
  | { readonly kind: "waited"; readonly reason: ToolReason }
  | { readonly kind: "failed"; readonly reason: ToolReason; readonly detail?: string }

/** A channel's answer: the home command whose stdin, stdout and stderr are the box command's, or why there is none yet. */
export type ChannelResult = { readonly kind: "channel"; readonly argv: ReadonlyArray<string> } | Exclude<ToolResult, { readonly kind: "ran" }>

export type SessionStatus = "held" | "queued" | "creating" | "running" | "waiting" | "handback" | "cancelled" | "deleted" | "unknown"

export interface SessionState {
  readonly status: SessionStatus
  readonly box: Option.Option<BoxName>
  /** The durable record for this session's box exists (written before create). */
  readonly recorded: boolean
  /** The start's current queue ticket: a failed create takes a new ticket (goes to the back) before it waits again. */
  readonly ticket: Option.Option<number>
}

export class NotImplemented extends Data.TaggedError("NotImplemented")<{ readonly what: string }> {}
export class HomePathRefused extends Data.TaggedError("HomePathRefused")<{ readonly path: string }> {}
export class BoxFailed extends Data.TaggedError("BoxFailed")<{ readonly reason: string }> {}
export type BoxError = NotImplemented | HomePathRefused | BoxFailed

export interface BoxesService {
  /** The subagent asks for a box; held: true means the pool holds it (no box yet until admit). */
  readonly request: (sessionID: SessionID, config: BoxConfig, options?: { readonly held?: boolean }) => Effect.Effect<void, BoxError>
  /** The pool releases a held start: it queues for its box in request order and takes the next current ticket. */
  readonly admit: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /**
   * One server pass: create queued boxes concurrently up to the cap (boxes existing or creating never exceed N; no
   * start holds or is creating a box while a start with an earlier current ticket waits at the cap; a failed create
   * takes a new ticket at the back before it waits again), retry removals, and reap boxes whose session is gone.
   */
  readonly reconcile: () => Effect.Effect<void, BoxError>
  /** Run a tool call in the subagent's own box; a home path is refused; no ready box waits or fails with a named reason. */
  readonly tool: (sessionID: SessionID, call: ToolCall) => Effect.Effect<ToolResult, BoxError>
  /**
   * A long-lived channel to `argv` in the subagent's own box (its kernel worker): the home command whose stdin, stdout
   * and stderr are the box command's; no ready box waits or fails with a named reason, as a tool call does.
   */
  readonly channel: (sessionID: SessionID, argv: ReadonlyArray<string>) => Effect.Effect<ChannelResult, BoxError>
  /** The subagent waits on a child or the owner (the box may auto-pause while it waits). */
  readonly wait: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  readonly wake: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** Hand-back: push the branch, write the request file, check both, then remove the box. */
  readonly handBack: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** Cancel: check what must leave, then remove the box. */
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  readonly sessionDeleted: (sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** Every session the durable record names (held, queued or with a box): the home checks each still exists. */
  readonly recorded: () => Effect.Effect<ReadonlyArray<SessionID>>
  /** The home server restarts: it forgets everything but its durable record; boxes live on. */
  readonly restart: () => Effect.Effect<void, BoxError>
  readonly state: (sessionID: SessionID) => Effect.Effect<SessionState, BoxError>
}

export class Boxes extends Context.Service<Boxes, BoxesService>()("dotfiles-opencode/box/Boxes") {}

/** A starter's id: ROOT_HOST for the root host, or the session id of an orchestrator box running its own server. */
export type StarterID = string

/** What one starter (a host or an orchestrator box) durably knows: its record, in-flight creates and hand-back notices. */
export interface StarterState {
  readonly id: StarterID
  /** The starter that created this starter: ROOT_HOST for the root host or a box the root host started. */
  readonly parent: StarterID
  /** Depth below the root host: 0 for the root host, 1 for a box the root host started, and so on. */
  readonly depth: number
  /** False once a starter box is lost (its box removed or crashed); a lost starter's record is gone. */
  readonly live: boolean
  /** The durable record: every session this starter created a box for (written before create). */
  readonly record: ReadonlyArray<SessionID>
  /** Boxes this starter asked for and has not seen created or failed yet. */
  readonly inflight: ReadonlyArray<SessionID>
  /** Children that handed back to this starter. */
  readonly told: ReadonlyArray<SessionID>
}

export interface TreeOptions {
  /** Org-wide cap on boxes in the whole tree, counted from the provider's list (default DEFAULT_CAP). */
  readonly cap?: number
  /** Depth cap on boxes below the root host (default DEFAULT_MAX_DEPTH). */
  readonly maxDepth?: number
}

/**
 * The tree contract: several starters (the root host and orchestrator boxes) share one instabox provider.
 * A box's name carries its lineage; list() alone rebuilds the tree; the cap is counted from that list; a
 * lost or cancelled starter's whole subtree is removed by the nearest live ancestor's reaper.
 */
export interface TreeService {
  /** A starter asks for a box for sessionID with config.role (worker by default); the name carries its lineage. */
  readonly request: (starter: StarterID, sessionID: SessionID, config: BoxConfig) => Effect.Effect<void, BoxError>
  /** One server pass of a starter: create its queued boxes concurrently up to the org cap and depth cap, retry removals, reap its subtree's orphans. */
  readonly reconcile: (starter: StarterID) => Effect.Effect<void, BoxError>
  /** A starter's server restarts: it forgets its in-flight creates; its durable record and boxes live on. */
  readonly restart: (starter: StarterID) => Effect.Effect<void, BoxError>
  /** Hand-back of a box: a starter box only after its subtree handed back or was removed; the notice reaches its own starter. */
  readonly handBack: (starter: StarterID, sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** Cancel a box: it and every box below it stop, at the nearest live ancestor's reaper. */
  readonly cancel: (starter: StarterID, sessionID: SessionID) => Effect.Effect<void, BoxError>
  /** A starter box is lost (its box removed or crashed): its record is gone and its subtree stops. */
  readonly lose: (starter: StarterID) => Effect.Effect<void, BoxError>
  readonly state: (starter: StarterID, sessionID: SessionID) => Effect.Effect<SessionState, BoxError>
  readonly starterState: (starter: StarterID) => Effect.Effect<StarterState, BoxError>
  /** The shared provider's list; box names alone rebuild the tree. */
  readonly list: () => Effect.Effect<ReadonlyArray<BoxInfo>, BoxError>
}

export class Tree extends Context.Service<Tree, TreeService>()("dotfiles-opencode/box/Tree") {}

const missing = (what: string): Effect.Effect<never, NotImplemented> => Effect.fail(new NotImplemented({ what }))

/** The home server's default cap on boxes that exist or are being created. */
export const DEFAULT_CAP = 2
/** The default depth cap on boxes below the root host. */
export const DEFAULT_MAX_DEPTH = 3

/** The tree supervisor over one shared instabox seam. Owed by the nesting unit: until then every call names the missing piece. */
export const treeLayer = (_instabox: Instabox, _options: TreeOptions = {}): Layer.Layer<Tree> =>
  Layer.succeed(Tree, Tree.of({
    request: () => missing("Tree.request"),
    reconcile: () => missing("Tree.reconcile"),
    restart: () => missing("Tree.restart"),
    handBack: () => missing("Tree.handBack"),
    cancel: () => missing("Tree.cancel"),
    lose: () => missing("Tree.lose"),
    state: () => missing("Tree.state"),
    starterState: () => missing("Tree.starterState"),
    list: () => missing("Tree.list"),
  }))
