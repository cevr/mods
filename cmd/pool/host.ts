// What the pool's composition root gives a provider's host side, and what it
// takes of one beside its data (provider/service.ts `Host`): the plugin's
// context, the fleet as this host sees it, and the owner's sign-in command's
// line and terminal. The root reads one list of host sides (hosts.ts) and names
// no provider; each provider's folder under cmd/pool holds its own.
import type { Plugin } from "@opencode/plugin/effect"
import type { Context, Effect, Option, Scope } from "effect"
import type { PoolId } from "@dotfiles/opencode-pool/account-pool"
import type { AvailableLines } from "@dotfiles/opencode-pool/available"
import type { FleetState } from "@dotfiles/opencode-pool/fleet"
import type { Host, PeerReport } from "@dotfiles/opencode-pool/provider/service"
import type { RefusedTokens, Source } from "@dotfiles/opencode-pool/provider/source"

/** A login whose meter cannot be read, as its source tells the status. */
export type Unreadable = Effect.Success<NonNullable<Source["unreadable"]>>[number]
import type { QuotaReading, Refusal } from "@dotfiles/opencode-pool/quota"
import type { WireAnswer } from "@dotfiles/opencode-pool/provider/refusal"
import type { UpstreamFailed } from "@dotfiles/opencode-pool/box-endpoint"
import type { Handoff, HandoffInput } from "@dotfiles/opencode-pool/handoff"

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]
/** A login as the host resolves it: an OAuth login's tokens and metadata, an API key, and the rest. */
export type Credential = NonNullable<Effect.Success<ReturnType<Plugin.Context["integration"]["connection"]["resolve"]>>>

/** A tool a host side adds, as the host's tool editor takes it, but its name: the name is its key. */
export type ToolSpec = Omit<Parameters<Editor["add"]>[0], "name">

/** The owner's sign-in command line as a provider reads it: every word after the command's path. */
export type Line = ReadonlyArray<string>

/** Where the owner answers: a line read for a prompt (none when skipped: Ctrl+C or the end of input), and a line said. */
export interface Prompter {
  readonly ask: (prompt: string) => Effect.Effect<Option.Option<string>>
  readonly say: (line: string) => Effect.Effect<void>
}

/** A peer of this host as the fleet last heard from it: its busy sessions and when its report was seen. */
export interface PeerBusy {
  readonly host: string
  readonly busy: ReadonlyArray<string>
  readonly seenAt: number
}

/** The fleet as this host sees it now: its own busy sessions' providers, and each peer's last report and busy set. */
export interface FleetSeen {
  readonly host: string
  readonly peers: FleetState["peers"]
  readonly peerNames: ReadonlyArray<string>
  readonly ownBusy: ReadonlyArray<string>
  readonly peerBusy: ReadonlyArray<PeerBusy>
  /** This host's forced runs (fleet.ts `ForcedRun`): each session and the pool it is forced on. */
  readonly forced?: Readonly<Record<string, string>>
}

/** The fleet's bridge for a host side: read without blocking the plugin's start, and a pane's busy session told to the pool. */
export interface Fleet {
  readonly host: string
  readonly read: Effect.Effect<FleetSeen>
  readonly recordBusy: (paneId: string, providerID: string) => Effect.Effect<void>
  readonly releaseBusy: (paneId: string) => Effect.Effect<void>
}

/** What the root gives a host side as the plugin starts: its context, the owner's options of its own (under its id), and the fleet. */
export interface Start<Root> {
  readonly plugin: Plugin.Context
  /** The owner's options of its own, as the plugin's options carry them under its id: none when absent. */
  readonly option: unknown
  readonly fleet: Fleet
  /** The outside reader the root was made with: the live one in OpenCode, a test's elsewhere. */
  readonly root: Root
}

/** A status row of the pool's `status` answer that a host side adds: its accounts, under the key it names. */
export interface StatusAccounts {
  readonly accounts: ReadonlyArray<unknown>
}

/** What a host side runs while the plugin runs. Never fails: a part it cannot make is absent. */
export interface Started {
  /** Its peer report: the record it sends its peers, the reader for theirs, its status method. */
  readonly report?: PeerReport
  /** A push answer's text with its own rows after it. */
  readonly pushText?: (action: string, text: string) => Effect.Effect<string>
  /** Its lines of the `pool_available` answer (available.ts): what a start on it would get now, counts only; nothing read but a login reading it holds on as old. */
  readonly available?: Effect.Effect<AvailableLines>
  /** How this side is named if its `available` source is slow or unread; default its provider id. */
  readonly availableName?: string
  /** The tools it adds, by name. */
  readonly tools?: Readonly<Record<string, ToolSpec>>
  /** The rows it adds to the `status` answer, each under its key, read now. */
  readonly status?: Effect.Effect<Readonly<Record<string, StatusAccounts>>>
}

/** What every host side's Layer is made from: the plugin's context, and what its side started. */
export interface Ctx {
  readonly plugin: Plugin.Context
  readonly own: Started
}

/** What a meter reaches: the host's network (a test's fake), the refused tokens of every copy, and where it reads. */
export interface MeterInput {
  /** A login of the pool's integration, resolved by the host (refreshed when about to expire): none when the integration lists no such credential. */
  readonly credential: (credentialID: string) => Effect.Effect<Option.Option<Credential>, unknown>
  readonly pool: PoolId
  readonly host: string
  readonly refused: RefusedTokens
  readonly url: Option.Option<string>
  readonly fetch: Option.Option<(url: string, init: RequestInit) => Promise<Response>>
}

/** A provider's own meter, which a pool paced on its quota reads instead of an auth plugin's RPC (provider/source.ts). */
export interface Meter {
  readonly make: (input: MeterInput) => Effect.Effect<Source>
  /** Where the host's storage keeps a refused token, by login: every meter's refused tokens stand under the first meter's (stored: never renamed). */
  readonly refusedKey: string
  /** Whether the plugin's one `usageURL` option points it elsewhere (the first meter's, for tests). */
  readonly takesUsageURL: boolean
  /** The reading a response's headers carry, if any. */
  readonly fromHeaders?: (header: (name: string) => Option.Option<string>, now: number) => Option.Option<QuotaReading>
  /** What the status says of a login whose meter cannot be read (provider/source.ts `unreadable`). */
  readonly unreadableText?: (meter: Unreadable, now: number) => string
  /** The reading a socket frame carries, if any. */
  readonly fromFrame?: (frame: string, now: number) => Option.Option<QuotaReading>
}

/** The login stores a provider's accounts may also come from, read in place: the `sources` option's. */
export interface Stores<Store, Reach> {
  readonly make: (input: { readonly dir: string; readonly tokenURL: Option.Option<string>; readonly context: Context.Context<never>; readonly reach: Reach }) => Store
}

/** The sign-in command's flags a provider reads, and whether a line's are its to read. */
export interface Flags {
  /** Its flags that take a value. */
  readonly valued: ReadonlyArray<string>
  /** Whether the line reads as its flags say, with the label the line names, if any. */
  readonly reads: (line: Line, label: Option.Option<string>) => boolean
}

/** A provider's host side as this root takes it: `Host` and the parts of the root that are a provider's own. */
export interface Side<Root, Store, Reach, R = never> extends Host<Ctx, ToolSpec, Line, Prompter, never, R> {
  /** What it runs while the plugin runs. */
  readonly start?: (start: Start<Root>) => Effect.Effect<Started, never, Scope.Scope | R>
  /** Its meter, for a pool paced on its quota. */
  readonly meter?: Meter
  /** Its login stores. */
  readonly stores?: Stores<Store, Reach>
  /**
   * What its refusal of a request is, in the pool's terms (quota.ts `Refusal`), from the answer on the wire: its
   * status, its body's error type and its headers. Total: an answer it does not know is `Unrecognised`.
   */
  readonly refusal: (answer: WireAnswer) => Refusal
  /** Signs an outgoing HTTP request in place with the chosen credential, for a provider placed directly without a separate auth plugin. */
  readonly sign?: (request: Request, credential: Credential) => boolean
  /** Where an instabox box's request of this provider goes upstream (cmd/pool/box-endpoint): a provider without one is not served to boxes. */
  readonly boxUpstream?: string
  /** The client package a box's OpenCode reaches it with, in its own wire format (an npm name its config names). */
  readonly boxNpm?: string
  /** A grant that names no providers names it. */
  readonly boxDefault?: boolean
  /** The request headers its wire reads that pass from the box upstream (never a key). */
  readonly boxHeaders?: ReadonlyArray<string>
  /** The header its box client sends its key in when not Authorization: the box token rides there. */
  readonly boxKeyHeader?: string
  /** For a provider its own auth plugin signs (its data's `admission.placement` is "pool"): how a box's request is signed at home. */
  readonly boxSigner?: BoxSigner
  /** How a box's request of a provider the pool signs itself is prepared at home before it is placed and signed, as a local one is. */
  readonly boxPrepare?: BoxPrepare
}

/**
 * A box's request prepared at home: the headers and body a local request of the provider carries beside its login (the
 * pool's `sign` writes that), or a refusal the box is answered with, in the provider's error envelope, sending nothing.
 */
export type BoxPrepare = (request: { readonly session: string; readonly headers: Headers; readonly body: Uint8Array }) =>
  | { readonly kind: "prepared"; readonly body: Uint8Array }
  | { readonly kind: "refused"; readonly status: number; readonly type: string; readonly message: string }

/** A box's request as the pool hands it to a provider's signer: built for its upstream, not yet placed or signed. */
export interface BoxSend {
  /** The plugin copy's location (`<workspaceID>:<directory>`), as an auth plugin keys its own state; none in a context that names none. */
  readonly location: Option.Option<string>
  readonly sessionID: string
  readonly model: { readonly providerID: string; readonly id: string }
  /** POST <its box upstream><path>, the box's passed headers and body, the box's abort as its signal. */
  readonly request: Request
  /** The pool's own placement decision (server.ts `handoff`: a `HandoffInput` in, a `Handoff` out), recording no hold on the session. */
  readonly decide: (input: HandoffInput) => Effect.Effect<Handoff>
  /** Sends the signed request upstream; the box's abort cancels it. */
  readonly send: (request: Request, body: Uint8Array, signal: AbortSignal) => Effect.Effect<Response, UpstreamFailed>
  /** The pool reads the answer, as its `http.response` hook reads a local one's. */
  readonly read: (answered: BoxAnswered) => Effect.Effect<void>
}

/** An answer to a box's request as the pool's response hook reads it. */
export interface BoxAnswered {
  readonly sessionID: string
  readonly kind: "primary"
  readonly model: { readonly providerID: string; readonly id: string }
  readonly request: Request
  response: Response
}

/** How a provider signed by its own auth plugin signs a box's request at home: its answer, or the hold's end. */
export interface BoxSigner {
  readonly send: (input: BoxSend) => Effect.Effect<{ readonly kind: "held"; readonly until: number } | { readonly kind: "answered"; readonly response: Response }, UpstreamFailed>
}
