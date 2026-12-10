// The prompt-cache lifetimes a session may ask for, and the default each role
// runs with, by provider: one table, read from the providers' data (each
// provider folder's data.ts `cache`, joined by provider/catalog.ts). The
// subagent tool's `cacheLifetime` (cmd/cache) chooses among what the child's
// provider offers; with none, the role's default stands. Changing a default is
// a change of that data alone.
//
// - A provider with no `cache` caches implicitly: a request cannot name a
//   lifetime, so none is offered.
// - A role's default is applied as its agent's `request.settings.cacheTTL`
//   (cmd/orchestrate), which the auth plugin writes only over a lifetime the
//   model's or provider's settings name; the main session's is `undefined`:
//   it keeps the provider's (scripts/daily.ts configures an hour).
import { PROVIDERS } from "./provider/catalog.ts"
import type { CacheLifetime } from "./provider/domain.ts"

export type { CacheLifetime } from "./provider/domain.ts"

/** The roles a default is kept for: the orchestration roles, and the session that starts them. */
export type LifetimeRole = "main" | "implementor" | "verifier" | "worker"

/** What each provider offers, by id; a provider absent here offers no choice. */
export const OFFERED: Readonly<Record<string, ReadonlyArray<CacheLifetime>>> = Object.fromEntries(
  PROVIDERS.flatMap((provider) => (provider.cache === undefined ? [] : [[provider.id, provider.cache.lifetimes] as const])),
)

/** Each provider's default per role, by id; `undefined` is the provider's own (configured) lifetime. */
export const DEFAULTS: Readonly<Record<string, Readonly<Record<LifetimeRole, CacheLifetime | undefined>>>> = Object.fromEntries(
  PROVIDERS.flatMap((provider) =>
    provider.cache === undefined
      ? []
      : [[provider.id, { main: undefined, implementor: provider.cache.role, verifier: provider.cache.role, worker: provider.cache.role }] as const],
  ),
)

/** The role's default on a provider; `undefined` keeps the provider's own. */
export const defaultLifetime = (providerID: string, role: LifetimeRole): CacheLifetime | undefined => DEFAULTS[providerID]?.[role]

/**
 * The lifetime an orchestration role's agent carries (`request.settings.cacheTTL`): an agent is not bound to one
 * provider and only a provider that offers a choice reads it, so it is the default of the first that offers one.
 */
export const roleLifetime = (role: Exclude<LifetimeRole, "main">): CacheLifetime | undefined =>
  Object.values(DEFAULTS).map((defaults) => defaults[role]).find((lifetime) => lifetime !== undefined)

/** A lifetime asked of a provider that does not offer it: the refusal names what it offers. */
export interface Unoffered {
  readonly asked: string
  readonly providerID: string
  readonly offered: ReadonlyArray<CacheLifetime>
  readonly message: string
}

/** The lifetime `asked` on `providerID`, or why it is refused. */
export const chooseLifetime = (providerID: string, asked: string): { readonly _tag: "Chosen"; readonly lifetime: CacheLifetime } | ({ readonly _tag: "Unoffered" } & Unoffered) => {
  const offered = OFFERED[providerID] ?? []
  const found = offered.find((each) => each === asked)
  if (found !== undefined) return { _tag: "Chosen", lifetime: found }
  const message =
    offered.length === 0
      ? `cacheLifetime "${asked}": ${providerID} offers no choice of cache lifetime; leave it out.`
      : `cacheLifetime "${asked}" is not offered by ${providerID}; it offers ${offered.map((each) => `"${each}"`).join(" or ")}.`
  return { _tag: "Unoffered", asked, providerID, offered, message }
}

/** The session metadata key a chosen lifetime is kept under: the auth plugin and the pool read it at each request. */
export const SESSION_LIFETIME_KEY = "cacheTTL"

/** A session's chosen lifetime, from its metadata; undefined when it chose none (the role's default stands). */
export const chosenLifetime = (metadata: unknown): CacheLifetime | undefined => {
  if (typeof metadata !== "object" || metadata === null) return undefined
  const value = (metadata as Record<string, unknown>)[SESSION_LIFETIME_KEY]
  return value === "5m" || value === "1h" ? value : undefined
}
