// The instabox seam: the one boundary a box crosses into the provider. No real CLI here: the laws drive a
// scripted fake of this interface (fake.ts), and the product calls the real one in its own layer.
import { Data, Effect, Schema } from "effect"

/** A session's id, as the home server names it. */
export type SessionID = string
/** A box's name. Derived from its session (boxNameOf) so a reaper can list boxes by that naming. */
export type BoxName = string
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

/** The box name derived from a session: deterministic, so the reaper finds a box by listing boxes and matching its name. */
export const boxNameOf = (sessionID: SessionID): BoxName => `box-${Buffer.from(sessionID, "utf8").toString("hex")}`

export interface BoxSpec {
  readonly name: BoxName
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
