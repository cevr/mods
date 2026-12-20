// Paging the owner when a source's sign-in expires or cannot be read: the
// generic pager, its durable mark and the notify-mode ask. Each provider's
// own module registers its source kinds and how a read finds one bad.
import { Effect, Option, Schema } from "effect"
import type { LoginsUnavailable } from "./service.ts"

/** One kind's public label and exact sign-in step. */
export interface SignInSourceSpec {
  readonly kind: string
  readonly label: string
  readonly signIn: string
}

/** One source: its kind's spec, and an internal key no notice prints. */
export interface SourceIdentity extends SignInSourceSpec {
  readonly key: string
}

/** A source of `spec` under `key`. */
export const source = (spec: SignInSourceSpec, key: string): SourceIdentity => ({
  kind: spec.kind,
  key,
  label: spec.label,
  signIn: spec.signIn,
})

/** The key a source's mark is kept under. */
export const sourceKey = (s: SourceIdentity): string => `${s.kind}\u0000${s.key}`

/** The one notice's words: the label kind and the exact sign-in step, nothing else. */
export const noticeText = (s: SourceIdentity): string => `${s.label} needs a sign-in again. To sign in: ${s.signIn}`

/** What the pager keeps of one source: its consecutive bad reads (capped at two) and its page mark. */
export interface SourceMark {
  readonly fails: number
  readonly paged: boolean
}

/** The durable pager state, additive (stored under its own key). */
export interface PageState {
  readonly sources: Readonly<Record<string, SourceMark>>
}

/** One observation's outcome: the next state and any notices it owes. */
export interface Observation {
  readonly state: PageState
  readonly notices: ReadonlyArray<SourceIdentity>
}

export const EMPTY: PageState = { sources: {} }

const SourceMarkSchema = Schema.Struct({ fails: Schema.Number, paged: Schema.Boolean })
const PageStateSchema = Schema.Struct({ sources: Schema.Record(Schema.String, SourceMarkSchema) })
const decodePageState = Schema.decodeUnknownOption(PageStateSchema)
const encodePageState = Schema.encodeSync(Schema.toCodecJson(PageStateSchema))
type StoredState = Parameters<typeof decodePageState>[0]

/** The state as plain JSON, for the host's storage. */
export const encodeState = (state: PageState): Schema.Json => encodePageState(state)

/** The saved state, or empty when absent or damaged (an additive record never breaks the host's storage). */
export const decodeState = (raw: StoredState): PageState => Option.getOrElse(decodePageState(raw), () => EMPTY)

/** A saved value that may be absent: empty when absent, else decoded. */
export const decodeStored = (raw: Option.Option<Schema.Json>): PageState =>
  Option.match(raw, { onNone: () => EMPTY, onSome: (value) => decodeState(value) })

/** One source's read: its mark moves and, on the second consecutive bad read, one notice comes. */
export const observeOne = (state: PageState, s: SourceIdentity, read: "good" | "bad"): Observation => {
  const key = sourceKey(s)
  const { [key]: prior, ...rest } = state.sources
  const priorOption = Option.fromUndefinedOr(prior)
  if (read === "good") {
    const kept = Option.match(priorOption, { onNone: () => state, onSome: () => ({ sources: rest }) })
    return { state: kept, notices: [] }
  }
  const priorFails = Option.getOrElse(Option.map(priorOption, (mark) => mark.fails), () => 0)
  const priorPaged = Option.getOrElse(Option.map(priorOption, (mark) => mark.paged), () => false)
  const fails = Math.min(2, priorFails + 1)
  if (priorPaged || fails < 2) return { state: { sources: { ...rest, [key]: { fails, paged: priorPaged } } }, notices: [] }
  return { state: { sources: { ...rest, [key]: { fails, paged: true } } }, notices: [s] }
}

/**
 * One full snapshot read: every listed source is bad this read, and every
 * tracked source not listed read good (its mark clears). New unknown sources
 * outside the list are no concern.
 */
export const observeSnapshot = (state: PageState, bad: ReadonlyArray<SourceIdentity>): Observation => {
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

/** One connection of a host integration, as a source detector reads its status. */
export interface IntegrationConnection {
  readonly type: string
  readonly id?: string
  readonly name?: string
  readonly status?: { readonly status?: string }
}

/** What a source's registered detector reads of the host: generic observations only. */
export interface SignInReadHost {
  /** Outside store logins whose refresh token was refused: pool and login id. */
  readonly lostLogins: Effect.Effect<ReadonlyArray<{ readonly pool: string; readonly credentialID: string }>>
  /** Every pool account with its live hold kind, if any. */
  readonly accounts: Effect.Effect<ReadonlyArray<{ readonly pool: string; readonly credentialID: string; readonly hold?: string }>, LoginsUnavailable>
  /** A reporting provider's raw peer report, by provider id. */
  readonly report: (providerID: string) => Effect.Effect<Option.Option<Schema.Json>>
  /** A host integration's connections, by integration id. */
  readonly connections: (integrationID: string) => Effect.Effect<Option.Option<ReadonlyArray<IntegrationConnection>>>
}

/** One source kind a provider module registers: its spec and how a read finds it bad. */
export interface SignInSource {
  readonly spec: SignInSourceSpec
  readonly detect: (host: SignInReadHost) => Effect.Effect<ReadonlyArray<SourceIdentity>, LoginsUnavailable>
}
