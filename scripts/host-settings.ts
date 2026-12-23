// What daily (scripts/daily.ts) writes for a host, as values that load nothing else of daily: the hosts, the depth
// subagents nest to, Claude's cache lifetime and the pool's plugin entry. A test that plays an installed host reads
// its settings here, so it reaches these and not all daily stages and builds.
import { Option } from "effect"

/**
 * How deep subagents nest, as the fork's `experimental.subagent_depth` (owner, 2026-12-13: "as many sub-agents as the
 * pool allows"): the fork's literal "unbounded" (schema config/experimental.ts), under which depth never refuses a start
 * (core session/subagent-depth.ts `reached`), so the pool's holds are the only bound. The fork merges `experimental`
 * key by key across config documents, so a project's own `experimental` block keeps it.
 */
export const SUBAGENT_DEPTH = "unbounded"

/** The prompt-cache lifetimes Anthropic offers, as `settings.cache.ttl` writes them, in ms. */
const ANTHROPIC_CACHE_TTLS = { "5m": 5 * 60_000, "1h": 60 * 60_000 } as const

/** The prompt-cache lifetime daily sets for Claude (`providers.anthropic.settings.cache.ttl`). */
export const CLAUDE_CACHE_TTL: keyof typeof ANTHROPIC_CACHE_TTLS = "1h"

/**
 * The same lifetime in ms, for the pool's `cacheLifeMs`: while a session's cache lives the pool
 * keeps it on the login the cache is on, so the two must agree.
 */
export const CLAUDE_CACHE_LIFE_MS: number = ANTHROPIC_CACHE_TTLS[CLAUDE_CACHE_TTL]

/** A peer a host's pool reads over SSH: its name there, and the destination that reaches it on the tailnet. */
export interface Peer {
  readonly name: string
  readonly ssh: string
}

/** A further user of a host, whose server runs beside the first user's: the ports its plugins bind, and its name on the digest's page. */
export interface HostUser {
  readonly digestPort: number
  readonly mailPort: number
  readonly digestName: string
  /** Its name to the pool's peers: a lease one host name holds never refuses another ask by that name (mods/pool/lease.ts `taken`), so two servers under one name could both claim a reset. */
  readonly poolHost: string
}

/**
 * One of the owner's hosts: its name on the digest's page and among its peers, the peers its pool reads, and its
 * further users by OS user name. Any other user is the host's first, on the plugins' default ports under the host's name.
 */
export interface Member {
  readonly name: string
  readonly peers: ReadonlyArray<Peer>
  readonly users: ReadonlyMap<string, HostUser>
}

const NO_FURTHER_USERS: ReadonlyMap<string, HostUser> = new Map()

/**
 * The owner's hosts by host name (lower case, without `.local`; also each host's MagicDNS first label). Membership
 * alone gives a host mail on its tailnet address and the digest beside the others (`mailEntry`, `digestEntry`); a
 * host's pool reads only the peers its entry lists. A Map, so a host name such as `constructor` finds no member.
 *
 * - The MacBook and the Hetzner workbox (`bite-cristian-hel`) read each other, paired over SSH both ways (owner
 *   2026-12-03, "Yes, place the key"), the Mac reaching it as `bite-hel`. Having a peer to ask for the lease, hel
 *   claims resets on its own like the Mac (`poolEntry`).
 * - hel has a second user, `bite` (owner, 2026-12-22): Bite's own server, pool and logins, beside the first user's
 *   (Bite moved there from the old workbox, whose server is stopped for good, on 2026-12-23). The Mac's pool reads it
 *   as a peer of its own, `hel-bite`, over the SSH alias `bite-workbox`: the name the Mac's SSH config kept when Bite
 *   moved, which now reaches that user on hel. Loopback and the tailnet address are the host's, so no two of a host's
 *   users share a port (scripts/host-users.test.ts).
 * - Peering is symmetric, user by user: a server's pool reads exactly the servers that read it, a further user reading
 *   its host's `peers`. A peer that does not answer withholds every lease grant and makes the reader's Antigravity
 *   measure unknown, so an entry names only a server that runs and that its SSH reaches.
 * - The digest pages are peers the same way (`digestEntry`): the Mac's with each of hel's two, each on its own port.
 *   hel's two users are not peers of each other, in the pool or on the digest: a digest peer is found as another
 *   device of the tailnet, and they are one device.
 */
export const FLEET: ReadonlyMap<string, Member> = new Map([
  ["cristians-macbook-pro", { name: "macbook", peers: [{ name: "hel", ssh: "bite-hel" }, { name: "hel-bite", ssh: "bite-workbox" }], users: NO_FURTHER_USERS }],
  ["bite-cristian-hel", { name: "hel", peers: [{ name: "macbook", ssh: "cvr@cristians-macbook-pro" }], users: new Map([["bite", { digestPort: 8241, mailPort: 4197, digestName: "hel-bite", poolHost: "bite-cristian-hel-bite" }]]) }],
])

/** The name a host with an empty or unreadable host name goes by: never a member, and never empty (the pool refuses an empty `fleet.host`). */
export const UNKNOWN_HOST = "unknown-host"

/** A host name as daily uses it: the name itself, or `UNKNOWN_HOST` for one that is empty or only whitespace. */
export const hostLabel = (name: string): string => Option.getOrElse(Option.liftPredicate(name, (each) => each.trim() !== ""), () => UNKNOWN_HOST)

/** A host name as `FLEET` keys it: lower case, without `.local`. It is also the host's Tailscale host name. */
export const fleetKey = (host: string): string => host.toLowerCase().replace(/\.local$/, "")

/** The host's entry in `FLEET`; none for a host not listed. */
export const memberOf = (host: string): Option.Option<Member> => Option.fromUndefinedOr(FLEET.get(fleetKey(host)))

/** A host's further user of that name; none for its first user, or on a host not listed. */
export const hostUserOf = (host: string, user: string): Option.Option<HostUser> => Option.flatMap(memberOf(host), (member) => Option.fromUndefinedOr(member.users.get(user)))

/** A host's peers in `FLEET`; a host not listed has none. */
export const peersOf = (host: string): ReadonlyArray<Peer> => Option.match(memberOf(host), { onNone: () => [], onSome: (member) => member.peers })

/** A `FLEET` host's name on the digest's page; its host name when it is not listed. */
export const digestName = (host: string): string => Option.match(memberOf(host), { onNone: () => host, onSome: (member) => member.name })

/**
 * The pool's plugin entry: Claude's cache lifetime, and the login store as a source of logins when
 * `store` (its directory) exists. On one of the owner's hosts (`fleet`) it also paces OpenAI's
 * agents on the ChatGPT account's own measure, and OpenCode Go's (DeepSeek, GLM) on its key's own limits, a pool like
 * any other (a host with no Go key signed in has it with no account), and reads the host's peers. A member that reads no peer claims no
 * reset on its own (`resets.auto` false; a push's approved resets still go): it could ask no other host for the
 * provider's lease, and a carried login may be the same account another member claims on.
 * A host's further user reads the host's peers under its own name (`HostUser.poolHost`).
 */
export const poolEntry = (pool: string, store?: string, fleet?: { readonly host: string; readonly user: string }) => {
  const host = Option.map(Option.fromUndefinedOr(fleet), (each) => each.host)
  const named = Option.map(Option.flatMap(Option.fromUndefinedOr(fleet), (each) => hostUserOf(each.host, each.user)), (user) => user.poolHost)
  return {
    package: pool,
    options: {
      cacheLifeMs: CLAUDE_CACHE_LIFE_MS,
      ...Option.match(Option.fromUndefinedOr(store), { onNone: () => ({}), onSome: (dir) => ({ sources: [{ kind: "store", dir }] }) }),
      ...Option.match(host, {
        onNone: () => ({}),
        onSome: (name) => ({ paced: { openai: "openai", "opencode-go": "opencode-go" }, fleet: { host: Option.getOrElse(named, () => hostLabel(name)), peers: peersOf(name) } }),
      }),
      ...Option.match(Option.filter(host, (name) => Option.isSome(memberOf(name)) && peersOf(name).length === 0), {
        onNone: () => ({}),
        onSome: () => ({ resets: { auto: false } }),
      }),
    },
  }
}
