// Paging the owner when a source's sign-in expires or cannot be read: the
// pure rule, its source kinds and their exact sign-in steps, the durable mark
// and the notify-mode ask. A source seen bad on two consecutive reads pages
// once, naming only its label kind; the mark stands while it stays bad, across
// restarts, and a good read clears it so a later expiry pages again.
import { Effect, Option, Schema } from "effect"

/** The source kinds the pool reads a sign-in for. */
export type SignInSourceKind = "anthropic-store" | "go" | "antigravity" | "google-plan"

/** One source, under an internal key that a notice never prints. */
export interface SourceIdentity {
  readonly kind: SignInSourceKind
  readonly key: string
}

/** How a kind is named in a notice and the exact command or step that signs it in again. */
export interface SourceSpec {
  readonly label: string
  readonly signIn: string
}

/** Every kind's label and sign-in step. Public-safe: no account, path or secret. */
export const SOURCE_SPECS: Readonly<Record<SignInSourceKind, SourceSpec>> = {
  "anthropic-store": { label: "Anthropic store login", signIn: "bun cmd/pool/signin.ts" },
  go: { label: "OpenCode Go login", signIn: "opencode auth login" },
  antigravity: { label: "Antigravity sign-in", signIn: "bun cmd/pool/antigravity/read.ts --profile-env" },
  "google-plan": { label: "Google AI Ultra plan sign-in", signIn: "/connect" },
}

/** A source of `kind`, keyed by `key` within its kind (never printed in a notice). */
export const source = (kind: SignInSourceKind, key: string): SourceIdentity => ({ kind, key })

/** The key a source's mark is kept under. */
export const sourceKey = (s: SourceIdentity): string => `${s.kind}\u0000${s.key}`

/** The one notice's words: the label kind and the exact sign-in step, nothing else. */
export const noticeText = (s: SourceIdentity): string => {
  const spec = SOURCE_SPECS[s.kind]
  return `${spec.label} needs a sign-in again. To sign in: ${spec.signIn}`
}

/** What the pager keeps of one source: its consecutive bad reads (capped at two) and its page mark. */
export interface SourceMark {
  readonly fails: number
  readonly paged: boolean
}

/** The durable pager state, additive (stored under its own key). */
export interface PageState {
  readonly sources: Readonly<Record<string, SourceMark>>
}

export const EMPTY: PageState = { sources: {} }

const SourceMarkSchema = Schema.Struct({ fails: Schema.Number, paged: Schema.Boolean })
const PageStateSchema = Schema.Struct({ sources: Schema.Record(Schema.String, SourceMarkSchema) })
const decodePageState = Schema.decodeUnknownOption(PageStateSchema)

/** The state as plain JSON, for the host's storage. */
export const encodeState = (state: PageState): unknown => ({ sources: { ...state.sources } })

/** The saved state, or empty when absent or damaged (an additive record never breaks the host's storage). */
export const decodeState = (raw: unknown): PageState => Option.getOrElse(decodePageState(raw), () => EMPTY)

/** One source's read: its mark moves and, on the second consecutive bad read, one notice comes. */
export const observeOne = (
  state: PageState,
  s: SourceIdentity,
  read: "good" | "bad",
): { readonly state: PageState; readonly notices: ReadonlyArray<SourceIdentity> } => {
  const key = sourceKey(s)
  const { [key]: prior, ...rest } = state.sources
  if (read === "good") return { state: prior === undefined ? state : { sources: rest }, notices: [] }
  const fails = Math.min(2, (prior?.fails ?? 0) + 1)
  const mark: SourceMark = { fails, paged: prior?.paged === true }
  if (mark.paged || fails < 2) return { state: { sources: { ...rest, [key]: mark } }, notices: [] }
  return { state: { sources: { ...rest, [key]: { fails, paged: true } } }, notices: [s] }
}

/**
 * One full snapshot read: every listed source is bad this read, and every
 * tracked source not listed read good (its mark clears). New unknown sources
 * outside the list are no concern.
 */
export const observeSnapshot = (
  state: PageState,
  bad: ReadonlyArray<SourceIdentity>,
): { readonly state: PageState; readonly notices: ReadonlyArray<SourceIdentity> } => {
  const badKeys = new Set(bad.map(sourceKey))
  const kept: Record<string, SourceMark> = {}
  for (const [key, mark] of Object.entries(state.sources)) if (badKeys.has(key)) kept[key] = mark
  let current: PageState = { sources: kept }
  const notices: Array<SourceIdentity> = []
  const seen = new Set<string>()
  for (const s of bad) {
    const key = sourceKey(s)
    if (seen.has(key)) continue
    seen.add(key)
    const seenNow = observeOne(current, s, "bad")
    current = seenNow.state
    notices.push(...seenNow.notices)
  }
  return { state: current, notices }
}

/** The wakes RPC's set method and the notify-mode ask (the same shape the Sabbath mod sends: no turn starts). */
export const WAKES_ID = "dotfiles-opencode.wake"
export const WAKE_SET = {
  id: WAKES_ID,
  methods: {
    set: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, wake: { type: "object" } },
        required: ["sessionID"],
      },
      output: { type: "object" },
    },
  },
  events: {},
} as const
export const wakeNotifyAsk = (sessionID: string, text: string) =>
  ({ sessionID, wake: { mode: "notify" as const, afterSeconds: 0, note: text } }) as const

/** What a live page run needs of its host: the durable state and a way to show one notice to the owner. */
export interface PageHost {
  readonly read: Effect.Effect<PageState>
  readonly write: (state: PageState) => Effect.Effect<void>
  readonly notify: (text: string) => Effect.Effect<boolean>
}

/** Page on one snapshot read: clear what is good, count what is bad, notify each new expiry once, save the mark. */
export const pageOnce = (host: PageHost, bad: ReadonlyArray<SourceIdentity>): Effect.Effect<ReadonlyArray<SourceIdentity>> =>
  Effect.gen(function* () {
    const state = yield* host.read
    const next = observeSnapshot(state, bad)
    yield* host.write(next.state)
    const sent: Array<SourceIdentity> = []
    for (const s of next.notices) {
      const told = yield* host.notify(noticeText(s)).pipe(Effect.catchCause(() => Effect.succeed(false)))
      if (told) sent.push(s)
    }
    return sent
  })

// ── The source reads, as the pool sees them ──

/** Store logins whose refresh token was refused: one bad source each. */
export const storeBad = (pool: string, lost: ReadonlyArray<{ readonly credentialID: string }>): ReadonlyArray<SourceIdentity> =>
  lost.map((login) => source("anthropic-store", `${pool}/${login.credentialID}`))

/** Go logins held for a sign-in: one bad source each. */
export const goBad = (
  pool: string,
  accounts: ReadonlyArray<{ readonly credentialID: string; readonly hold?: { readonly kind?: string } }>,
): ReadonlyArray<SourceIdentity> =>
  accounts.filter((account) => account.hold?.kind === "signin").map((account) => source("go", `${pool}/${account.credentialID}`))

const SIGN_IN_WHY = new Set(["SignInExpired", "NoSignIn", "NotReadableHere", "KeychainRefused", "NotHeld", "NotSignedIn"])

/** Whether Antigravity's report says its sign-in is expired or unreadable. */
export interface AntigravitySignIn {
  readonly readableSignIn: boolean
  readonly failure?: { readonly why: { readonly _tag: string } }
}

/** The managed Antigravity profile: one bad source when its sign-in cannot be read or has expired. */
export const antigravityBad = (report: AntigravitySignIn | undefined): ReadonlyArray<SourceIdentity> => {
  if (report === undefined) return []
  if (!report.readableSignIn) return [source("antigravity", "managed-profile")]
  const why = report.failure?.why._tag
  return why !== undefined && SIGN_IN_WHY.has(why) ? [source("antigravity", "managed-profile")] : []
}

/** One host integration's connection, as the pool reads its sign-in status. */
export interface IntegrationConnection {
  readonly type: string
  readonly id?: string
  readonly name?: string
  readonly status?: { readonly status?: string }
}

/** The Google plan route's connections that report `needs_auth`: one bad source each. */
export const googlePlanBad = (connections: ReadonlyArray<IntegrationConnection>): ReadonlyArray<SourceIdentity> =>
  connections
    .filter((connection) => connection.status?.status === "needs_auth")
    .map((connection) => source("google-plan", connection.type === "credential" ? `credential/${connection.id ?? ""}` : `${connection.type}/${connection.name ?? ""}`))
