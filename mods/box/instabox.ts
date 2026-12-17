// The instabox seam: the one boundary a box crosses into the provider. No real CLI here: the laws drive a
// scripted fake of this interface (fake.ts), and the product calls the real one in its own layer.
import { Data, Effect, Option, Schema } from "effect"

/** A session's id, as the home server names it. */
export type SessionID = string
/** A box's name: carries its lineage (root host, parent starter, session), so list() alone rebuilds the tree. */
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
const HEX = /^[0-9a-f]+$/

/** The box name for a lineage: box-<hex(root)>.<hex(parent)>.<hex(session)>; deterministic and parseable. */
export const formatBoxName = (lineage: Lineage): BoxName =>
  `${BOX_PREFIX}${Buffer.from(lineage.root, "utf8").toString("hex")}.${Buffer.from(lineage.parent, "utf8").toString("hex")}.${Buffer.from(lineage.session, "utf8").toString("hex")}`

const decodeHex = (hex: string): Option.Option<string> => {
  if (hex.length === 0 || hex.length % 2 !== 0 || !HEX.test(hex)) return Option.none()
  return Option.some(Buffer.from(hex, "hex").toString("utf8"))
}

const segmentAt = (parts: ReadonlyArray<string>, index: number): string =>
  Option.getOrElse(Option.fromUndefinedOr(parts[index]), () => "")

/** Read a box's lineage back from its name; None for any name not made by formatBoxName. */
export const parseBoxName = (name: BoxName): Option.Option<Lineage> => {
  if (!name.startsWith(BOX_PREFIX)) return Option.none()
  const parts = name.slice(BOX_PREFIX.length).split(".")
  if (parts.length !== 3) return Option.none()
  const root = decodeHex(segmentAt(parts, 0))
  const parent = decodeHex(segmentAt(parts, 1))
  const session = decodeHex(segmentAt(parts, 2))
  if (Option.isNone(root) || Option.isNone(parent) || Option.isNone(session)) return Option.none()
  return Option.some({ root: root.value, parent: parent.value, session: session.value })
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
}

export interface BoxInfo {
  readonly name: BoxName
  readonly state: "creating" | "ready" | "paused" | "removing"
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

/** The four calls of instabox a boxed subagent needs; a box is named for its session, Secrets by name only. */
export interface Instabox {
  readonly create: (spec: BoxSpec) => Effect.Effect<BoxName, InstaboxFailure>
  readonly exec: (box: BoxName, argv: ReadonlyArray<string>, stdin?: string) => Effect.Effect<ExecResult, InstaboxFailure>
  readonly remove: (box: BoxName) => Effect.Effect<void, InstaboxFailure>
  readonly list: () => Effect.Effect<ReadonlyArray<BoxInfo>, InstaboxFailure>
}
