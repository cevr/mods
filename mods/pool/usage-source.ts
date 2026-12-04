// A paced pool's usage source: what the pool reads a provider's own meter
// through when no auth plugin answers the quota RPC for it (opencode/quota.ts's
// QuotaRpc, typed as it answers), and which source a paced integration reads.
// Two exist: the ChatGPT account's Codex quota (chatgpt/usage.ts) and the
// OpenCode Go key's limits (go/usage.ts). A source keeps no token or key: a
// refused one is remembered by a digest only, to see it change.
import { Effect, Hash, Match, Option, type Stream } from "effect"
import type { ClaimAnswer, QuotaReading, SignInProvider, UnreadAnswer } from "./quota.ts"

/** The quota source of a paced pool: the quota RPC the pool reads, and where the hooks hand it what a response showed. */
export interface Source {
  /** A QuotaRpc, typed as it answers. */
  readonly rpc: {
    readonly reading: (input: { readonly credentialID: string }) => Effect.Effect<{ readonly reading?: QuotaReading }>
    readonly usage: (input: { readonly credentialID: string }) => Effect.Effect<{ readonly reading?: QuotaReading; readonly unread?: UnreadAnswer }>
    readonly claim: (input: { readonly credentialID: string; readonly creditID: string; readonly requestID: string }) => Effect.Effect<ClaimAnswer>
    readonly published: Stream.Stream<{ readonly credentialID: string; readonly reading: QuotaReading }>
  }
  /** A reading a response or frame of the login `credentialID` carried. */
  readonly observe: (credentialID: string, reading: QuotaReading) => Effect.Effect<void>
  /** The logins whose meter cannot be read (go/usage.ts `Unreadable`), for the status; a source that does not say has none. */
  readonly unreadable?: Effect.Effect<ReadonlyArray<{ readonly credentialID: string; readonly cause: string; readonly lastGoodAt: Option.Option<number>; readonly recheckAt: number }>>
}

/**
 * The refused token of each login, by its digest: one record for every copy of the plugin on the host (the host's
 * storage), so a dead token is sent and its renew line logged once in all, not once per copy.
 */
export interface RefusedTokens {
  /** The digest of the login's refused token, if one is recorded. */
  readonly get: (credentialID: string) => Effect.Effect<Option.Option<number>>
  /** Records `token` (a digest) as the login's refused one: whether this call recorded it, first of every copy. */
  readonly refuse: (credentialID: string, token: number) => Effect.Effect<boolean>
  /** The login reads again: its refused token is forgotten. */
  readonly clear: (credentialID: string) => Effect.Effect<void>
}

/** A record of refused tokens one copy keeps alone: a test's, or a host with no storage. */
export const ownRefusedTokens = (): RefusedTokens => {
  const refused = new Map<string, number>()
  return {
    get: (credentialID) => Effect.sync(() => Option.fromUndefinedOr(refused.get(credentialID))),
    refuse: (credentialID, token) => Effect.sync(() => {
      if (refused.get(credentialID) === token) return false
      refused.set(credentialID, token)
      return true
    }),
    clear: (credentialID) => Effect.sync(() => void refused.delete(credentialID)),
  }
}

/** A 32-bit hash of a token or key: enough to see it change, nothing to use. */
export const digest = (secret: string) => Hash.string(secret)

/** The integration whose paced pool reads the OpenCode Go key's limits. */
export const GO_INTEGRATION = "opencode-go"

/** Which meter a paced integration reads: OpenCode Go's for `opencode-go`, the ChatGPT account's for any other. */
export type UsageKind = "chatgpt" | "go"
export const usageKindOf = (integrationID: string): UsageKind =>
  Match.value(integrationID).pipe(Match.when(GO_INTEGRATION, (): UsageKind => "go"), Match.orElse((): UsageKind => "chatgpt"))

/** Each meter's logins: the connection method they are and whose sign-in the renew line names. */
const KINDS = {
  go: { method: "key", signIn: "OpenCode Go" },
  chatgpt: { method: "oauth", signIn: "Codex" },
} as const satisfies Record<UsageKind, { readonly method: "key" | "oauth"; readonly signIn: SignInProvider }>

/** The connection method a paced integration's logins are: an API key for OpenCode Go, an OAuth sign-in for ChatGPT. */
export const loginMethodOf = (integrationID: string): "key" | "oauth" => KINDS[usageKindOf(integrationID)].method

/** Whose sign-in a paced-only pool's logins are, as its renew line names it. */
export const signInOf = (integrationID: string): SignInProvider => KINDS[usageKindOf(integrationID)].signIn

/** Whether a paced pool holds rate-limit resets the pool can claim: ChatGPT's Codex credits; OpenCode Go has none. */
export const holdsResets = (integrationID: string): boolean => usageKindOf(integrationID) === "chatgpt"
