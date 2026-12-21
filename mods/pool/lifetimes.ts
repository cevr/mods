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
// - A role's session whose prompt has grown past the provider's `grown`
//   threshold earns its longer lifetime (`grownLifetime`): the pool writes it at
//   the session's next write that is paid anyway (accounts.ts `requestCache`).
import { Array as Arr, flow, Option, Record, Schema } from "effect"
import { PROVIDERS } from "./provider/catalog.ts"
import { CacheLifetime, type LifetimeRole } from "./provider/domain.ts"

export { CacheLifetime, type LifetimeRole } from "./provider/domain.ts"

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

/**
 * The subagents that hold the hour from their first request where their provider offers it (daily riff 2026-12-21):
 * a lifetime switch on a live cache writes the whole prompt again, and these wait on their own work past five minutes
 * often enough (about half their sessions) that the hour from the start costs less than the 5-minute default's
 * rewrites. The pool decides it at placement (cmd/pool/server.ts `cacheTerms`), before the session's first request.
 */
export const HOUR_AGENTS: ReadonlyArray<string> = ["implementor", "verifier"]

/** The lifetime a subagent of `agent` on `providerID` holds from its first request: the hour, for `HOUR_AGENTS` only. */
export const subagentLifetime = (providerID: string, agent: string): Option.Option<CacheLifetime> =>
  Option.filter(
    Option.some<CacheLifetime>("1h"),
    (hour) => HOUR_AGENTS.includes(agent) && Option.exists(Record.get(OFFERED, providerID), (offered) => offered.includes(hour)),
  )

/** Each lifetime a request can name, in ms. */
export const LIFETIME_MS: Readonly<Record<CacheLifetime, number>> = { "5m": 5 * 60_000, "1h": 60 * 60_000 }

/** The lifetime a session earns once its prompt reaches `atTokens` (ms): what the pool's `requestCache` reads. */
export interface Grown {
  readonly atTokens: number
  readonly lifeMs: number
}

/** The longer lifetime `agent`'s sessions on `providerID` earn once their prompt has grown; none for a role or provider the data names none for. */
export const grownLifetime = (providerID: string, agent: string): Option.Option<Grown> =>
  Option.fromUndefinedOr(PROVIDERS.find((provider) => provider.id === providerID)?.cache?.grown).pipe(
    Option.filter((grown) => grown.roles.some((role) => role === agent)),
    Option.map((grown): Grown => ({ atTokens: grown.atTokens, lifeMs: LIFETIME_MS[grown.lifetime] })),
  )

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

/** A step's prompt: its input, cache read and cache write tokens. The one sum the pool sizes a session by. */
export const promptSize = (tokens: { readonly input: number; readonly cacheRead: number; readonly cacheWrite: number }): number =>
  tokens.input + tokens.cacheRead + tokens.cacheWrite

/** A message of a session's context as the host's store keeps it, as far as its size is read. */
export type StoredMessage =
  | { readonly type: "compaction" }
  | { readonly type: "assistant"; readonly tokens: Option.Option<{ readonly input: number; readonly cache: { readonly read: number; readonly write: number } }> }
  | { readonly type: "other" }

type StoredAssistant = Extract<StoredMessage, { readonly type: "assistant" }>
const isAssistant = (message: StoredMessage): message is StoredAssistant => message.type === "assistant"

/**
 * The session's prompt size as its store keeps it: the newest assistant message's usage (`promptSize`), none when a
 * compaction came after it or none reported usage. It outlives the pool's memory: a restart or a pruned mark keeps it.
 */
export const storedSize = (messages: ReadonlyArray<StoredMessage>): Option.Option<number> =>
  Arr.findFirst(Arr.reverse(messages.slice(messages.findLastIndex((message) => message.type === "compaction") + 1)), (message) =>
    Option.flatMap(Option.liftPredicate(message, isAssistant), (assistant) => assistant.tokens),
  ).pipe(Option.map((tokens) => promptSize({ input: tokens.input, cacheRead: tokens.cache.read, cacheWrite: tokens.cache.write })))
