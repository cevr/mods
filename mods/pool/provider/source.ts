// What a provider's own reader serves the pool, in no provider's words: a paced
// pool's quota source (the quota RPC it reads, as an auth plugin would answer it,
// and where the hooks hand it what a response showed), the record of each login's
// refused token by its digest, and a login store's files and lock. A source keeps
// no token or key: a refused one is remembered by a digest only, to see it change.
import { Effect, Hash, Option, type Stream } from "effect"
import type { ClaimAnswer, QuotaReading, UnreadAnswer } from "../quota.ts"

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


/**
 * A login store's files and its lock, as its source reaches them: the disk and
 * SQLite in OpenCode, a memory double on the simulated world (`memory/slots.ts`).
 * Both keep the store's files laws.
 */
export interface SlotFiles {
  /** The entries of the directory at `path`; a failure when it cannot be read. */
  readonly names: (path: string) => Effect.Effect<ReadonlyArray<string>, unknown>
  /** The file at `path`, as text; a missing file fails with `{ code: "ENOENT" }`. */
  readonly read: (path: string) => Effect.Effect<string, unknown>
  /** The file at `path` replaced whole by `content`, mode 0600, its missing folders made (0700), or left as it was. */
  readonly write: (path: string, content: string) => Effect.Effect<void, unknown>
  /** The file at `path` gone; a missing file is gone already. */
  readonly remove: (path: string) => Effect.Effect<void, unknown>
  /**
   * One try at the store's lock: its release when taken, none while another holder has it; a failure when the lock
   * cannot be made or opened at all (a folder that cannot be written).
   */
  readonly tryLock: (dir: string) => Effect.Effect<Option.Option<Effect.Effect<void>>, unknown>
}
