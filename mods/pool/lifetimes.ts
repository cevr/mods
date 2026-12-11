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
import { flow, Option, Record, Schema } from "effect"
import { PROVIDERS } from "./provider/catalog.ts"
import { CacheLifetime } from "./provider/domain.ts"

export { CacheLifetime } from "./provider/domain.ts"

/** The roles a default is kept for: the orchestration roles, and the session that starts them. */
export type LifetimeRole = "main" | "implementor" | "verifier" | "worker"

/** A provider's default per role: none keeps the provider's own (configured) lifetime. */
export type RoleDefaults = Readonly<Record<LifetimeRole, Option.Option<CacheLifetime>>>

const offering = PROVIDERS.flatMap((provider) => Option.toArray(Option.map(Option.fromUndefinedOr(provider.cache), (cache) => ({ id: provider.id, cache }))))

/** What each provider that offers a choice offers, by id; a provider absent here offers none. */
export const OFFERED: Readonly<Record<string, ReadonlyArray<CacheLifetime>>> = Object.fromEntries(offering.map(({ id, cache }) => [id, cache.lifetimes]))

/** Each provider's default per role, by id. */
export const DEFAULTS: Readonly<Record<string, RoleDefaults>> = Object.fromEntries(
  offering.map(({ id, cache }) => {
    const role = Option.some(cache.role)
    return [id, { main: Option.none(), implementor: role, verifier: role, worker: role }]
  }),
)

/** The role's default on a provider; none keeps the provider's own. */
export const defaultLifetime = (providerID: string, role: LifetimeRole): Option.Option<CacheLifetime> =>
  Option.flatMap(Record.get(DEFAULTS, providerID), (defaults) => defaults[role])

/**
 * The lifetime an orchestration role's agent carries (`request.settings.cacheTTL`): an agent is not bound to one
 * provider and only a provider that offers a choice reads it, so it is the default of the first that offers one.
 */
export const roleLifetime = (role: Exclude<LifetimeRole, "main">): Option.Option<CacheLifetime> =>
  Option.firstSomeOf(Object.values(DEFAULTS).map((defaults) => defaults[role]))

/** What a lifetime asked of a provider comes to: the one chosen, or why it is refused (the refusal names what it offers). */
export const Choice = Schema.TaggedUnion({
  Chosen: { lifetime: CacheLifetime },
  Unoffered: { asked: Schema.String, providerID: Schema.String, offered: Schema.Array(CacheLifetime), message: Schema.String },
})
export type Choice = typeof Choice.Type

/** The refusal's words: what the provider offers, or that it offers no choice. */
const refusal = (providerID: string, asked: string, offered: ReadonlyArray<CacheLifetime>): string => {
  if (offered.length === 0) return `cacheLifetime "${asked}": ${providerID} offers no choice of cache lifetime; leave it out.`
  return `cacheLifetime "${asked}" is not offered by ${providerID}; it offers ${offered.map((each) => `"${each}"`).join(" or ")}.`
}

/** The lifetime `asked` on `providerID`, or why it is refused. */
export const chooseLifetime = (providerID: string, asked: string): Choice => {
  const offered = Option.getOrElse(Record.get(OFFERED, providerID), (): ReadonlyArray<CacheLifetime> => [])
  return Option.match(Option.fromUndefinedOr(offered.find((each) => each === asked)), {
    onSome: (lifetime) => Choice.cases.Chosen.make({ lifetime }),
    onNone: () => Choice.cases.Unoffered.make({ asked, providerID, offered, message: refusal(providerID, asked, offered) }),
  })
}

/** The session metadata key a chosen lifetime is kept under: the auth plugin and the pool read it at each request. */
export const SESSION_LIFETIME_KEY = "cacheTTL"

const decodeChosen = Schema.decodeUnknownOption(Schema.Struct({ [SESSION_LIFETIME_KEY]: CacheLifetime }))

/** A session's chosen lifetime, from its metadata; none when it chose none (the role's default stands). */
export const chosenLifetime = flow(
  decodeChosen,
  Option.map((chosen) => chosen[SESSION_LIFETIME_KEY]),
)
