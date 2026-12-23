// When a session's prompt cache ends, as idle compaction's plugin answers it over its rpc: a call answers at that
// moment, judged on the facts and the clock a resume is judged on (idle.ts `atResume`), so who waits for a cache to
// expire waits on this answer and reads no clock of its own.
import { Schema } from "effect"

export const CacheEndQuery = Schema.Struct({ sessionID: Schema.String })

/** Why a session has no cache whose end can be waited on. */
export const NoCacheReason = Schema.Literals(["unreadable", "not-served", "no-request", "no-cache", "ttl-unknown"])
export type NoCacheReason = typeof NoCacheReason.Type

export const CacheEnd = Schema.Union([
  /** The lifetime of its last request's cache ended at `expiredAt` (epoch ms), with no request since `startedAt`. */
  Schema.Struct({ state: Schema.Literal("expired"), startedAt: Schema.Number, ttlMs: Schema.Number, expiredAt: Schema.Number }),
  /** It has no cache that ends: answered at once. */
  Schema.Struct({ state: Schema.Literal("none"), reason: NoCacheReason }),
])
export type CacheEnd = typeof CacheEnd.Type

/**
 * `ended({ sessionID })` answers once the session's cache has expired; a request made meanwhile moves the end, and the
 * call waits on for it. Asked in the session's own location: another location's copy answers `not-served`.
 */
export const CACHE_END = {
  id: "dotfiles-opencode.idle-compact.cache-end",
  methods: {
    ended: { input: Schema.toStandardSchemaV1(CacheEndQuery), output: Schema.toStandardSchemaV1(CacheEnd) },
  },
  events: {},
} as const
