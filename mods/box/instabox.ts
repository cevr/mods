// The instabox seam: the one boundary a box crosses into the provider. No real CLI here: the laws drive a
// scripted fake of this interface (fake.ts), and the product calls the real one in its own layer.
import { Data, Effect, Option, Schema, type Stream } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { sha256Hex } from "./sha256.ts"

/** A session's id, as the home server names it. */
export type SessionID = string
/** A box's name: a digest of its lineage (formatBoxName); the lineage itself is in its metadata (lineageOf). */
export type BoxName = string

/** What a box is for: an orchestrator box runs its own server and may start boxes; a worker box starts nothing. */
export type BoxRole = "orchestrator" | "worker"

/** The root host's starter id; a box started by the root host has parent ROOT_HOST and root ROOT_HOST. */
export const ROOT_HOST = "host"

/** A box's place in the tree: the root host, the starter that created it (ROOT_HOST or a parent's session), its session. */
export interface Lineage {
  readonly root: string
  readonly parent: string
  readonly session: SessionID
}
export type SnapshotName = string
export type TemplateName = string

/**
 * The NAME of an instabox org Secret, never its value. The brand has no public constructor: only
 * secretName makes one, and it accepts only a NAME pattern, so a value (a token, NAME=value, whitespace
 * or punctuation) cannot be typed as a SecretName without a cast. BoxSpec is the only secret-bearing
 * input of the seam and holds SecretNames; there is no field, map or argument anywhere that takes a value.
 */
export const SecretName = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/)).pipe(Schema.brand("InstaboxSecretName"))
export type SecretName = typeof SecretName.Type

/** An instabox Secret name (GH_TOKEN, OPENCODE_API_KEY), never a value; a value is refused here. */
export const secretName = (name: string): SecretName => Schema.decodeUnknownSync(SecretName)(name)

const BOX_PREFIX = "box-"
/** How many hex digits of the lineage's SHA-256 the name carries: 128 bits, so two lineages never share a name. */
const DIGEST_HEX = 32

/**
 * instabox's name rule, as its CLI states it: "--name: lowercase letters, digits and dashes", "Names can be up to 63
 * characters", "Names can't start with a dash." (its pattern ^[a-z0-9][a-z0-9-]{0,62}$).
 */
export const BOX_NAME_RULE = /^[a-z0-9][a-z0-9-]{0,62}$/

/**
 * The box name for a lineage: box-<the first 32 hex digits of SHA-256(root, parent, session)>, 36 characters for any
 * ids. Deterministic (a restarted home names a recorded session's box again) and collision-safe; the ids themselves
 * no longer fit in a name, so they travel in the box's metadata (METADATA) and the durable record is the map.
 */
export const formatBoxName = (lineage: Lineage): BoxName =>
  BOX_PREFIX + sha256Hex([lineage.root, lineage.parent, lineage.session].join("\u0000")).slice(0, DIGEST_HEX)

/** The metadata keys a box carries its lineage under (instabox create --meta K=V; ls --json shows them). */
export const METADATA = { root: "opencode_box_root", parent: "opencode_box_parent", session: "opencode_box_session" } as const

/** A lineage as the box's metadata. */
export const metadataOf = (lineage: Lineage) => ({
  [METADATA.root]: lineage.root,
  [METADATA.parent]: lineage.parent,
  [METADATA.session]: lineage.session,
})

/**
 * A listed box's lineage: read from its metadata and accepted only when the name is that lineage's name, so a box not
 * made by formatBoxName (another tool's, a renamed one, metadata edited by hand) is None and never treated as ours.
 */
export const lineageOf = (info: BoxInfo): Option.Option<Lineage> => {
  const metadata: Readonly<Record<string, string>> = Option.getOrElse(Option.fromUndefinedOr(info.metadata), () => ({}))
  const read = (key: string) => Option.fromUndefinedOr(metadata[key])
  return Option.all({ root: read(METADATA.root), parent: read(METADATA.parent), session: read(METADATA.session) }).pipe(
    Option.filter((lineage) => formatBoxName(lineage) === info.name),
  )
}

/** The box name derived from a session and its starter: deterministic, so the reaper finds boxes by listing them. */
export const boxNameOf = (sessionID: SessionID, parent: string = ROOT_HOST, root: string = ROOT_HOST): BoxName =>
  formatBoxName({ root, parent, session: sessionID })

/** The instabox API key Secret NAME: the create credential, selected only on orchestrator boxes, never workers. */
export const CREATE_CREDENTIAL: SecretName = secretName("INSTABOX_API_KEY")

const uniqueNames = (names: ReadonlyArray<SecretName>): ReadonlyArray<SecretName> =>
  names.filter((name, index) => names.indexOf(name) === index)

/** The secrets a box of this role gets: the create credential on orchestrators only, never on a worker box. */
export const secretsForRole = (role: BoxRole, secrets: ReadonlyArray<SecretName>): ReadonlyArray<SecretName> => {
  const rest = secrets.filter((name) => name !== CREATE_CREDENTIAL)
  if (role === "worker") return uniqueNames(rest)
  return uniqueNames([CREATE_CREDENTIAL, ...rest])
}

export interface BoxSpec {
  readonly name: BoxName
  readonly role: BoxRole
  readonly snapshot?: SnapshotName
  readonly template?: TemplateName
  readonly secrets?: ReadonlyArray<SecretName>
  readonly vcpus?: number
  readonly memMib?: number
  /** The box's place in the tree, carried as its metadata (metadataOf) so a box whose record is lost is still known. */
  readonly lineage?: Lineage
}

export interface BoxInfo {
  readonly name: BoxName
  readonly state: "creating" | "ready" | "paused" | "removing"
  /** The box's metadata as listed (instabox ls --json "metadata"). */
  readonly metadata?: Readonly<Record<string, string>>
}

export interface ExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type InstaboxFailureKind =
  | "create-failed"
  | "create-timeout"
  | "cert-expired"
  | "box-paused"
  | "remove-failed"
  | "box-missing"
  | "exec-failed"
  | "unknown"

export class InstaboxFailure extends Data.TaggedError("InstaboxFailure")<{
  readonly kind: InstaboxFailureKind
  readonly message?: string
}> {}

/** A box command whose bytes stream: stdin fed from a stream (empty when absent), stdout handed on as a stream. */
export interface BoxStreamIo<A, E = never, R = never> {
  readonly stdin?: Stream.Stream<Uint8Array, PlatformError>
  readonly stdout: (stdout: Stream.Stream<Uint8Array, PlatformError>) => Effect.Effect<A, E, R>
}

export interface BoxStreamResult<A> {
  readonly exitCode: number
  readonly stderr: string
  readonly value: A
}

/** The calls of instabox a boxed subagent needs; a box is named for its session, Secrets by name only. */
export interface Instabox {
  readonly create: (spec: BoxSpec) => Effect.Effect<BoxName, InstaboxFailure>
  readonly exec: (box: BoxName, argv: ReadonlyArray<string>, stdin?: string) => Effect.Effect<ExecResult, InstaboxFailure>
  /**
   * The home command that runs `argv` in the box for as long as it lives, its stdin, stdout and stderr the box
   * command's, byte for byte (ssh: no port, no credential in the box). Made, not run: the caller runs it. A seam that
   * makes none (the pool's box endpoint, which only execs) answers a channel's ask as an exec that failed.
   */
  readonly tunnel?: (box: BoxName, argv: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, InstaboxFailure>
  /** Run argv in the box with streamed bytes: nothing of unbounded size is held whole (carry.ts). Absent on a seam that only execs. */
  readonly stream?: <A, E = never, R = never>(
    box: BoxName,
    argv: ReadonlyArray<string>,
    io: BoxStreamIo<A, E, R>,
  ) => Effect.Effect<BoxStreamResult<A>, InstaboxFailure | E, R>
  /** Grow the box's root disk to diskGb GiB (instabox resize --disk). Absent on a seam that never creates boxes. */
  readonly resize?: (box: BoxName, diskGb: number) => Effect.Effect<void, InstaboxFailure>
  readonly remove: (box: BoxName) => Effect.Effect<void, InstaboxFailure>
  readonly list: () => Effect.Effect<ReadonlyArray<BoxInfo>, InstaboxFailure>
}