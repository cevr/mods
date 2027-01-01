/**
 * The pool as an OpenCode server plugin. The composition root: it decodes the
 * options, builds the pool model (`@dotfiles/opencode-pool/model`) on its
 * outside systems (its `opencode/` and `store/` implementations), and answers
 * OpenCode's hooks with it.
 *
 * For each pooled provider it chooses the login each request goes out on
 * (`model.request` sets the credential header the provider's auth plugin
 * honours), holds a login its provider refuses, and turns a refused primary
 * request into an immediate retry on another login. Quota comes from the
 * provider's auth plugin over the quota RPC: a reading after each response,
 * the readings it publishes, and a sweep of the usage endpoint every few
 * minutes. Other mods read the pool over its own RPC
 * (`@dotfiles/opencode-pool/status`): `pace`, `status`, `session`, the
 * account one session is on, named by its login's label, `alerts`, and
 * `logins`, the login each of a session's recorded steps went out on (by its
 * assistant message), which the cache mod reads to name a step the pool moved.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `providers`: provider id to integration id, default the catalog's default integration to itself.
 *   Only a provider whose data places its requests in the pool (`admission.placement`) has an auth
 *   plugin that signs and confirms a placement. Other keys track the host's OAuth login; they cannot
 *   switch its credential.
 * - `sweepMinutes`: how often to read each login's usage; 0 turns it off. Default 10.
 * - `cacheLifeMs`: how long a session's prompt cache lives on the login it last
 *   used, in ms: the provider's cache lifetime (`settings.cache.ttl`). While it
 *   lives the session stays on that login unless the login is held. Default 5 minutes, the default provider's default; `bun run daily` sets it from
 *   the lifetime it gives that provider. A request whose agent sets its own lifetime
 *   (`request.settings.cacheTTL`, read through `ctx.agent.get`) keeps the
 *   session there for that lifetime instead, until the session comes back
 *   after that lifetime but within this one: its requests from that one on ask for
 *   this lifetime (`CACHE_TTL_HEADER`, which the auth plugin writes on the
 *   request's cache breakpoints) while each follows the last within it.
 * - `sources`: other stores whose logins join a pool beside OpenCode's own, read
 *   in place, never copied. Default none. Each is a login store of the provider
 *   whose host side has them (hosts.ts, its `stores`): its accounts join that
 *   provider's pool as `store:<label>`, the pool refreshes their tokens under
 *   the store's lock and the auth plugin takes them from it. `tokenURL` points a
 *   source's refresh elsewhere, for tests. That provider is then available
 *   without a login of OpenCode's own, as a configured provider is (unless the
 *   config disables it).
 * - `refreshOutageMinutes`: how long every refresh from a source must fail
 *   (a 429, a 5xx, no answer) before the `alerts` method names it as an
 *   outage. Default 10.
 *
 * - `paced`: providers whose active login the pool admits at the final send hook, provider
 *   id to integration id, default none. A paced pool that is not also placed
 *   reads its quota from its provider's own meter (its host side's `meter`,
 *   cmd/pool/<id>/host.ts says what it reads), not from an auth plugin's RPC,
 *   and the readings its responses' headers and frames carry.
 *   `usageURL` points the meter that takes it elsewhere and `usageURLs` one
 *   pool's usage read, for tests; `boxUpstreams` where a box's request of a
 *   provider goes upstream (cmd/pool/box-endpoint), for tests.
 * - A provider's own options stand under its id, each decoded by its host side
 *   (`options`; its host.ts says what they are): a malformed one stops the plugin.
 * - `fleet`: this host among the owner's others. `host` names it in its
 *   reports (default the machine's host name); `peers` are the other hosts,
 *   each `{ name, ssh }` with `ssh` the destination (`bite-workbox`,
 *   `cvr@cristians-macbook-pro`) that runs `@dotfiles/opencode-pool/ssh/report`
 *   there over SSH (`command` replaces the whole command, for tests);
 *   `pollSeconds` (default 30) is how often each is read (OpenCode runs the
 *   plugin once per directory it serves; the instances share one fleet in the
 *   plugin's storage, and each peer is read by one of them); an agent `started`
 *   counts `startCost` (default 0.005, half a percentage point of one account's
 *   week) on the pace here and on every peer for `settleMinutes` (default 10),
 *   until its spend shows in a reading. Default no peers. No host is the
 *   master of the resets: before a claim, a host asks each peer for the
 *   provider's lease over SSH (`@dotfiles/opencode-pool/ssh/lease`, the
 *   peer's `lease`). A claim the pool decided on its own is sent only once
 *   every peer granted it; with a peer that does not answer in 10 s, it is
 *   not sent (the claim's record says so) and goes again later, as any claim
 *   that did not go through. A push's claim passes over such a peer: the
 *   owner approved it with the push. A host just started lends nothing for 5 minutes, and none claims on
 *   a reading taken less than 5 minutes after a claim it sent or was told of.
 * - `resets`: work the accounts' rate-limit resets (`@dotfiles/opencode-pool/resets`).
 *   Default true. The owner approved every reset in hand ahead of time: the
 *   pool spends them on its own, every provider's alike, and never asks
 *   (`@dotfiles/opencode-pool/claim-rule`): first a reset about to expire
 *   unused (one expiring within a day goes on exhaustion or at its six-hour
 *   last call), then an exhausted account with running/held work, provided the
 *   reset frees it. A policy that keeps the deadline preserves the weekly cadence;
 *   one that restarts it waits for weekly exhaustion, then redeems promptly and
 *   restarts the weekly cadence.
 *   Every claim waits 30 minutes from its natural reset. Fresh stock schedules
 *   existing quota faster, without bypassing a hard limit. Refunds
 *   rebase the line only after a successful claim's fresh observed recovery.
 *   A later claim in the same cadence needs a fresh credit-count generation.
 *   The owner is notified once in the latest waiting session's tray.
 A claim the pool decides on its own is made only on the account's fields read in the last 15
 *   minutes and after its last claim (a window carried over from an older
 *   reading counts as unread), one at a time per account (its login, in any
 *   pool). Every claim, a push's too, is sent under one lock per provider
 *   after reading the account again, and only if that reading still finds it
 *   worth it; else it is recorded as not sent.
 *   `{ "auto": false }` works resets but claims none on its own; a push's
 *   approved resets still go. `true` is `{ "auto": true }`.
 *
 * - `unitCost`: what one queued orchestrate unit is taken to cost, as a share
 *   of one account's week, for a push's plan (`@dotfiles/opencode-pool/push`).
 *   Default 0.1.
 *
 * A push (`@dotfiles/opencode-pool/push`) is an owner-approved, time-boxed
 * spend plan: the `pool_push` tool (start, status, end, plan) starts one from
 * the owner's session, and the `push` RPC takes the same request, so a push
 * for a peer (`host`) runs there over SSH (`@dotfiles/opencode-pool/ssh/push`).
 * While one is active in its scope (a host, and a session's tree or a run),
 * the spend-evenly hold does not hold a start there until its approved resets
 * are spent; an account whose week is spent, or a start held for lack of
 * quota, has one of its resets claimed (the owner's approval: the fleet's
 * lease and the read before the send still apply). The sweep ends pushes past
 * their end or whose run closed (the status plugin's runs). The pool never
 * asks to start one. `resets` answers the forecast and the pushes on, for
 * the /pool pane.
 *
 * `started` records a new agent (orchestrate calls it once a subagent starts),
 * `report` answers a peer with this host's starts and its readings (never a
 * token), and `fleet` names each peer, its starts and, while it cannot be read,
 * since when and why, for the /pool pane. A peer's reading of a login this
 * pool lists replaces an older one held here. A peer that cannot be read is
 * logged once, and the pace goes on without it.
 *
 * - `limitsFile`: where the limit tally is kept (`@dotfiles/opencode-pool/limits`):
 *   what each model family costs in points of one account's limit per million
 *   tokens. Default `$XDG_STATE_HOME/opencode-pool/limits.json`. Each step's
 *   tokens count on the login it went out on (a paced provider's: the
 *   integration's active login), each reading closes a window period's row,
 *   each sweep writes the tally there, and a peer's report adds the tokens it
 *   sent on the same logins. `limits` answers the tally and its line.
 *
 * `alerts` names every store login whose refresh token the token endpoint
 * refused, with the slot file to sign it in to again, until its file holds
 * another login, and every source whose refreshes are out, with the
 * endpoint's last status, `server` and `retry-after`. The status mod's TUI
 * shows them in the sidebar and as a toast.
 */
import { hostname } from "node:os"
import { Agent, Integration, Plugin, Tool } from "@opencode/plugin/effect"
import type { ListCursor } from "@opencode/schema/session"
import { Array as Arr, Cause, Clock, Context, DateTime, Deferred, Duration, Effect, Exit, Layer, Match, Option, Queue, Record as Rec, Ref, Result, Schedule, Schema, Semaphore, Stream } from "effect"
import { type AccountsHeld, heldMessage, type ModelUnavailable, PoolId } from "@dotfiles/opencode-pool/account-pool"
import * as HoldWake from "@dotfiles/opencode-pool/hold-wake"
import { type HoldReason, type Pace, RequestHeld, requestHeldMessage, storeHeld, nextRetryAt } from "@dotfiles/opencode-pool/pace"
import { compactionRetry, deferRoute, HeldSend, refuseSend, type SendHold, sendHoldMessage, signInHold, stepIDOf, untilAdmitted, waitsInHook } from "@dotfiles/opencode-pool/refuse"
import { HANDOFF_HEADER, HOLD_STORE_RETRY_MS, Handoff, HandoffInput, rememberSentPlacement, sentPlacementOf } from "@dotfiles/opencode-pool/handoff"
import { CACHE_LIFE_MS, ttlMs, ttlOf } from "@dotfiles/opencode-pool/accounts"
import { chosenLifetime, grownLifetime, storedSize, subagentLifetime, type StoredMessage } from "@dotfiles/opencode-pool/lifetimes"
import { OUTAGE_AFTER_MS } from "@dotfiles/opencode-pool/alerts"
import * as SignInPage from "@dotfiles/opencode-pool/sign-in-page"
import { DEFAULTS, REPORT_METHODS } from "@dotfiles/opencode-pool/provider/catalog"
import { layerOf as providersOf, loginMethodOf, pacedProviderOf, signInOf, PROVIDERS, providerOf as registryProviderOf, SIGN_IN_SOURCES } from "@dotfiles/opencode-pool/provider/registry"
import { toUsage } from "@dotfiles/opencode-pool/provider/adapt"
import { AccountId, type Provider, type ProviderId, recordsOf, type ResetKey } from "@dotfiles/opencode-pool/provider/domain"
import { type SignInStatus, SpendStore, UsageStore, UsageStoreUnavailable, type Worth } from "@dotfiles/opencode-pool/provider/service"
import * as UsageStoreLive from "@dotfiles/opencode-pool/opencode/usage-store"
import * as SpendStoreLive from "@dotfiles/opencode-pool/opencode/spend-store"
import * as WorthLive from "@dotfiles/opencode-pool/provider/worth-layer"
import type { RefusedTokens, Source as UsageSource } from "@dotfiles/opencode-pool/provider/source"
import * as Model from "@dotfiles/opencode-pool/model"
import * as FleetStoreLive from "@dotfiles/opencode-pool/opencode/fleet"
import * as LedgerLive from "@dotfiles/opencode-pool/opencode/ledger"
import * as LoginsLive from "@dotfiles/opencode-pool/opencode/logins"
import * as SignInStatusLive from "@dotfiles/opencode-pool/opencode/sign-in-status"
import { migrate } from "@dotfiles/opencode-pool/opencode/migrate"
import * as OwnerLive from "@dotfiles/opencode-pool/opencode/owner"
import * as PushStoreLive from "@dotfiles/opencode-pool/opencode/pushes"
import * as WorkloadLive from "@dotfiles/opencode-pool/opencode/workload"
import { PUSH_DESCRIPTION, PushRequest, PushToolInput } from "@dotfiles/opencode-pool/push"
import * as Available from "@dotfiles/opencode-pool/available"
import * as QuotaLive from "@dotfiles/opencode-pool/opencode/quota"
import * as ResetsStoreLive from "@dotfiles/opencode-pool/opencode/resets"
import * as Records from "@dotfiles/opencode-pool/opencode/records"
import { quotaProtocol, type QuotaReading, rateLimitHeaderNames, type Refusal, regionWords } from "@dotfiles/opencode-pool/quota"
import { answeredText, byStatus, presentRefusal, type WireAnswer } from "@dotfiles/opencode-pool/provider/refusal"
import { OPTION_FIELDS } from "@dotfiles/opencode-pool/provider/catalog"
import { LeaseMessage } from "@dotfiles/opencode-pool/lease"
import type { Tokens } from "@dotfiles/opencode-pool/limits"
import * as LimitsLive from "@dotfiles/opencode-pool/opencode/limits"
import { FleetStore, type Ledger, type Limits, type Logins, type Owner, type Peers, type PushStore, Quota, type ResetsStore, type Workload } from "@dotfiles/opencode-pool/service"
import * as PeersLive from "@dotfiles/opencode-pool/ssh/peers"
import { LaunchRequest, LoginsQuery, type MoveAnswer, POOL_HAND, POOL_STATUS, SessionQuery, StartedQuery } from "@dotfiles/opencode-pool/status"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import type { Credential, Fleet, Meter, Started, Stores } from "./host.ts"
import { HOSTS, NO_ROOT, registerCredentialSource, type Root, type RootHost, liveRoot, StoreSource, type StoreReach } from "./hosts.ts"
import { STATUS } from "@dotfiles/opencode-status/status"
import { type PoolPath, UpstreamFailed } from "@dotfiles/opencode-pool/box-endpoint"
import { BOX_UPSTREAMS, boxModelOf, boxPrepareOf, decodeBoxClose, decodeBoxOpen, grantJson } from "./box-endpoint/upstreams.ts"
import { type BoxComposition, boxServices, type BoxServices, LIVE_BOX } from "./box-endpoint/compose.ts"
import { stepCost, usageReader, wireOf, type CatalogCost } from "./box-endpoint/usage.ts"

export { POOL_STATUS } from "@dotfiles/opencode-pool/status"

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
const HostSessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const HostMessageID = Schema.String.check(Schema.isStartingWith("msg_")).pipe(Schema.brand("Session.Message.ID"))
/** The host's answer for a session that does not exist (`Session.NotFoundError`); any other failure says nothing of the session. */
const isSessionNotFound = Schema.is(Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") }))

/** The request header that names the login a request goes out on. Its auth plugin strips it. */
export const CREDENTIAL_HEADER = "x-opencode-credential-id"

/**
 * The request header that names the lifetime a request's cache is written for
 * ("1h") when it is not the one its agent keeps: the provider's, once the
 * session has outlived its agent's own. Its auth plugin strips it and sets the
 * lifetime on the request's cache breakpoints.
 */
export const CACHE_TTL_HEADER = "x-opencode-cache-ttl"

/** A request's cache terms from its session and agent: the lifetime it keeps, and the longer one its session earns once grown. */
type CacheTerms = Pick<Model.PlaceInput, "cacheLifeMs" | "grown" | "promptTokens">

/**
 * An option that takes `fallback` when absent. A present value must decode.
 * `undefined` counts as absent: a host passing options in-process leaves an
 * unset one undefined, and a JSON config cannot write it.
 */
const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

const LoginStoreOption = Schema.Struct({
  kind: Schema.Literal("store"),
  dir: Schema.NonEmptyString,
  tokenURL: Schema.optional(Schema.String),
})

const PeerOption = Schema.Struct({
  name: Schema.NonEmptyString,
  ssh: Schema.NonEmptyString,
  command: Schema.optional(Schema.Array(Schema.String)),
})

const Positive = Schema.Finite.check(Schema.isGreaterThan(0))


const FleetOption = Schema.Struct({
  host: Schema.NonEmptyString.pipe(withDefault(hostname())),
  peers: Schema.Array(PeerOption).pipe(withDefault<ReadonlyArray<typeof PeerOption.Type>>([])),
  pollSeconds: Positive.pipe(withDefault(30)),
  settleMinutes: Positive.pipe(withDefault(Model.DEFAULT_FLEET.settleMs / 60_000)),
  startCost: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })).pipe(withDefault(Model.DEFAULT_FLEET.startCost)),
})

export const Options = Schema.Struct({
  providers: Schema.Record(Schema.String, PoolId).pipe(
    withDefault<Readonly<Record<string, PoolId>>>({ [DEFAULTS.integration]: PoolId.make(DEFAULTS.integration) }),
  ),
  sweepMinutes: Schema.Finite.pipe(withDefault(10)),
  cacheLifeMs: Schema.Finite.check(Schema.isGreaterThan(0)).pipe(withDefault(CACHE_LIFE_MS)),
  sources: Schema.Array(LoginStoreOption).pipe(withDefault<ReadonlyArray<typeof LoginStoreOption.Type>>([])),
  refreshOutageMinutes: Schema.Finite.check(Schema.isGreaterThan(0)).pipe(withDefault(OUTAGE_AFTER_MS / 60_000)),
  paced: Schema.Record(Schema.String, PoolId).pipe(withDefault<Readonly<Record<string, PoolId>>>({})),
  usageURL: Schema.optional(Schema.String),
  usageURLs: Schema.Record(Schema.String, Schema.String).pipe(withDefault<Readonly<Record<string, string>>>({})),
  boxUpstreams: Schema.Record(Schema.String, Schema.String).pipe(withDefault<Readonly<Record<string, string>>>({})),
  fleet: FleetOption.pipe(withDefault<typeof FleetOption.Type>(Schema.decodeSync(FleetOption)({}))),
  resets: Schema.Union([Schema.Boolean, Schema.Struct({ auto: Schema.Boolean.pipe(withDefault(true)) })]).pipe(
    withDefault<boolean | { readonly auto: boolean }>(true),
  ),
  limitsFile: Schema.optional(Schema.String),
  unitCost: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
})
export type Options = typeof Options.Type

/** Each provider's own options, under its id, as the catalog's option table defines them. */
const hostOptions = () => Schema.Struct(OPTION_FIELDS)

const SEND_HOLD_PREFIX = "held-send/"
/** A refusal's body as the provider's error envelope writes it, read for its error type alone. */
const readErrorType = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ type: Schema.String }) })))
const SEND_HOLD_RETENTION_MS = 24 * 60 * 60 * 1000
const sendHoldKey = (sessionID: string) => `${SEND_HOLD_PREFIX}${sessionID}`
const decodeSendHold = Schema.decodeUnknownEffect(HeldSend)
const sendHoldOf = Schema.decodeUnknownOption(HeldSend)
const frameType = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.String })))
const encodeRefusal = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String, error: Schema.Struct({ type: Schema.String, message: Schema.String }) })),
)
/**
 * The pool's refusal as the provider's error envelope, its status kept: the host reads `message` as the turn's end. Not
 * to be retried by itself: a retry is the pool's to grant (its `retry` hook), and with every account held it places none.
 */
const REFUSAL_TYPE = new Map([[401, "authentication_error"]])
// `retry`: whether the host sends the request again; one sent again on a host with a Step meets the pool before it goes
// out, and the pool holds that Step until its hold ends.
/** A region refusal in the pool's words, the provider by its id, with when the pool learned it. */
const unavailableMessage = (providerID: string, unavailable: ModelUnavailable) =>
  `${regionWords(providerID, unavailable.model)} (learned ${DateTime.formatIso(DateTime.makeUnsafe(unavailable.learnedAt))})`
const heldResponse = (status: number, message: string, retry: boolean) =>
  new Response(encodeRefusal({ type: "error", error: { type: REFUSAL_TYPE.get(status) ?? "rate_limit_error", message } }), {
    status,
    headers: { "content-type": "application/json", "x-should-retry": String(retry) },
  })
type SendScope = { readonly sessionID: string; readonly providerID: string; readonly kind: Model.PlaceInput["kind"]; readonly model?: string; readonly stepID?: string }
const publicHeldSend = (hold: HeldSend): HeldSend => HeldSend.make({
  sessionID: hold.sessionID,
  providerID: hold.providerID,
  reasonCode: hold.reasonCode,
  retryAt: hold.retryAt,
  ...Option.match(Option.fromUndefinedOr(hold.stepID), { onNone: () => ({}), onSome: (stepID) => ({ stepID }) }),
  ...Option.match(Option.fromUndefinedOr(hold.signIn), { onNone: () => ({}), onSome: (signIn) => ({ signIn }) }),
})

const liftCopiesKey = Symbol.for("dotfiles-opencode.pool.lift-copies")
const isCopies = (value: unknown): value is Set<(request: Model.LiftRequest) => void> => value instanceof Set
/**
 * Every live pool copy in this process, told of a lift by hand another copy made: each keeps its own pool in memory,
 * so each folds the same lift (quietly: the copy that made it logged it) and wakes what waited on it. On `globalThis`
 * as the wake bells are.
 */
const liftCopies = (): Set<(request: Model.LiftRequest) => void> =>
  Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, liftCopiesKey)), (property) =>
      Option.liftPredicate(property.value, isCopies),
    ),
    () => {
      const fresh = new Set<(request: Model.LiftRequest) => void>()
      Object.defineProperty(globalThis, liftCopiesKey, { value: fresh })
      return fresh
    },
  )

const wakeBellsKey = Symbol.for("dotfiles-opencode.pool.hold-wake-bells")
const isBells = (value: unknown): value is Set<() => void> => value instanceof Set
/**
 * The wake scanner of every live pool copy in this process, rung when a row it may wake is written. On `globalThis`
 * like the hold authority: a reload evaluates the module again while the old copy's scanner may still run, and a
 * copy whose location closes leaves the others to wake its rows.
 */
const wakeBells = (): Set<() => void> =>
  Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(globalThis, wakeBellsKey)), (property) =>
      Option.liftPredicate(property.value, isBells),
    ),
    () => {
      const fresh = new Set<() => void>()
      Object.defineProperty(globalThis, wakeBellsKey, { value: fresh })
      return fresh
    },
  )

/** The outside systems the model runs on. */
export type Externals = Logins | Quota | Ledger | Peers | FleetStore | ResetsStore | Owner

/**
 * Whose rate-limit resets each pool holds, when `resets` is on, under the
 * name its provider's data says they are stored by (`ResetPolicy.key`): the
 * pool the catalog's default integration is placed on, and each pool paced by
 * a meter whose provider gives resets. Another placed pool, and a pool whose
 * provider gives none, is absent, so the pool claims none. No provider is
 * named here: the key is the provider's data.
 */
export const resetsOf = (options: Options): Readonly<Record<string, ResetKey>> => {
  if (!options.resets) return {}
  const resets: Record<string, ResetKey> = {}
  const hold = (pool: string, provider: Option.Option<Provider>) => {
    for (const policy of Option.toArray(Option.flatMap(provider, (each) => Option.fromUndefinedOr(each.reset)))) resets[pool] = policy.key
  }
  for (const [integration, pool] of Object.entries(options.providers).filter(([placed]) => placed === DEFAULTS.integration)) hold(pool, registryProviderOf(PROVIDERS, integration))
  for (const pool of pacedPools(options)) hold(pool, Option.some(pacedProviderOf(pool)))
  return resets
}

/** Whether the pool claims resets on its own: `resets: true` or `{ auto: true }`; `false` works none, so it claims none. */
export const autoClaimsOf = (options: Pick<Options, "resets">): boolean =>
  options.resets === true || (options.resets !== false && options.resets.auto)

/** The pools paced only, never placed: each reads its provider's own meter (`usageKindOf`). */
/** The provider whose usage a pool's readings are: a paced pool's meter's, else the provider the pool's integration is. */
const providerOfPool = (options: Options) => (pool: PoolId): Option.Option<ProviderId> =>
  Option.orElse(
    Option.map(Option.liftPredicate(pool, (id) => pacedPools(options).includes(id)), (id) => pacedProviderOf(id).id),
    () => Option.map(registryProviderOf(PROVIDERS, pool), (provider) => provider.id),
  )

/**
 * The pool's Quota, every usage it takes kept in the usage store under the pool's
 * provider, the login and each window: a fresh read and each reading published.
 * The store failing loses the record, never the reading.
 */
const recordingUsage = (providerOfPool: (pool: PoolId) => Option.Option<ProviderId>) =>
  Layer.effect(
    Quota,
    Effect.gen(function* () {
      const quota = yield* Quota
      const store = yield* UsageStore
      const record = (pool: PoolId, credentialID: string, reading: QuotaReading) =>
        Option.match(Option.all({ provider: providerOfPool(pool), account: Option.map(Option.liftPredicate(credentialID, (id) => id !== ""), AccountId.make) }), {
          onNone: () => Effect.void,
          onSome: ({ provider, account }) => Effect.ignore(store.record(recordsOf(provider, account, toUsage(reading)))),
        })
      return Quota.of({
        ...quota,
        usage: (pool, credentialID) =>
          Effect.tap(quota.usage(pool, credentialID), (read) => Result.match(read, { onSuccess: (reading) => record(pool, credentialID, reading), onFailure: () => Effect.void })),
        readings: (pool) => Stream.tap(quota.readings(pool), (published) => record(pool, published.credentialID, published.reading)),
      })
    }),
  )

const pacedPools = (options: Options): ReadonlyArray<PoolId> => {
  const placed = new Set(Object.values(options.providers))
  return [...new Set(Object.values(options.paced))].filter((pool) => !placed.has(pool))
}

/** A paced login's refused token as the host's storage keeps it, for every copy: its digest, and the row's rev. */
const RefusedToken = Schema.Struct({ token: Schema.Finite, rev: Schema.Finite })
const readRefusedToken = Schema.decodeUnknownOption(RefusedToken)

/** The parts of the host sides that are a provider's own, each with its provider's id, in the list's order. */
const sidesOf = () => {
  const meters: Array<{ readonly id: string; readonly meter: Meter }> = []
  const refusals: Array<{ readonly id: string; readonly refusal: (answer: WireAnswer) => Refusal }> = []
  const signers: Array<{ readonly id: string; readonly sign: (request: Request, credential: Credential) => boolean }> = []
  const stores: Array<{ readonly stores: Stores<StoreSource, StoreReach>; readonly integration: string }> = []
  for (const side of HOSTS) {
    if ("stores" in side) stores.push({ stores: side.stores, integration: side.provider.integrations[0] })
    if ("meter" in side) meters.push({ id: side.provider.id, meter: side.meter })
    refusals.push({ id: side.provider.id, refusal: side.refusal })
    if ("sign" in side) signers.push({ id: side.provider.id, sign: side.sign })
  }
  return { meters, refusals, signers, stores }
}
const SIDES = sidesOf()
/** The meters of the host sides that have one. */
const METERS = SIDES.meters
/** Each host side's refusal reader: its wire answer in the pool's terms. */
const REFUSALS = SIDES.refusals
/** The direct request signers of the host sides that have one. */
const SIGNERS = SIDES.signers

/** Where the host's storage keeps a refused token: under the first meter's key, which every meter shares (stored: never renamed). */
const REFUSED_TOKEN_PREFIX = Option.getOrElse(Option.map(Arr.head(METERS), (first) => first.meter.refusedKey), () => "refused/")

/** The refused tokens in the host's storage: one record for every copy of the plugin, written once (`setIf`). */
const sharedRefusedTokens = (storage: Plugin.Context["storage"]): RefusedTokens => {
  const keyOf = (credentialID: string) => `${REFUSED_TOKEN_PREFIX}${credentialID}`
  const read = (credentialID: string) => Effect.map(storage.get(keyOf(credentialID)), readRefusedToken)
  return {
    get: (credentialID) => Effect.map(read(credentialID), Option.map((row) => row.token)),
    refuse: (credentialID, token) =>
      Effect.flatMap(read(credentialID), (row) => {
        if (Option.exists(row, (kept) => kept.token === token)) return Effect.succeed(false)
        // Written only into an absent row, or over the rev read: of copies racing, one records it.
        return Option.match(row, {
          onNone: () => storage.setIf(keyOf(credentialID), { token, rev: 1 }),
          onSome: (kept) => storage.setIf(keyOf(credentialID), { token, rev: kept.rev + 1 }, kept.rev),
        })
      }),
    clear: (credentialID) => storage.remove(keyOf(credentialID)),
  }
}

/** An RPC's input as the host hands it over, before any decode. */
type Unread = Parameters<ReturnType<typeof Schema.decodeUnknownOption<typeof Schema.Json>>>[0]

/** The first reading one of the meters' readers finds, if any: a response or frame carries one meter's readings at most. */
const firstReading = <F,>(readers: ReadonlyArray<Option.Option<F>>, read: (reader: F) => Option.Option<QuotaReading>): QuotaReading | undefined =>
  Option.getOrUndefined(Arr.findFirst(readers, (reader) => Option.flatMap(reader, read)))

/**
 * What a refusal of the provider's request is, as its host side reads the answer (a route the catalog does not know,
 * as the first side reads it): the pool core reads no status code or error name. A provider no side serves maps as
 * every provider did before the seam (`presentRefusal`), a 429 holding the model alone.
 */
const refusalOf = (providerID: string) =>
  Option.getOrElse(
    Option.match(registryProviderOf(PROVIDERS, providerID), {
      onSome: (provider) => Arr.findFirst(REFUSALS, (each) => each.id === provider.id),
      onNone: () => Arr.head(REFUSALS),
    }).pipe(Option.map((each) => each.refusal)),
    () => presentRefusal(byStatus),
  )

/** The meter a paced pool reads: its provider's (`pacedProviderOf`). */
const meterOf = (pool: string) => Arr.findFirst(METERS, (each) => each.id === pacedProviderOf(pool).id)
/** The direct request signer a paced pool uses, when its provider signs requests in this plugin (`Side.sign`). */
const signerOf = (pool: string) => Arr.findFirst(SIGNERS, (each) => each.id === pacedProviderOf(pool).id)

/**
 * A login of the pool's integration as the host resolves it, refreshed when it is about to expire: none when the
 * integration lists no such credential.
 */
const credentialOf = (ctx: Plugin.Context, pool: PoolId) => (credentialID: string) =>
  ctx.integration.get({ integrationID: Integration.ID.make(pool) }).pipe(
    Effect.map((integration) => Arr.findFirst(integration.data.connections, (found) => found.type === "credential" && found.id === credentialID)),
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeedNone,
      onSome: (connection) => ctx.integration.connection.resolve(connection).pipe(Effect.map(Option.fromNullishOr)),
    })),
  )

/** Where a directly signed request carries its login: an HTTP request's headers, or a socket's handshake. */
interface Carrier {
  readonly header: (name: string) => Option.Option<string>
  readonly drop: (name: string) => void
  /** Signs it with the login (and remembers which it goes out on); false when the signer cannot sign that credential. */
  readonly sign: (signer: { readonly sign: (request: Request, credential: Credential) => boolean }, credential: Credential, credentialID: string) => boolean
}

/** A handshake's headers are signed as a request's (`Carrier`): the signer reads only its headers, never this address. */
const SOCKET_SIGNING_URL = "https://socket-handshake.invalid/"

/** A placement's hold before a request records it (`recordUnplaced`): the pool's words, its reason code and its time. */
interface Unplaced {
  readonly reason: string
  readonly code: HoldReason
  readonly retryAt: number
}

/** The usage sources of the paced pools, by pool: each its provider's meter (`meterOf`). */
const usageSources = (ctx: Plugin.Context, options: Options, host: StoreHost) =>
  Effect.gen(function* () {
    const sources = new Map<PoolId, UsageSource>()
    const refused = sharedRefusedTokens(ctx.storage)
    const fetch = Option.fromNullishOr(host.source.fetch)
    for (const pool of pacedPools(options)) {
      for (const { meter } of Option.toArray(meterOf(pool))) {
        const url = Option.orElse(Option.map(Arr.findFirst(Object.entries(options.usageURLs), ([name]) => name === pool), ([, named]) => named),
          () => Option.filter(Option.fromUndefinedOr(options.usageURL), () => meter.takesUsageURL))
        sources.set(pool, yield* meter.make({ credential: credentialOf(ctx, pool), pool, host: options.fleet.host, refused, url, fetch }))
      }
    }
    return sources
  })

/** The host side whose login stores the `sources` option names, with its pool: the one its provider's first integration is placed on. */
const storeSide = (options: Options) =>
  Arr.head(SIDES.stores).pipe(
    Option.flatMap((side) => Option.map(Option.filter(Option.fromUndefinedOr(options.providers[side.integration]), () => Object.hasOwn(options.providers, side.integration)), (pool) => ({ ...side, pool }))),
  )

/** The pool a login store's accounts join: none when its provider is not placed. */
const storePool = (options: Options): PoolId | undefined => Option.getOrUndefined(Option.map(storeSide(options), (side) => side.pool))

/**
 * The login stores the options name, each read in place. One per directory per
 * process. Each logs its refreshes to the host's log through `context`.
 */
const storeSources = (options: Options, context: Context.Context<never>, host: StoreHost): ReadonlyArray<StoreSource> =>
  Option.match(storeSide(options), {
    onNone: () => [],
    onSome: (side) => options.sources.map((source) => side.stores.make({ dir: source.dir, tokenURL: Option.fromUndefinedOr(source.tokenURL), context, reach: host.source })),
  })

/**
 * What the login stores reach outside the plugin: in OpenCode the disk, this
 * process, the network and the process-wide registry the auth plugin reads
 * (`LIVE_STORE_HOST`); on the simulated world, the world's.
 */
export interface StoreHost {
  /** What each source reaches: its files and lock, its process, its fetch (a meter's usage endpoint's too). */
  readonly source: StoreReach
  /** Registers a source with the auth plugin for an integration; the returned function removes it. */
  readonly register: (integrationID: string, source: StoreSource) => () => void
}

export const LIVE_STORE_HOST: StoreHost = { source: {}, register: registerCredentialSource }

/** The outside reader the root is made with (hosts.ts `Root`): what the live one needs of the host, its files and paths. */
export type { Root, RootHost }

/**
 * The outside systems as OpenCode provides them: its integrations, the auth plugins' quota RPC, the plugin's
 * storage; the fleet's peers as `peers` reaches them (over SSH in OpenCode, `PeersLive.layer`).
 */
export const liveWith = (
  peers: (configured: Options["fleet"]["peers"]) => Layer.Layer<Peers>,
  holds = LedgerLive.holdAuthority(),
) => {
  // The priced steps and the tally's requests, read and decoded once for every copy of the plugin in this process,
  // and written by one writer of its own (opencode/records.ts).
  const records = Records.make()
  const fleetAuthority = FleetStoreLive.authority()
  return (
    ctx: Plugin.Context,
    options: Options,
    sources: ReadonlyArray<StoreSource>,
    meters: ReadonlyMap<PoolId, UsageSource>,
  ): Layer.Layer<Externals | Limits | PushStore | Workload | SignInStatus | SpendStore | Worth> => {
    const pools = new Set([...Object.values(options.providers), ...Object.values(options.paced)])
    // The integration's logins and their connection status, as the plugin reaches them.
    const integration = {
      connections: (pool: PoolId) =>
        ctx.integration.get({ integrationID: Integration.ID.make(pool) }).pipe(Effect.map((integration) => integration.data.connections)),
      status: (pool: PoolId, connection: Parameters<typeof ctx.integration.connection.status>[0]["connection"], status: Parameters<typeof ctx.integration.connection.status>[0]["status"]) =>
        ctx.integration.connection.status({ integrationID: pool, connection, status }),
    }
    const storage = ctx.storage
    const stores = records(storage)
    // The kept usage, one for the Quota that records into it and for Worth; the kept tokens in the host's file beside the tally's.
    const usage = UsageStoreLive.layer(storage, { shared: true })
    const spends = SpendStoreLive.beside(options.limitsFile ?? LimitsLive.defaultPath())
    // State an older pool wrote names store logins by their legacy id: renamed before anything reads it.
    return Layer.unwrap(Effect.as(migrate(storage), Layer.mergeAll(
      // An older pool's one key per step or request is folded into chunks in the background, a page at a time.
      Layer.effectDiscard(Effect.forkScoped(stores.fold([...pools]))),
      // The tally, pricing a completed agent by what Worth says it was worth (opencode/limits.ts `worthCosts`); by its own fit only
      // where the kept spends cannot be read. What a token is worth, over both stores, is shown in the limits' answer too.
      // A span in which a peer sent on an account without telling its tokens by kind is blind: its intervals are marked, never fitted.
      LimitsLive.layer(storage, options.limitsFile ?? LimitsLive.defaultPath(), stores.uses).pipe(Layer.provideMerge(
        WorthLive.layer(PROVIDERS, (provider) =>
          Effect.map(FleetStoreLive.blind(ctx.storage), (spans) =>
            spans.filter(({ pool }) => Option.contains(providerOfPool(options)(PoolId.make(pool)), provider)).map(({ account, from, to }) => ({ account, from, to })),
          ),
        ).pipe(Layer.provideMerge(Layer.merge(usage, spends))),
      )),
      LoginsLive.layer(
        integration,
        (pool) => (pool === storePool(options) ? sources.map(LoginsLive.storeSource) : []),
        loginMethodOf,
      ),
      // The host's sign-in status on those logins, as the pool tells it.
      SignInStatusLive.layer(integration),
      recordingUsage(providerOfPool(options)).pipe(Layer.provide(Layer.merge(QuotaLive.layer((pool) => {
        const paced = meters.get(pool)
        if (paced !== undefined) return paced.rpc
        const client = ctx.rpc(quotaProtocol(pool))
        return {
          reading: (input) => client.reading(input),
          usage: (input) => client.usage(input),
          claim: (input) => client.claim(input),
          published: client.events.subscribe("reading"),
        }
      }), usage))),
      LedgerLive.layer(storage, stores.steps, holds),
      peers(options.fleet.peers),
      // The plugin's storage is the host's: every instance of the plugin reads the same fleet.
      // It keeps a peer's tokens by kind in the host's SpendStore, and tells its own from there.
      FleetStoreLive.layer(ctx.storage, fleetAuthority, { host: options.fleet.host, providers: PROVIDERS.map((provider) => provider.id) }).pipe(Layer.provide(spends)),
      // And the same resets, so a hold is worked once on the host.
      ResetsStoreLive.layer(ctx.storage),
      OwnerLive.layer(questionsHost(ctx)),
      // The pushes are the host's too: a push started in one project covers its scope in all of them.
      PushStoreLive.layer(ctx.storage),
      // The host's load, and the orchestrate runs of this directory from the status plugin (reached at each call: it may start after the pool).
      WorkloadLive.layer(() => Effect.suspend(() => ctx.rpc(STATUS).status({}))),
    )))
  }
}

/** The outside systems as OpenCode provides them, the peers over SSH. */
export const live = liveWith(PeersLive.layer, LedgerLive.processHoldAuthority())

/** The questions plugin's RPC and the host's sessions, as the pool tells the owner through them. */
const questionsHost = (ctx: Plugin.Context): OwnerLive.Host => {
  // Reached at each call, not at setup: the questions plugin may start after the pool.
  const client = () => ctx.rpc(QUESTIONS)
  return {
    askFor: (input) => Effect.suspend(() => client().askFor({ ...input, options: [...input.options] })),
    asked: (input) => Effect.suspend(() => client().asked(input)),
    withdrawFor: (input) => Effect.suspend(() => client().withdrawFor(input)),
    changed: Stream.suspend(() => client().events.subscribe("changed")),
    parentOf: (sessionID) => ctx.session.get({ sessionID: sessionID as SessionID }).pipe(Effect.map((session) => session.parentID)),
  }
}

/** How many started steps' models are held at most until their steps end. */
const STEP_MODELS = 1_000
/** The most models `pool_available` asks of by default: the newest a session stepped on. */
const RECENT_MODELS = 6
/** The most sessions whose newest retried request's kind is kept, the oldest forgotten first. */
const REQUEST_KINDS = 1_000

/** The events that end a session's execution: the session goes idle on each, but an interruption for a shutdown. */
const EXECUTION_ENDED = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0)

/** A step's tokens as the host's event carries them (`TokenUsage.Info`), output with its reasoning; none when it carries none. */
export const tokensOf = (tokens: unknown): Tokens | undefined => {
  if (!isRecord(tokens)) return undefined
  const cache = isRecord(tokens.cache) ? tokens.cache : {}
  return {
    input: count(tokens.input),
    output: count(tokens.output) + count(tokens.reasoning),
    cacheRead: count(cache.read),
    cacheWrite: count(cache.write),
  }
}

/** The first sweep waits a moment so the providers' auth plugins have set up. */
const FIRST_SWEEP = "1 second"

/**
 * The plugin on `externals`: the live systems in OpenCode, test layers in the
 * seam tests. `externals` gets the store sources the options name, so the
 * plugin registers with the auth plugin exactly the sources the pool lists.
 */
export const make = <R = never,>(
  externals: (
    ctx: Plugin.Context,
    options: Options,
    sources: ReadonlyArray<StoreSource>,
    meters: ReadonlyMap<PoolId, UsageSource>,
  ) => Layer.Layer<Externals>,
  storeHost: StoreHost = LIVE_STORE_HOST,
  sendRecords = LedgerLive.holdAuthority().lock,
  root: Root<R> = NO_ROOT,
  box: BoxComposition = LIVE_BOX,
) =>
  Plugin.define({
    id: "dotfiles-opencode.pool",
    effect: Effect.fn("Pool.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which. Each provider's own
      // options stand under its id, as its host side reads them.
      const [options, own] = yield* Effect.all([Schema.decodeUnknownEffect(Options)(ctx.options), Schema.decodeUnknownEffect(hostOptions())(ctx.options)]).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.pool: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      // The established signing path of a provider whose data places its requests in the pool supplies its own final
      // decision. Every other tracked route (including aliases) uses the host hooks.
      const signed = (providerID: string) =>
        Option.exists(registryProviderOf(PROVIDERS, providerID), (provider) => provider.admission.placement === "pool") && Object.hasOwn(options.providers, providerID)
      const directSigned = (providerID: string) =>
        !signed(providerID) && Object.hasOwn(options.paced, providerID) && Option.isSome(signerOf(options.paced[providerID]))
      const placed = (providerID: string) => signed(providerID) || directSigned(providerID)
      const placedPaced = Object.fromEntries(Object.entries(options.paced).filter(([providerID]) => directSigned(providerID)))
      const poolIDs = new Set<string>([...Object.values(options.providers), ...Object.values(options.paced)])
      const hasDirectLogin = (poolID: PoolId) =>
        ctx.integration.get({ integrationID: Integration.ID.make(poolID) }).pipe(
          Effect.map((integration) =>
            integration.data.connections.some((connection) => connection.type === "credential" && connection.method === loginMethodOf(poolID)),
          ),
          Effect.orElseSucceed(() => false),
        )
      const tracked = (providerID: string) => Option.orElse(
        Option.filter(Option.fromUndefinedOr(options.providers[providerID]), () => Object.hasOwn(options.providers, providerID)),
        () => Option.filter(Option.fromUndefinedOr(options.paced[providerID]), () => Object.hasOwn(options.paced, providerID)),
      )
      const lastLogin = new Map<string, string>()
      const noLogin = { ok: true, measured: false, tracking: "not-tracked-no-pool-login", reason: "not tracked: no pool login" } satisfies Pace
      const loginOf = (integrationID: string) => ctx.integration.connection.active(integrationID).pipe(
        Effect.map((connection) => {
          const selected = Option.fromUndefinedOr(connection)
          if (Option.isNone(selected)) return { active: false, id: Option.fromUndefinedOr(lastLogin.get(integrationID)) }
          const value = selected.value
          if (value.type === "credential" && value.method === loginMethodOf(integrationID)) {
            lastLogin.set(integrationID, value.id)
            return { active: true, id: Option.some<string>(value.id) }
          }
          lastLogin.delete(integrationID)
          return { active: false, id: Option.none<string>() }
        }),
      )
      // The plugin's context carries the host's loggers.
      const sources = storeSources(options, yield* Effect.context<never>(), storeHost)
      const meters = yield* usageSources(ctx, options, storeHost)
      /** Each paced account whose meter cannot be read, by pool, in the status's words (its meter's `unreadableText`). */
      const unreadableMeters = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const found: Array<{ readonly pool: string; readonly credentialID: string; readonly text: string }> = []
        for (const [pool, source] of meters)
          for (const meter of yield* Option.getOrElse(Option.fromUndefinedOr(source.unreadable), () => Effect.succeed([])))
            for (const { meter: own } of Option.toArray(meterOf(pool)))
              for (const said of Option.toArray(Option.fromUndefinedOr(own.unreadableText))) found.push({ pool, credentialID: meter.credentialID, text: said(meter, now) })
        return found
      })
      /** A push's text with each meter that cannot be read under the pool it names. */
      const withMeters = (text: string) =>
        Effect.map(unreadableMeters, (found) =>
          [text, ...found.filter(({ pool }) => text.includes(`Pool ${pool}`)).map(({ pool, credentialID, text: said }) => `Pool ${pool} / ${credentialID}: ${said}.`)].join("\n"))
      // The pool model starts from its ledger, a week of priced steps (~190k entries on the workbox, a scan of tens
      // of seconds at its load, in each location). The host activates a location's plugins one after another and
      // serves no provider or model until all have, so the model builds off that path: the plugin's hooks, tools and
      // RPCs are in place at once and each waits for the model, a request's placement too. A model that cannot be
      // built fails every one of them.
      const ready = yield* Deferred.make<Model.Pool["Service"]>()
      // One FleetStore shared between the pool model and the host sides' fleet view: resolves as soon as
      // `externals` builds, before the ledger scan finishes, so their reads do not wait on the ledger.
      const fleetReady = yield* Deferred.make<FleetStore["Service"]>()
      // The host's SpendStore, once the pool's Layer is built (none where its externals keep no spends): a host side
      // keeps the spends of its own agents through it.
      const spendsReady = yield* Deferred.make<Option.Option<SpendStore["Service"]>>()
      const spendStore = Effect.flatMap(Deferred.await(spendsReady), Option.match({
        onNone: () => Effect.fail(new UsageStoreUnavailable({ message: "this pool keeps no spends" })),
        onSome: (store) => Effect.succeed(store),
      }))
      const keptSpends = SpendStore.of({
        record: (spends) => Effect.flatMap(spendStore, (store) => store.record(spends)),
        since: (provider, since) => Effect.flatMap(spendStore, (store) => store.since(provider, since)),
        byIds: (provider, ids, since) => Effect.flatMap(spendStore, (store) => store.byIds(provider, ids, since)),
        accounts: (provider, since) => Effect.flatMap(spendStore, (store) => store.accounts(provider, since)),
        revision: (provider) => Effect.flatMap(spendStore, (store) => store.revision(provider)),
      })
      let active = true
      yield* Effect.addFinalizer(() => Effect.sync(() => { active = false }))
      const withPool = <A, E, R>(use: (pool: Model.Pool["Service"]) => Effect.Effect<A, E, R>) =>
        Deferred.await(ready).pipe(Effect.flatMap(use))

      // The fleet as a host side sees it: read without waiting on the ledger's scan, its busy sessions told to the pool.
      const fleet: Fleet = {
        host: options.fleet.host,
        read: Effect.gen(function* () {
          const fleetStore = yield* Deferred.await(fleetReady)
          const state = yield* fleetStore.read
          const polled = yield* Deferred.poll(ready)
          const ownBusy = yield* Option.match(polled, {
            onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
            onSome: (done) =>
              done.pipe(
                Effect.flatMap((pool) => pool.busy),
                Effect.catchCause(() => Effect.succeed<ReadonlyArray<string>>([])),
              ),
          })
          const peerBusy = Object.entries(state.peers).flatMap(([name, peer]) =>
            Option.toArray(
              Option.map(Option.fromUndefinedOr(peer.seenAt), (seenAt) => ({
                host: Option.getOrElse(Option.map(Option.fromUndefinedOr(peer.report), (r) => r.host), () => name),
                busy: Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(peer.report), (r) => Option.fromUndefinedOr(r.busy)), () => []),
                seenAt,
              })),
            ),
          )
          return {
            host: options.fleet.host,
            peers: state.peers,
            peerNames: options.fleet.peers.map((peer) => peer.name),
            ownBusy,
            peerBusy,
            // This host's forced runs, each session and its pool: a gated provider's start gate reads its own.
            forced: Object.fromEntries(Object.entries(state.forced ?? {}).map(([sessionID, run]) => [sessionID, run.pool])),
          }
        }),
        recordBusy: (paneId, providerID) => withPool((pool) => pool.stepStarted(paneId, providerID)).pipe(Effect.ignoreCause),
        releaseBusy: (paneId) => withPool((pool) => pool.release(paneId)).pipe(Effect.ignoreCause),
      }
      // What each host side runs while the plugin runs (its peer report, tools, rows), from its own options and the fleet.
      const started = new Map<string, Started>()
      const ownOptions = new Map<string, unknown>(Object.entries(own))
      for (const side of HOSTS)
        if ("start" in side) started.set(side.provider.id, yield* side.start({ plugin: ctx, option: ownOptions.get(side.provider.id), fleet, root }).pipe(Effect.provideService(SpendStore, keptSpends)))
      const startedOf = (id: string): Started => Option.getOrElse(Option.fromUndefinedOr(started.get(id)), () => ({}))
      // Sign-in paging: a source seen expired or unreadable on two consecutive sweeps pages the owner once through
      // the wakes' notify mode (no turn starts; kept over the Sabbath rest like the Sabbath's own notice). The mark is
      // durable under its own additive key.
      const SIGN_IN_PAGE_KEY = "sign-in-page:v1"
      interface OwnerSession {
        readonly id: string
      }
      const signInOwner: Effect.Effect<Option.Option<OwnerSession>> = Effect.gen(function* () {
        const all: Array<{ readonly id: string; readonly parent: Option.Option<string>; readonly archived: boolean; readonly updated: number }> = []
        let cursor: Option.Option<ListCursor> = Option.none()
        for (let page = 0; page < 100; page++) {
          const listed = yield* Option.match(cursor, {
            onNone: () => ctx.session.list({ order: "desc", limit: 100 }),
            onSome: (value) => ctx.session.list({ order: "desc", limit: 100, cursor: value }),
          })
          for (const session of listed.data)
            all.push({
              id: session.id,
              parent: Option.fromUndefinedOr(session.parentID),
              archived: Option.isSome(Option.fromUndefinedOr(session.time.archived)),
              updated: DateTime.toEpochMillis(session.time.updated),
            })
          const next = Option.fromNullishOr(listed.cursor.next)
          if (Option.isNone(next)) break
          cursor = next
        }
        const owner = all.filter((session) => Option.isNone(session.parent) && !session.archived).sort((left, right) => right.updated - left.updated)[0]
        return Option.map(Option.fromUndefinedOr(owner), (session) => ({ id: session.id }))
      }).pipe(Effect.catchCause(() => Effect.succeed(Option.none<OwnerSession>())))
      const notifyOwner = (text: string): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const owner = yield* signInOwner
          if (Option.isNone(owner)) return false
          const answer = yield* ctx.rpc(SignInPage.WAKE_SET).set(SignInPage.wakeNotifyAsk(owner.value.id, text)).pipe(
            Effect.map((value) => Option.some(value)),
            Effect.catchCause(() => Effect.succeed(Option.none<Schema.Json>())),
          )
          return Option.isSome(Option.flatMap(answer, Schema.decodeUnknownOption(Schema.Struct({ outcome: Schema.Literal("set") }))))
        })
      const signInPageHost: SignInPage.PageHost = {
        read: Effect.gen(function* () {
          const raw = yield* ctx.storage.get(SIGN_IN_PAGE_KEY)
          return SignInPage.decodeStored(Option.fromUndefinedOr(raw))
        }),
        write: (state) =>
          ctx.storage
            .set(SIGN_IN_PAGE_KEY, SignInPage.encodeState(state))
            .pipe(Effect.catchCause((cause) => Effect.logWarning("pool sign-in page: its mark could not be saved; the next sweep reads again", cause))),
        notify: notifyOwner,
      }
      const signInReadHost: SignInPage.SignInReadHost = {
        lostLogins: Effect.flatMap(withPool((pool) => pool.alerts), (alerts) =>
          Effect.succeed(alerts.lost.map((login) => ({ pool: login.pool, credentialID: login.credentialID }))),
        ),
        accounts: Effect.flatMap(withPool((pool) => pool.status), (status) =>
          Effect.succeed(
            Object.entries(status).flatMap(([pool, entry]) =>
              entry.accounts.map((account) =>
                Option.match(Option.fromUndefinedOr(account.hold), {
                  onNone: () => ({ pool, credentialID: account.credentialID }),
                  onSome: (hold) => ({ pool, credentialID: account.credentialID, hold: hold.kind }),
                }),
              ),
            ),
          ),
        ),
        report: (providerID) =>
          Effect.gen(function* () {
            const side = Option.fromUndefinedOr(started.get(providerID))
            return yield* Option.match(side, {
              onNone: () => Effect.succeed(Option.none<Schema.Json>()),
              onSome: (found) =>
                Option.match(Option.fromUndefinedOr(found.report), {
                  onNone: () => Effect.succeed(Option.none<Schema.Json>()),
                  onSome: (report) => report.report.pipe(Effect.catchCause(() => Effect.succeed(Option.none<Schema.Json>()))),
                }),
            })
          }),
        connections: (integrationID) =>
          ctx.integration.get({ integrationID: Integration.ID.make(integrationID) }).pipe(
            Effect.map((integration) => Option.some<ReadonlyArray<SignInPage.IntegrationConnection>>(integration.data.connections)),
            Effect.catchCause(() => Effect.succeed(Option.none<ReadonlyArray<SignInPage.IntegrationConnection>>())),
          ),
      }
      const pageSignIns = Effect.gen(function* () {
        const bad = (yield* Effect.forEach(SIGN_IN_SOURCES, (entry) => entry.detect(signInReadHost), { concurrency: 4 })).flat()
        yield* SignInPage.pageOnce(signInPageHost, bad)
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("pool sign-in page: the read failed; nothing changes until the next sweep", cause)))
      const routeTracking = (integration: string, input: Model.PlaceInput) => Effect.gen(function* () {
        const login = yield* loginOf(integration)
        if (login.active) return Option.none<Pace>()
        if (Option.isNone(login.id)) return Option.some<Pace>(noLogin)
        const candidate = login.id.value
        return yield* withPool((pool) => pool.admitActive(input, candidate, "signed-out")).pipe(
          Effect.as(Option.some<Pace>(noLogin)),
          Effect.catchTag("RequestHeld", (hold) => Clock.currentTimeMillis.pipe(Effect.map((now) => Option.some<Pace>({
            ok: false, measured: true, reason: requestHeldMessage(hold), reasonCode: hold.reasonCode, retryAt: nextRetryAt(now, [hold.retryAt]),
          })))),
        )
      })
      /**
       * The routes no login on this host tracks, by pool and provider: the one fact the status's `untrackedRoutes` and a
       * push's "not tracked" words both rest on (a route's integration has no active login of its method here).
       */
      const untrackedRoutes = Effect.gen(function* () {
        const found: Record<string, Record<string, typeof noLogin.tracking>> = {}
        for (const providerID of new Set([...Object.keys(options.providers), ...Object.keys(options.paced)])) {
          const id = Option.filter(tracked(providerID), () => !signed(providerID))
          if (Option.isNone(id)) continue
          const tracking = yield* routeTracking(id.value, { providerID, sessionID: "", kind: "primary", model: "" })
          if (Option.exists(tracking, (answer) => answer.tracking === noLogin.tracking)) found[id.value] = { ...found[id.value], [providerID]: noLogin.tracking }
        }
        return found
      })
      /** The pools a push tells as not tracked: those with a route no login tracks; none when that cannot be read (never a false "not tracked"). */
      const untrackedPools = untrackedRoutes.pipe(
        Effect.map((found) => new Set(Object.keys(found))),
        Effect.catchCause(() => Effect.succeed(new Set<string>())),
      )
      // The old host has no concrete unsent-Step result. New hosts expose
      // the Step during routing and again at the final send hook.
      let canDeferPrimary = false
      // A primary or compaction request of a root session goes first: the reset policy's priority. A session the host
      // cannot read has none.
      const priorityOf = (event: { readonly sessionID: string; readonly kind: string; readonly keepalive?: boolean }) => {
        if ((event.kind !== "primary" && event.kind !== "compaction") || event.keepalive === true) return Effect.succeed(false)
        const id = Schema.decodeUnknownOption(HostSessionID)(event.sessionID)
        if (Option.isNone(id)) return Effect.succeed(false)
        return ctx.session.get({ sessionID: id.value }).pipe(
          Effect.map((session) => Option.isNone(Option.fromUndefinedOr(session.parentID))),
          Effect.orElseSucceed(() => false),
        )
      }
      // The gate a request of a provider whose credential the host selects meets (a paced one's): its active login's holds,
      // at the known-hold check and again at the send. `admitted` runs once it is let through.
      const activeGate = (input: Model.PlaceInput, phase: "known-hold" | "send", admitted: Effect.Effect<void>) =>
        Effect.gen(function* () {
          const poolID = tracked(input.providerID)
          if (Option.isNone(poolID)) return yield* sendRecords.withPermits(1)(admitted)
          const login = yield* loginOf(poolID.value)
          if (Option.isNone(login.id)) return yield* sendRecords.withPermits(1)(admitted)
          const id = login.id.value
          const check = Option.getOrElse(Option.filter(Option.some(phase), () => login.active), () => "signed-out" as const)
          return yield* withPool((pool) => pool.admitActive(input, id, check, admitted))
        })
      const heldSession = (role: HoldWake.SessionRole, parentID: Option.Option<string>) => ({ role, parentID })
      /** What the host says of a session: a subagent (with its parent), a root, gone, or nothing it could answer. */
      const hostSession = (sessionID: string) =>
        Option.match(Schema.decodeUnknownOption(HostSessionID)(sessionID), {
          // No session of the host has such an id.
          onNone: () => Effect.succeed(heldSession("gone", Option.none())),
          onSome: (id) =>
            ctx.session.get({ sessionID: id }).pipe(
              Effect.map((session) =>
                Option.match(Option.fromUndefinedOr(session.parentID), {
                  onNone: () => heldSession("root", Option.none()),
                  onSome: (parentID) => heldSession("subagent", Option.some(parentID)),
                }),
              ),
              // The host says the session does not exist, or did not answer, which says nothing of the session.
              Effect.catch((error) =>
                Effect.succeed(heldSession(Option.match(Option.liftPredicate(error, isSessionNotFound), {
                  onNone: (): HoldWake.SessionRole => "unknown",
                  onSome: (): HoldWake.SessionRole => "gone",
                }), Option.none())),
              ),
            ),
        })
      /**
       * Whether the root `sessionID` is an orchestrator now (`HoldWake.orchestrator`): its subagents as the host lists
       * them (their execution times and the wakes' latch mark), each with whether the pool still wakes a row of its
       * own. A host that cannot list them leaves the root a person's, not woken.
       */
      const orchestrates = (sessionID: string) =>
        Schema.decodeUnknownEffect(HostSessionID)(sessionID).pipe(
          Effect.flatMap((id) => ctx.session.list({ parentID: id })),
          Effect.flatMap((page) =>
            Effect.forEach(page.data, (child) =>
              Effect.map(ctx.storage.get(sendHoldKey(child.id)), (stored): HoldWake.Child => ({
                busy: Option.map(Option.fromUndefinedOr(child.time.busy), DateTime.toEpochMillis),
                idle: Option.map(Option.fromUndefinedOr(child.time.idle), DateTime.toEpochMillis),
                metadata: child.metadata,
                poolHeld: Option.isSome(Option.flatMap(sendHoldOf(stored), HoldWake.dueAt)),
              })),
            ),
          ),
          Effect.map(HoldWake.orchestrator),
          Effect.orElseSucceed(() => false),
        )
      // The deadline changes what the record says, not whether it exists.
      // Reading from storage and the current clock also works after a restart,
      // without a timer, an activation scan, or a missed expiry to recover.
      const heldSend = (sessionID: string) => Effect.gen(function* () {
        const raw = Option.fromUndefinedOr(yield* ctx.storage.get(sendHoldKey(sessionID)))
        if (Option.isNone(raw)) return {}
        const hold = publicHeldSend(yield* decodeSendHold(raw.value).pipe(Effect.orDie))
        const now = yield* Clock.currentTimeMillis
        if (now >= hold.retryAt) return { state: "ended" as const, hold }
        return { state: "held" as const, hold }
      })
      const recordHeld = Effect.fn("Pool.recordHeld")(function* (
        scope: SendScope,
        reason: string,
        reasonCode: HoldReason,
        retry: number,
      ) {
        const now = yield* Clock.currentTimeMillis
        const retryAt = nextRetryAt(now, [retry])
        // A hold that ends the turn (no Step holds it: a host without one, or a signed provider's placement, which the
        // pool does not defer yet) tells a held subagent's parent that it resumes by itself: its row names the parent,
        // whom the pool tells should the child be gone before it can be woken. A row held on a Step is the host's.
        // A held root is woken too when it is an orchestrator now, at the hold: a subagent of its own runs, is held by
        // the pool or waits on a latch (`HoldWake.orchestrator`); its row says so.
        const waking = scope.kind === "primary" && Option.isNone(Option.fromUndefinedOr(scope.stepID))
        const session = yield* Option.match(Option.liftPredicate(scope.sessionID, () => waking), {
          onNone: () => Effect.succeed(heldSession("unknown", Option.none())),
          onSome: hostSession,
        })
        const parent = Option.filter(session.parentID, () => session.role === "subagent")
        const orchestrating = session.role === "root" && (yield* orchestrates(scope.sessionID))
        const hold = HeldSend.make({
          sessionID: scope.sessionID,
          providerID: scope.providerID,
          reasonCode,
          retryAt,
          ...Option.match(Option.fromUndefinedOr(scope.stepID), { onNone: () => ({}), onSome: (stepID) => ({ stepID }) }),
          ...Option.match(Option.fromUndefinedOr(scope.model), { onNone: () => ({}), onSome: (model) => ({ model }) }),
          ...Option.match(parent, { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }),
          ...Option.match(Option.liftPredicate(true as const, () => orchestrating), { onNone: () => ({}), onSome: (orchestrator) => ({ orchestrator }) }),
          ...Option.match(Option.liftPredicate(true as const, () => signInHold(reason)), { onNone: () => ({}), onSome: (signIn) => ({ signIn }) }),
        })
        if (scope.kind !== "primary") return { ...hold, reason }
        // A session the pool wakes reads that it resumes by itself.
        const message = Option.match(Option.liftPredicate(reason, () => Option.isSome(parent) || orchestrating), {
          onNone: () => reason,
          onSome: HoldWake.appendSubagentNote,
        })
        // No successful/typed refusal is published before this commit.
        yield* sendRecords.withPermits(1)(ctx.storage.set(sendHoldKey(scope.sessionID), hold))
        // Every wake scanner of the process looks at the new row (a reload's copies too): a row it may wake has a time.
        if (Option.isSome(HoldWake.dueAt(hold))) yield* Effect.sync(() => wakeBells().forEach((ring) => ring()))
        return { ...hold, reason: message }
      })
      const removeHeld = (sessionID: string) => Effect.gen(function* () {
        const key = sendHoldKey(sessionID)
        if (Option.isSome(Option.fromUndefinedOr(yield* ctx.storage.get(key)))) yield* ctx.storage.remove(key)
      })
      // The held request's own question, asked and not taken: a signed provider's request asks its admission
      // (`admissionQuote`, as `place` would, with the session's priority); any other meets its active login's gate, at
      // the known hold and then at the send, with nothing let through. Neither records anything a decision records.
      const heldAnswer = (row: HeldSend): Effect.Effect<HoldWake.Answer> => {
        const input = {
          providerID: row.providerID,
          sessionID: row.sessionID,
          kind: "primary" as const,
          ...Option.match(Option.fromUndefinedOr(row.model), { onNone: () => ({}), onSome: (model) => ({ model }) }),
        }
        const asked = Option.match(Option.liftPredicate(row.providerID, placed), {
          onSome: (): Effect.Effect<void, AccountsHeld | RequestHeld | ModelUnavailable> =>
            priorityOf(input).pipe(Effect.flatMap((priority) => withPool((pool) => pool.admissionQuote({ ...input, priority })))),
          onNone: () => activeGate(input, "known-hold", Effect.void).pipe(Effect.andThen(activeGate(input, "send", Effect.void))),
        })
        return asked.pipe(
          Effect.as(HoldWake.Answer.cases.Admitted.make({})),
          Effect.catchTags({
            AccountsHeld: (held) => Effect.succeed(HoldWake.Answer.cases.Held.make({ retryAt: held.retryAt })),
            RequestHeld: (held) => Effect.succeed(HoldWake.Answer.cases.Held.make({ retryAt: held.retryAt })),
            // A row held before its model was marked unavailable from this host's region waits for the mark's lapse
            // or a lift: no path ends a latched request yet.
            ModelUnavailable: (unavailable) => Effect.succeed(HoldWake.Answer.cases.Held.make({ retryAt: unavailable.until })),
          }),
        )
      }
      // The wake of one held-send row (mods/pool/hold-wake.ts). Under the permit it reads the row again and decides on
      // what is stored; still held, or the host not answering, it records when to look again. A message (the child's
      // wake, or the word to its parent that it is gone) goes outside the permit (the host's admission may start the
      // woken turn, whose own requests take the permit), and only what the host took is recorded after it: the mark
      // once the host admitted the message, a counted failure and a later look when it did not. Nothing is recorded
      // before the message, so a failure, a reload or a stop in between leaves the row due, and the next look sends the
      // same id again, which the host keeps once.
      const decideHeldRow = Effect.fn("Pool.decideHeldRow")(function* (
        key: string,
        seen: HeldSend,
        role: HoldWake.SessionRole,
        answer: Option.Option<HoldWake.Answer>,
        lifted = false,
      ) {
        const current = sendHoldOf(yield* ctx.storage.get(key))
        if (Option.isNone(current)) return { decision: HoldWake.Decision.cases.Drop.make({}), next: Option.none<number>() }
        // A newer hold replaced the row since it was read: it is looked at on its own time.
        if (!HoldWake.sameHold(seen, current.value)) return { decision: HoldWake.Decision.cases.Wait.make({}), next: HoldWake.dueAt(current.value) }
        const now = yield* Clock.currentTimeMillis
        const decision = HoldWake.decide({ row: current.value, session: role, now, answer, lifted })
        if (HoldWake.Decision.guards.Hold(decision)) {
          yield* ctx.storage.set(key, HeldSend.make({ ...current.value, recheckAt: decision.recheckAt }))
          return { decision, next: Option.some(decision.recheckAt) }
        }
        if (HoldWake.Decision.guards.Retry(decision)) {
          const row = HoldWake.failed(current.value, now)
          yield* ctx.storage.set(key, HeldSend.make(row))
          return { decision, next: HoldWake.dueAt(row) }
        }
        return { decision, next: Option.filter(HoldWake.dueAt(current.value), () => HoldWake.Decision.guards.Wait(decision)) }
      })
      // One message to the host, bounded: a call that never answers counts as failed, and the same id goes again.
      const deliver = Effect.fn("Pool.deliverHeldNotice")(function* (sessionID: string, deliveryID: string, text: string, description: string) {
        yield* ctx.session.synthetic({
          sessionID: yield* Schema.decodeUnknownEffect(HostSessionID)(sessionID),
          id: yield* Schema.decodeUnknownEffect(HostMessageID)(deliveryID),
          text,
          description,
          resume: true,
        }).pipe(Effect.timeout(Duration.millis(HoldWake.DELIVERY_TIMEOUT_MS)))
      })
      // What the host took, recorded on the row when it is still the hold the message was for: `mark` once it took the
      // message, else a counted failure and its back-off (the failures so far).
      const recordDelivery = Effect.fn("Pool.recordDelivery")(function* (
        key: string,
        seen: HeldSend,
        mark: Option.Option<(row: HeldSend, now: number) => HeldSend>,
      ) {
        const current = sendHoldOf(yield* ctx.storage.get(key))
        if (Option.isNone(current) || !HoldWake.sameHold(seen, current.value) || Option.isNone(HoldWake.dueAt(current.value)))
          return Option.none<number>()
        const now = yield* Clock.currentTimeMillis
        const row = Option.match(mark, { onNone: () => HoldWake.failed(current.value, now), onSome: (marked) => marked(current.value, now) })
        yield* ctx.storage.set(key, HeldSend.make(row))
        return Option.filter(Option.fromUndefinedOr(row.wakeFailures), () => Option.isNone(mark))
      })
      /** Send one message for a row and record what the host took; when to look again, or none when it is done. */
      const sendForRow = Effect.fn("Pool.sendForRow")(function* (
        key: string,
        row: HeldSend,
        target: string,
        message: { readonly id: string; readonly text: string; readonly description: string; readonly mark: (row: HeldSend, now: number) => HeldSend },
        // Whether a target the host says is gone ends the row too: a gone parent has no one left to tell.
        goneEnds: boolean,
      ) {
        const sent = yield* Effect.exit(deliver(target, message.id, message.text, message.description))
        // A stop or a reload: nothing is recorded, and the next start sends the same id again.
        if (Exit.isFailure(sent) && Cause.hasInterrupts(sent.cause)) return yield* Effect.failCause(sent.cause)
        const ends = Exit.isSuccess(sent) || (goneEnds && Option.exists(Cause.findErrorOption(sent.cause), isSessionNotFound))
        const failures = yield* sendRecords.withPermits(1)(recordDelivery(key, row, Option.liftPredicate(message.mark, () => ends)))
        if (ends || Option.isNone(failures)) return Option.none<number>()
        yield* Exit.match(sent, {
          onSuccess: () => Effect.void,
          onFailure: (cause) => Effect.logWarning(`pool hold-wake: delivering ${message.id} for ${row.sessionID} failed (${failures.value} so far); it is tried again`, cause),
        })
        return Option.some((yield* Clock.currentTimeMillis) + HoldWake.retryDelay(failures.value))
      })
      /** Look at one row: when it is next due, or none when nothing more is to be done for it. */
      const checkHeldRow = Effect.fn("Pool.checkHeldRow")(function* (key: string, row: HeldSend, lifted = false) {
        const due = HoldWake.dueAt(row)
        if (Option.isNone(due)) return Option.none<number>()
        // A row not yet due is looked at early only on the pass a lift by hand rang: once per lift, never on a tick.
        if ((yield* Clock.currentTimeMillis) < due.value && !lifted) return due
        const session = yield* hostSession(row.sessionID)
        // Asked once per due time, never on a tick, and only of a row whose session the pool wakes.
        const answer = yield* Option.match(Option.liftPredicate(row, (held) => HoldWake.wakeable(held, session.role)), {
          onNone: () => Effect.succeed(Option.none<HoldWake.Answer>()),
          onSome: (held) => Effect.asSome(heldAnswer(held)),
        })
        const { decision, next } = yield* sendRecords.withPermits(1)(decideHeldRow(key, row, session.role, answer, lifted))
        if (HoldWake.Decision.guards.Wake(decision))
          return yield* sendForRow(key, row, row.sessionID, { id: decision.id, text: HoldWake.wakeText(session.role), description: HoldWake.WAKE_DESCRIPTION, mark: HoldWake.delivered }, false)
        if (HoldWake.Decision.guards.Tell(decision))
          return yield* sendForRow(key, row, decision.parentID, { id: decision.id, text: HoldWake.goneText(row.sessionID), description: HoldWake.GONE_DESCRIPTION, mark: HoldWake.told }, true)
        return next
      })
      // A row of the wake's kind that no longer decodes is rebuilt once from what can be read (`HoldWake.repaired`),
      // written only over the damaged value (`setIf`), so every process goes on with the one rebuilt row.
      const repairHeldRow = Effect.fn("Pool.repairHeldRow")(function* (key: string, stored: Schema.Json) {
        const now = yield* Clock.currentTimeMillis
        const rebuilt = HoldWake.repaired(key.slice(SEND_HOLD_PREFIX.length), stored, now)
        if (Option.isNone(rebuilt)) return Option.none<HeldSend>()
        return yield* sendRecords.withPermits(1)(Effect.gen(function* () {
          const before = yield* ctx.storage.get(key)
          if (Option.exists(Option.fromUndefinedOr(before), (value) => Option.isSome(HoldWake.repaired(key.slice(SEND_HOLD_PREFIX.length), value, now))))
            yield* ctx.storage.setIf(key, { ...rebuilt.value, rev: 1 }, 0)
          return sendHoldOf(yield* ctx.storage.get(key))
        }))
      })
      /** Look at every row once: the earliest time one is due again, or none when no row waits on the pool. */
      const wakeHeldSends = Effect.fn("Pool.wakeHeldSends")(function* (lifted: boolean) {
        let next = Option.none<number>()
        let after = Option.none<string>()
        do {
          const page = yield* ctx.storage.scan({
            prefix: SEND_HOLD_PREFIX,
            ...Option.match(after, { onNone: () => ({}), onSome: (cursor) => ({ after: cursor }) }),
          })
          for (const { key, value } of page.entries) {
            const sessionID = key.slice(SEND_HOLD_PREFIX.length)
            // One row's failure is that row's: it is looked at again later, and the others go on.
            const due = yield* Effect.gen(function* () {
              const row = yield* Option.match(sendHoldOf(value), { onNone: () => repairHeldRow(key, value), onSome: (decoded) => Effect.succeedSome(decoded) })
              if (Option.isNone(row)) return Option.none<number>()
              return yield* checkHeldRow(key, row.value, lifted)
            }).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterrupts(cause)) return Effect.failCause(cause)
                return Effect.logWarning(`pool hold-wake: checking ${sessionID} failed; it is checked again`, cause).pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.map((now) => Option.some(now + HoldWake.WAKE_RETRY_MS)),
                )
              }),
            )
            next = Option.match(due, { onNone: () => next, onSome: (at) => Option.some(Option.match(next, { onNone: () => at, onSome: (earlier) => Math.min(earlier, at) })) })
          }
          after = Option.fromUndefinedOr(page.next)
        } while (Option.isSome(after))
        return next
      })
      // The scanner sleeps until the earliest row is due, or until a row is written here or the sweep finds one
      // another process wrote: with no row anywhere it has no timer and looks at nothing on its own.
      const wakeBell = yield* Queue.sliding<boolean>(1)
      const ring = () => {
        Queue.offerUnsafe(wakeBell, true)
      }
      // A lift by hand rings a pass that also looks at rows not yet due (`checkHeldRow`): the same wake a hold's end takes.
      const liftPass = yield* Ref.make(false)
      const ringLift = Effect.andThen(Ref.set(liftPass, true), Effect.sync(ring))
      // Lifts another copy made: folded here too, then this copy's waiters are looked at.
      const liftsHeard = yield* Queue.unbounded<Model.LiftRequest>()
      const hearLift = (request: Model.LiftRequest) => {
        Queue.offerUnsafe(liftsHeard, request)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => liftCopies().add(hearLift)),
        () => Effect.sync(() => void liftCopies().delete(hearLift)),
      )
      yield* Effect.forkScoped(Effect.forever(
        Queue.take(liftsHeard).pipe(
          Effect.flatMap((request) => withPool((pool) => pool.lift(request, true))),
          Effect.andThen(ringLift),
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.failCause(cause)
            return Effect.logWarning("pool: a lift another copy made could not be folded here", cause)
          }),
        ),
      ))
      /** A lift by hand (cmd/pool/lift.ts): made and logged here, folded by every other copy, and every waiter looked at. */
      const liftByHand = (request: Model.LiftRequest) =>
        withPool((pool) => pool.lift(request)).pipe(
          Effect.tap((answer) => Effect.when(
            Effect.andThen(ringLift, Effect.sync(() => liftCopies().forEach((tell) => { if (tell !== hearLift) tell(request) }))),
            Effect.succeed(answer.lifted.length > 0),
          )),
        )
      yield* Effect.acquireRelease(
        Effect.sync(() => wakeBells().add(ring)),
        () => Effect.sync(() => void wakeBells().delete(ring)),
      )
      const untilNext = (next: Option.Option<number>) =>
        Option.match(next, {
          onNone: () => Queue.take(wakeBell),
          onSome: (at) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => Effect.raceFirst(Effect.sleep(Duration.millis(Math.max(0, at - now))), Queue.take(wakeBell))),
            ),
        })
      const wakeScanner = Effect.forever(
        Ref.getAndSet(liftPass, false).pipe(Effect.flatMap(wakeHeldSends)).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.failCause(cause)
            return Effect.logWarning("pool hold-wake scan failed; it scans again", cause).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.map((now) => Option.some(now + HoldWake.WAKE_RETRY_MS)),
            )
          }),
          Effect.flatMap(untilNext),
        ),
      )
      // The held-send cleanup of each sweep. It reads every row already; one the wake may still act on, whoever wrote
      // it (another server process on the store too, which rings no bell here), rings this copy's scanner, so a row is
      // found within one sweep.
      const pruneHeldSends = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const cutoff = now - SEND_HOLD_RETENTION_MS
        // A row the wake still rechecks counts from its recheck, so a hold that outlasts the retention is kept.
        const expired = (hold: Option.Option<HeldSend>) => Option.exists(hold, (entry) => HoldWake.heldUntil(entry) <= cutoff)
        const waiting = (key: string, value: Schema.Json) =>
          Option.match(sendHoldOf(value), {
            onNone: () => Option.isSome(HoldWake.repaired(key.slice(SEND_HOLD_PREFIX.length), value, now)),
            onSome: (hold) => Option.isSome(HoldWake.dueAt(hold)),
          })
        let found = false
        let after = Option.none<string>()
        do {
          const page = yield* ctx.storage.scan({
            prefix: SEND_HOLD_PREFIX,
            ...Option.match(after, { onNone: () => ({}), onSome: (after) => ({ after }) }),
          })
          for (const { key, value } of page.entries) {
            if (!expired(sendHoldOf(value))) {
              found = found || waiting(key, value)
              continue
            }
            // Admission or a new refusal may have changed the row since the scan.
            yield* sendRecords.withPermits(1)(Effect.gen(function* () {
              if (expired(sendHoldOf(yield* ctx.storage.get(key)))) yield* ctx.storage.remove(key)
            }))
          }
          after = Option.fromUndefinedOr(page.next)
        } while (Option.isSome(after))
        if (found) yield* Effect.sync(ring)
      }).pipe(Effect.withSpan("Pool.pruneHeldSends"))
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const captureFleet = Layer.effectDiscard(Effect.flatMap(FleetStore, (store) => Deferred.succeed(fleetReady, store)))
          const captureSpends = Layer.effectDiscard(Effect.flatMap(Effect.serviceOption(SpendStore), (store) => Deferred.succeed(spendsReady, store)))
          const services = yield* Layer.build(
            Model.layer({
              providers: options.providers,
              cacheLifeMs: options.cacheLifeMs,
              refreshOutageMs: options.refreshOutageMinutes * 60_000,
              paced: options.paced,
              placedPaced,
              signInOf,
              fleet: {
                host: options.fleet.host,
                settleMs: options.fleet.settleMinutes * 60_000,
                startCost: options.fleet.startCost,
                pollMs: options.fleet.pollSeconds * 1000,
              },
              resets: resetsOf(options),
              autoClaims: autoClaimsOf(options),
              ...(options.unitCost === undefined ? {} : { unitCost: options.unitCost }),
            }).pipe(
              Layer.merge(Layer.merge(captureFleet, captureSpends)),
              // The providers the model reads its peer reports by: each host side's Layer over its integrations, from what it started.
              Layer.provideMerge(providersOf(HOSTS.map((side) => ({ provider: side.provider, layerOf: (integration: string) => side.layerOf(integration, { plugin: ctx, own: startedOf(side.provider.id) }) })))),
              Layer.provideMerge(externals(ctx, options, sources, meters)),
            ),
          )
          const pool = Context.get(services, Model.Pool)
          yield* Deferred.succeed(ready, pool)

          yield* Effect.forkScoped(pool.follow)

          // Held subagents whose hold ended their turn are woken when the pool opens: the rows are read at start, then
          // when one falls due or a new one is written.
          yield* Effect.forkScoped(wakeScanner)

          // A notice read leaves the tray as soon as the questions change.
          if (Object.keys(resetsOf(options)).length > 0) yield* Effect.forkScoped(pool.followAnswers)

          if (options.sweepMinutes > 0)
            yield* Effect.forkScoped(
              pool.sweep.pipe(
                Effect.andThen(pruneHeldSends.pipe(Effect.catchDefect((cause) => Effect.logWarning("pool held-send cleanup failed", cause)))),
                Effect.andThen(pageSignIns),
                Effect.repeat(Schedule.spaced(`${options.sweepMinutes} minutes`)),
                Effect.delay(FIRST_SWEEP),
              ),
            )

          if (options.fleet.peers.length > 0)
            yield* Effect.forkScoped(pool.poll.pipe(Effect.repeat(Schedule.spaced(`${options.fleet.pollSeconds} seconds`))))
        }).pipe(
          Effect.withSpan("Pool.start"),
          Effect.onExit(
            Exit.match({
              onSuccess: () => Effect.void,
              // A start the plugin's end interrupted is no failure to report; its waiters end all the same.
              onFailure: (cause) =>
                Effect.when(Effect.logError(`dotfiles-opencode.pool: the pool did not start: ${Cause.pretty(cause)}`), Effect.sync(() => !Cause.hasInterruptsOnly(cause))).pipe(
                  Effect.andThen(Deferred.die(fleetReady, Cause.squash(cause))),
                  Effect.andThen(Deferred.die(spendsReady, Cause.squash(cause))),
                  Effect.andThen(Deferred.die(ready, Cause.squash(cause))),
                ),
            }),
          ),
        ),
      )

      // The auth plugin takes a store account's token from its source.
      const stored = storeSide(options)
      for (const side of Option.toArray(stored))
        for (const source of sources)
          yield* Effect.acquireRelease(
            Effect.sync(() => storeHost.register(side.pool, source)),
            (unregister) => Effect.sync(unregister),
          )

      // OpenCode offers a provider only when it holds a login for it or the config
      // names it: a store's accounts are logins it cannot see, so the pool names it.
      for (const side of Option.toArray(stored))
        if (sources.length > 0)
          yield* ctx.provider.transform((editor) => {
            if (editor.get(side.integration)?.provider.activation === "auto")
              editor.update(side.integration, (provider) => {
                provider.activation = "enabled"
              })
          })

      // An agent that keeps its own cache lifetime (an orchestration role's 5 minutes, set as its
      // `request.settings.cacheTTL`) holds its session on a login only that long, until the session
      // outlives it: the pool then gives it the provider's lifetime, which the request asks for
      // through CACHE_TTL_HEADER. An agent the host cannot name keeps the provider's lifetime.
      // A session that chose its own lifetime (the subagent tool's `cacheLifetime`, kept in its metadata,
      // mods/pool/lifetimes.ts) holds that one instead of its agent's. An implementor or verifier subagent that chose
      // none holds the hour from its first request where the provider offers it (`subagentLifetime`): decided here,
      // from the session's parent and agent, which its first placement already reads (a lifetime another plugin writes
      // into the metadata at the step may land after the pool placed it). An agent's own lifetime comes with the longer
      // one its session earns on the provider once its prompt has grown (`grownLifetime`); a chosen one never grows.
      // The lifetime placed is always named on the request (CACHE_TTL_HEADER): the pool's mark and the wire never differ.
      const cacheTerms = (agentID: string, sessionID: string, providerID: string) =>
        Effect.gen(function* () {
          const chosen = yield* Schema.decodeUnknownEffect(HostSessionID)(sessionID).pipe(
            Effect.flatMap((session) => ctx.session.get({ sessionID: session })),
            Effect.map((info) =>
              Option.orElse(chosenLifetime(info.metadata), () =>
                Option.flatMap(Option.fromUndefinedOr(info.parentID), () => subagentLifetime(providerID, agentID)),
              ).pipe(Option.flatMap((lifetime) => Option.fromUndefinedOr(ttlMs(lifetime)))),
            ),
            Effect.orElseSucceed(() => Option.none()),
          )
          if (Option.isSome(chosen)) {
            const terms: CacheTerms = { cacheLifeMs: chosen.value }
            return terms
          }
          const own = yield* ctx.agent.get({ agentID: Agent.ID.make(agentID) }).pipe(
            Effect.map((agent) => Option.fromUndefinedOr(ttlMs(agent.data.request.settings?.["cacheTTL"]))),
            Effect.orElseSucceed(() => Option.none<number>()),
          )
          const grown = grownLifetime(providerID, agentID)
          // A session that may earn the longer lifetime is sized by its store (its newest step's usage), which a
          // restart or a pruned mark does not lose; one the host cannot read is sized by the pool's memory alone.
          const stored = yield* Option.match(grown, {
            onNone: () => Effect.succeed(Option.none<number>()),
            onSome: () =>
              Schema.decodeUnknownEffect(HostSessionID)(sessionID).pipe(
                Effect.flatMap((session) => ctx.session.context({ sessionID: session })),
                Effect.map((messages) =>
                  storedSize(messages.map((message): StoredMessage => {
                    if (message.type === "compaction") return { type: "compaction" }
                    if (message.type !== "assistant") return { type: "other" }
                    return { type: "assistant", tokens: Option.fromUndefinedOr(message.tokens) }
                  })),
                ),
                Effect.orElseSucceed(() => Option.none<number>()),
              ),
          })
          const terms: CacheTerms = {
            ...Option.match(own, { onNone: () => ({}), onSome: (cacheLifeMs) => ({ cacheLifeMs }) }),
            ...Option.match(grown, { onNone: () => ({}), onSome: (grown) => ({ grown }) }),
            ...Option.match(stored, { onNone: () => ({}), onSome: (promptTokens) => ({ promptTokens }) }),
          }
          return terms
        })

      // A fork's requests read its source's cache (the host keys the cache by the source), so a
      // fork with no cache of its own goes where its source's is. A session the host cannot read
      // reads no other's.
      const cacheOf = (sessionID: SessionID) =>
        ctx.session.get({ sessionID }).pipe(
          Effect.map((session) => session.fork?.sessionID),
          Effect.orElseSucceed(() => undefined),
        )

      // A request of a model the provider refuses from this host's region ends at once on the pool's words: no hold is
      // recorded, so nothing waits for it (a hook declares no failure, so the refusal is its defect, as `failProposal`'s).
      const refuseUnavailable = (providerID: string, unavailable: ModelUnavailable) =>
        Effect.die(new Error(unavailableMessage(providerID, unavailable)))
      const failProposal = (scope: SendScope, reason: string, code: HoldReason, at: number) =>
        recordHeld(scope, reason, code, at).pipe(
          Effect.flatMap((hold) => Effect.die(new Error(hold.reason))),
        )
      // What a held request does in its hook. A primary on a host that holds it on its Step goes on to the send, its
      // proposal left without a login: the handoff asks the pool afresh there and the host holds the Step on its
      // answer. A compaction or a generation waits out the hold here and asks again (`waitsInHook`; a compaction only
      // briefly, `waitsFor`). A primary on a host
      // with no Step, and a title, end on the pool's words, as before.
      const onHeld = (event: { readonly kind: string; readonly headers: Record<string, string> }, refuse: Effect.Effect<never>, hold: SendHold, withHandoff = true): Effect.Effect<Option.Option<SendHold>> => {
        if (waitsInHook(event.kind)) return Effect.succeed(Option.some(hold))
        if (event.kind !== "primary" || !canDeferPrimary) return refuse
        return Effect.sync(() => {
          delete event.headers[CREDENTIAL_HEADER]
          if (withHandoff) event.headers[HANDOFF_HEADER] = "1"
          return Option.none<SendHold>()
        })
      }
      // The kind of each session's newest request the host retries (a primary's or a compaction's; a title or a
      // generation never reaches the `retry` hook and could run beside one): the hook names none, and a compaction's
      // retry is decided on the login it went out on, not the session's turn's.
      const requestKinds = (() => {
        const kinds = new Map<string, Model.PlaceInput["kind"]>()
        return {
          note: (sessionID: string, kind: Model.PlaceInput["kind"]) => {
            if (kind !== "primary" && kind !== "compaction") return
            kinds.delete(sessionID)
            if (kinds.size >= REQUEST_KINDS) kinds.delete(kinds.keys().next().value ?? "")
            kinds.set(sessionID, kind)
          },
          of: (sessionID: string): Model.PlaceInput["kind"] => kinds.get(sessionID) ?? "primary",
        }
      })()
      // An unsigned provider's known-hold gate, asked once: admitted, or held until a time (its hold already recorded).
      const askGate = (event: SendEvent, phase: "known-hold" | "send") => Effect.suspend(() => {
        let until = Option.none<SendHold>()
        return gateActive(event, phase, (hold) => Effect.sync(() => { until = Option.some(hold) })).pipe(
          Effect.map(() => until),
        )
      })
      const proposePlacement = (
        event: {
          readonly sessionID: SessionID
          readonly agent: string
          readonly kind: Model.PlaceInput["kind"]
          readonly model: { readonly providerID: string; readonly id: string }
          readonly headers: Record<string, string>
        },
        withHandoff: boolean,
      ) =>
        untilAdmitted(event, Effect.all([cacheTerms(event.agent, event.sessionID, event.model.providerID), cacheOf(event.sessionID), priorityOf(event)]).pipe(
          Effect.flatMap(([terms, source, priority]) =>
            withPool((pool) =>
              pool.place({
                priority,
                providerID: event.model.providerID,
                sessionID: event.sessionID,
                kind: event.kind,
                model: event.model.id,
                ...terms,
                ...(source === undefined ? {} : { cacheOf: source }),
              }),
            ).pipe(
              Effect.map((chosen) => {
                if (chosen === undefined) return
                event.headers[CREDENTIAL_HEADER] = chosen.credentialID
                if (withHandoff) event.headers[HANDOFF_HEADER] = "1"
                if (withHandoff && chosen.cacheLifeMs !== undefined) event.headers[CACHE_TTL_HEADER] = ttlOf(chosen.cacheLifeMs)
              }),
              Effect.as(Option.none<SendHold>()),
              // Every account held: the request goes out on none now (`onHeld`). Where it ends the turn, it does so on
              // the pool's own words and when the first account opens; a hook declares no failure, so that refusal is its defect.
              Effect.catchTag("AccountsHeld", (held) => onHeld(event,
                failProposal({ sessionID: event.sessionID, providerID: event.model.providerID, kind: event.kind, model: event.model.id }, heldMessage(held), "account-held", held.retryAt),
                { reason: heldMessage(held), until: held.retryAt }, withHandoff)),
              // The provider refuses the model from this host's region: refused at once on the pool's words, never held.
              Effect.catchTag("ModelUnavailable", (unavailable) => refuseUnavailable(event.model.providerID, unavailable)),
              // Held by the pace at its dispatch: nothing goes out now and no credential is set (`onHeld`).
              Effect.catchTag("RequestHeld", (held) => onHeld(event,
                failProposal({ sessionID: event.sessionID, providerID: event.model.providerID, kind: event.kind, model: event.model.id }, requestHeldMessage(held), held.reasonCode, held.retryAt),
                { reason: requestHeldMessage(held), until: held.retryAt }, withHandoff)),
            ),
          ),
        ))

      yield* ctx.session.hook("model.request", (event) => {
        requestKinds.note(event.sessionID, event.kind)
        if (signed(event.model.providerID)) return proposePlacement(event, true)
        if (directSigned(event.model.providerID)) {
          const poolID = options.paced[event.model.providerID]
          return hasDirectLogin(poolID).pipe(
            Effect.flatMap((hasLogin) => Match.value(hasLogin).pipe(Match.when(true, () => proposePlacement(event, false)), Match.orElse(() => Effect.void))),
          )
        }
        if (canDeferPrimary && event.kind === "primary") return Effect.void
        if (waitsInHook(event.kind)) return untilAdmitted(event, askGate(event, "known-hold"))
        return gateActive(event, "known-hold", (hold) => Effect.die(new Error(sendHoldMessage(hold.reason, hold.until))))
      })

      type SendEvent = { readonly kind: Model.PlaceInput["kind"]; readonly sessionID: string;
        readonly model: { readonly providerID: string; readonly id: string } }
      const gateActive = (event: SendEvent, phase: "known-hold" | "send",
        bind: (held: SendHold) => Effect.Effect<void>) =>
        Effect.gen(function* () {
          const admitted = Option.match(Option.filter(Option.some(event.sessionID), () => phase === "send" && event.kind === "primary"),
            { onNone: () => Effect.void, onSome: removeHeld })
          const input = { providerID: event.model.providerID, sessionID: event.sessionID, kind: event.kind, model: event.model.id }
          const scope = { ...input, ...Option.match(stepIDOf(event), { onNone: () => ({}), onSome: (stepID) => ({ stepID }) }) }
          const refuse = (reason: string, code: HoldReason, at: number) => recordHeld(scope, reason, code, at).pipe(
            Effect.flatMap((hold) => bind({ reason: hold.reason, until: hold.retryAt })),
          )
          return yield* activeGate(input, phase, admitted).pipe(
            Effect.catchTag("RequestHeld", (held) => refuse(requestHeldMessage(held), held.reasonCode, held.retryAt)))
        })
      // A placement's hold is recorded on the request that meets it, with that request's own scope: an HTTP request at
      // once; a socket's exchange at its send, which carries the Step the handshake does not (a row without a Step is
      // the pool's to wake, and the host retries a held Step itself).
      const recordUnplaced = (event: SendEvent & { readonly sessionID: SessionID }, held: Unplaced) =>
        recordHeld({
          providerID: event.model.providerID, sessionID: event.sessionID, kind: event.kind, model: event.model.id,
          ...Option.match(stepIDOf(event), { onNone: () => ({}), onSome: (stepID) => ({ stepID }) }),
        }, held.reason, held.code, held.retryAt).pipe(Effect.map((hold): SendHold => ({ reason: hold.reason, until: hold.retryAt })))
      // A directly signed provider's known hold, asked as its placement would answer it (`admissionQuote`, recorded
      // nowhere): none when it would go, when its pool has no login of its own (the host's goes out, as at the send),
      // or when its placement refuses it at the send anyway (a region refusal).
      const knownPlacement = (event: SendEvent) => Effect.gen(function* () {
        if (!(yield* hasDirectLogin(options.paced[event.model.providerID]))) return Option.none<Unplaced>()
        const priority = yield* priorityOf(event)
        return yield* withPool((pool) => pool.admissionQuote({
          providerID: event.model.providerID, sessionID: event.sessionID, kind: event.kind, model: event.model.id, priority,
        })).pipe(
          Effect.as(Option.none<Unplaced>()),
          Effect.catchTags({
            AccountsHeld: (held) => Effect.succeed(Option.some<Unplaced>({ reason: heldMessage(held), code: "account-held", retryAt: held.retryAt })),
            RequestHeld: (held) => Effect.succeed(Option.some<Unplaced>({ reason: requestHeldMessage(held), code: held.reasonCode, retryAt: held.retryAt })),
            ModelUnavailable: () => Effect.succeed(Option.none<Unplaced>()),
          }),
        )
      })
      yield* ctx.session.hook("experimental.model.resolve", (event) => Effect.suspend(() => {
        if (Option.isNone(stepIDOf(event))) return Effect.void
        canDeferPrimary = true
        // A directly signed provider's Step known to be held is deferred here, as an unplaced provider's is, before its
        // request or its socket is touched: a send refused on a socket closes it, and the retry would open another.
        if (directSigned(event.model.providerID))
          return knownPlacement(event).pipe(Effect.flatMap(Option.match({
            onNone: () => Effect.void,
            onSome: (held) => Effect.flatMap(recordUnplaced(event, held), (hold) => deferRoute(event, hold)),
          })))
        if (placed(event.model.providerID)) return Effect.void
        return gateActive(event, "known-hold", (hold) => deferRoute(event, hold))
      }))
      // A concrete check belongs to this callback's one send. The host
      // consumes success when it forwards that request or response.create;
      // no permit survives to another send, even on the same Step or socket.
      // A compaction or a generation has no Step to hold: it waits out the hold in the hook (`waitsInHook`).
      const gateSend = (event: SendEvent) => {
        if (waitsInHook(event.kind)) return untilAdmitted(event, askGate(event, "send"))
        return gateActive(event, "send", (hold) => refuseSend(event, hold))
      }
      // For a directly signed provider (no separate auth plugin), confirm or place the credential where its request carries
      // its login (`Carrier`: an HTTP request's headers, or a socket's handshake), sign it in place, and record the sent
      // placement without leaking internal headers. The hold of a placement that cannot go now is the answer, not yet
      // recorded (`Unplaced`): the request that meets it records it (`recordUnplaced`).
      const directPlace = (event: SendEvent & { readonly sessionID: SessionID; readonly agent: string }, carrier: Carrier) =>
        Effect.gen(function* () {
          const proposed = carrier.header(CREDENTIAL_HEADER)
          carrier.drop(CREDENTIAL_HEADER)
          carrier.drop(HANDOFF_HEADER)
          const found = Option.flatMap(Option.fromUndefinedOr(options.paced[event.model.providerID]), (id) =>
            Option.map(signerOf(id), (signer) => ({ poolID: id, signer })),
          )
          if (Option.isNone(found)) return Option.none<Unplaced>()
          const { poolID, signer } = found.value
          if (Option.isNone(proposed) && !(yield* hasDirectLogin(poolID))) return Option.none<Unplaced>()

          const inputBase = { providerID: event.model.providerID, sessionID: event.sessionID, kind: event.kind, model: event.model.id }
          const admitted = Option.match(Option.filter(Option.some(event.sessionID), () => event.kind === "primary"), {
            onNone: () => Effect.void,
            onSome: removeHeld,
          })
          const resolveKey = (credentialID: string) =>
            credentialOf(ctx, poolID)(credentialID).pipe(Effect.orElseSucceed(() => Option.none<Credential>()))

          if (Option.isSome(proposed)) {
            const candidate = proposed.value
            const cred = yield* resolveKey(candidate)
            if (Option.isSome(cred)) {
              const ok = yield* withPool((pool) => pool.confirmed(inputBase, candidate, admitted)).pipe(
                Effect.catchTag("RequestHeld", () => Effect.succeed(false)),
              )
              if (ok && carrier.sign(signer, cred.value, candidate)) {
                return Option.none<Unplaced>()
              }
            } else {
              yield* withPool((pool) => pool.refreshLogins(poolID))
              if (!(yield* hasDirectLogin(poolID))) return Option.none<Unplaced>()
            }
          }

          const placeOnce = (): Effect.Effect<Option.Option<Unplaced>> =>
            Effect.gen(function* () {
              const [terms, source, priority] = yield* Effect.all([
                cacheTerms(event.agent, event.sessionID, event.model.providerID),
                cacheOf(event.sessionID),
                priorityOf(event),
              ])
              const attempt = (retried: boolean): Effect.Effect<Option.Option<Unplaced>> =>
                withPool((pool) =>
                  pool.place({
                    priority,
                    ...inputBase,
                    ...terms,
                    ...Option.match(Option.fromUndefinedOr(source), { onNone: () => ({}), onSome: (of) => ({ cacheOf: of }) }),
                  }),
                ).pipe(
                  Effect.flatMap((chosen): Effect.Effect<Option.Option<Unplaced>> =>
                    Option.match(Option.fromUndefinedOr(chosen), {
                      onNone: () => Effect.succeed(Option.none<Unplaced>()),
                      onSome: ({ credentialID }) =>
                        resolveKey(credentialID).pipe(
                          Effect.flatMap(Option.match({
                            onSome: (cred) =>
                              sendRecords.withPermits(1)(admitted).pipe(
                                Effect.andThen(Effect.sync(() => {
                                  carrier.sign(signer, cred, credentialID)
                                })),
                                Effect.as(Option.none<Unplaced>()),
                              ),
                            onNone: () => {
                              if (retried) {
                                return Clock.currentTimeMillis.pipe(
                                  Effect.map((now) => Option.some<Unplaced>({ reason: "no available credential could be resolved", code: "placement-changed", retryAt: now + HOLD_STORE_RETRY_MS })),
                                )
                              }
                              return withPool((pool) => pool.refreshLogins(poolID)).pipe(
                                Effect.andThen(hasDirectLogin(poolID)),
                                Effect.flatMap((anyLeft) => Match.value(anyLeft).pipe(Match.when(true, () => attempt(true)), Match.orElse(() => Effect.succeed(Option.none<Unplaced>())))),
                              )
                            },
                          })),
                        ),
                    }),
                  ),
                  Effect.catchTag("AccountsHeld", (held) =>
                    Effect.succeed(Option.some<Unplaced>({ reason: heldMessage(held), code: "account-held", retryAt: held.retryAt })),
                  ),
                  Effect.catchTag("RequestHeld", (held) =>
                    Effect.succeed(Option.some<Unplaced>({ reason: requestHeldMessage(held), code: held.reasonCode, retryAt: held.retryAt })),
                  ),
                  // The provider refuses the model from this host's region: refused at once on the pool's words, never held.
                  Effect.catchTag("ModelUnavailable", (unavailable) => refuseUnavailable(event.model.providerID, unavailable)),
                )
              return yield* attempt(false)
            })

          if (waitsInHook(event.kind)) {
            // Such a request has no Step and waits here: its hold is recorded as it waits (`recordUnplaced`).
            yield* untilAdmitted(event, placeOnce().pipe(Effect.flatMap(Option.match({
              onNone: () => Effect.succeed(Option.none<SendHold>()),
              onSome: (held) => Effect.map(recordUnplaced(event, held), Option.some),
            }))))
            return Option.none<Unplaced>()
          }
          return yield* placeOnce()
        })

      const requestCarrier = (request: Request): Carrier => ({
        header: (name) => Option.fromNullishOr(request.headers.get(name)),
        drop: (name) => request.headers.delete(name),
        sign: (signer, credential, credentialID) => {
          if (!signer.sign(request, credential)) return false
          rememberSentPlacement(request, { credentialID })
          return true
        },
      })
      const directSignSend = (event: SendEvent & { readonly sessionID: SessionID; readonly agent: string; readonly request: Request; refuse?: { readonly reason: string; readonly until?: number } }) =>
        directPlace(event, requestCarrier(event.request)).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: (held) => Effect.flatMap(recordUnplaced(event, held), (hold) => refuseSend(event, hold)) })),
        )

      // A socket's auth is bound at its handshake, which the host runs for each exchange before it picks the
      // connection (headers that change open another): a directly signed provider's exchange is placed there, as its
      // HTTP request is, and its send goes on that placement (`socketTurns`: none, placed; a hold, recorded and held at
      // the send, whose Step it names). A held exchange keeps the headers the session's last placed one went out with
      // (`socketHeaders`), so the host stays on the socket it has and opens none to the provider while held.
      const socketTurns = new Map<string, Option.Option<Unplaced>>()
      const socketHeaders = new Map<string, Record<string, string>>()
      const handshakeCarrier = (event: { readonly sessionID: string; readonly url: string; headers: Record<string, string> }): Carrier => ({
        header: (name) => Option.map(Arr.findFirst(Object.entries(event.headers), ([key]) => key.toLowerCase() === name), ([, value]) => value),
        drop: (name) => {
          for (const key of Object.keys(event.headers)) if (key.toLowerCase() === name) Reflect.deleteProperty(event.headers, key)
        },
        sign: (signer, credential) => {
          const signed = new Request(SOCKET_SIGNING_URL, { headers: event.headers })
          if (!signer.sign(signed, credential)) return false
          event.headers = Object.fromEntries(signed.headers.entries())
          return true
        },
      })
      yield* ctx.session.hook("experimental.ws.handshake", (event) => Effect.suspend(() => {
        if (!directSigned(event.model.providerID)) return Effect.void
        return directPlace(event, handshakeCarrier(event)).pipe(Effect.map((turn) => {
          socketTurns.set(event.sessionID, turn)
          if (Option.isNone(turn)) socketHeaders.set(event.sessionID, { ...event.headers })
          else Option.map(Option.fromUndefinedOr(socketHeaders.get(event.sessionID)), (headers) => void (event.headers = { ...headers }))
        }))
      }))

      yield* ctx.session.hook("http.request", (event) => {
        if (signed(event.model.providerID)) return Effect.void
        if (directSigned(event.model.providerID)) return directSignSend(event)
        return gateSend(event)
      })
      yield* ctx.session.hook("experimental.ws.send", (event) => Effect.suspend(() => {
        if (!event.frame.startsWith('{"type":"response.create"') && !Option.exists(frameType(event.frame), ({ type }) => type === "response.create")) return Effect.void
        // The exchange's own handshake placed it (consumed here: the next exchange has its own); with none seen, the
        // socket is on the host's login and its gate answers, as for a provider the pool does not sign.
        const turn = Option.filter(Option.fromUndefinedOr(socketTurns.get(event.sessionID)), () => directSigned(event.model.providerID))
        socketTurns.delete(event.sessionID)
        return Option.match(turn, {
          onNone: () => gateSend(event),
          onSome: Option.match({ onNone: () => Effect.void, onSome: (held) => Effect.flatMap(recordUnplaced(event, held), (hold) => refuseSend(event, hold)) }),
        })
      }))

      // What a paced provider's response showed of the account's quota belongs
      // to the login OpenCode sends it on: the integration's active one.
      const observe = (providerID: string, read: (now: number) => QuotaReading | undefined, sentCredentialID: Option.Option<string> = Option.none()) => {
        const paced = Object.hasOwn(options.paced, providerID) ? options.paced[providerID] : undefined
        const source = paced === undefined ? undefined : meters.get(paced)
        if (paced === undefined || source === undefined) return Effect.void
        return Clock.currentTimeMillis.pipe(
          Effect.map(read),
          Effect.flatMap((reading) =>
            reading === undefined
              ? Effect.void
              : Option.match(sentCredentialID, {
                  onSome: (id) => source.observe(id, reading),
                  onNone: () =>
                    ctx.integration.connection
                      .active(paced)
                      .pipe(Effect.flatMap((connection) => (connection?.type === "credential" ? source.observe(connection.id, reading) : Effect.void))),
                }),
          ),
        )
      }

      // A refusal that leaves every account held answers in the pool's words, as the placement's refusal would: the host
      // asks the pool to fail over only while it has retries left, and a turn that failed over through them all would
      // end on the provider's refusal, with no time to try again. Its hold is recorded, so the session wakes when the
      // first account opens.
      const answerHeld = (event: { readonly sessionID: string; readonly kind: Model.PlaceInput["kind"]; readonly model: { readonly providerID: string; readonly id: string }; response: Response }, held: AccountsHeld) =>
        recordHeld({ sessionID: event.sessionID, providerID: event.model.providerID, kind: event.kind, model: event.model.id }, heldMessage(held),
          Option.match(Option.fromUndefinedOr(held.model), { onNone: (): HoldReason => "account-held", onSome: (): HoldReason => "model-limit" }), held.retryAt).pipe(
          Effect.tap(() => Option.match(Option.fromNullishOr(event.response.body), {
            onNone: () => Effect.void,
            onSome: (body) => Effect.promise(() => body.cancel()),
          })),
          Effect.map((hold) => {
            event.response = heldResponse(event.response.status, hold.reason, event.kind === "primary" && canDeferPrimary)
          }),
        )
      // A model the provider refuses from this host's region: the answer says so in the pool's words, and the host does
      // not send it again; no hold is recorded and nothing waits for it, since no login or wait changes it.
      const answerUnavailable = (event: { readonly model: { readonly providerID: string }; response: Response }, unavailable: ModelUnavailable) =>
        Option.match(Option.fromNullishOr(event.response.body), {
          onNone: () => Effect.void,
          onSome: (body) => Effect.promise(() => body.cancel()),
        }).pipe(Effect.map(() => {
          event.response = heldResponse(event.response.status, unavailableMessage(event.model.providerID, unavailable), false)
        }))
      // The provider's error type of a refusal (`rate_limit_error`), read from a copy of its body: the type alone,
      // never its message. None for an answer that is not a 4xx or whose body does not read.
      const errorTypeOf = (response: Response): Effect.Effect<Option.Option<string>> =>
        Option.match(Option.liftPredicate(response, (answer) => answer.status >= 400 && answer.status < 500), {
          onNone: () => Effect.succeed(Option.none()),
          onSome: (refused) => Effect.tryPromise(() => refused.clone().text()).pipe(
            Effect.map((text) => Option.map(readErrorType(text), (body) => body.error.type)),
            Effect.orElseSucceed(() => Option.none<string>()),
          ),
        })
      // A refused answer (a 4xx) as its provider classifies it (`refusalOf`): the pool takes the class, never the status.
      const refusedAnswer = (event: { readonly model: { readonly providerID: string }; readonly response: Response }) =>
        Effect.map(errorTypeOf(event.response), (errorType) => Option.map(Option.liftPredicate(event.response.status, (status) => status >= 400 && status < 500), (status) => {
          const answer: WireAnswer = { status, errorType, header: (name) => Option.fromNullishOr(event.response.headers.get(name)) }
          return { refusal: refusalOf(event.model.providerID)(answer), answered: answeredText(answer) }
        }))
      // A provider's answer as the pool reads it: a refusal holds what it says, a held answer speaks in the pool's words
      // (event.response replaced), and the quota it shows is observed. Local sessions' answers and boxes' alike.
      const onResponse = (event: { readonly sessionID: string; readonly kind: Model.PlaceInput["kind"]; readonly model: { readonly providerID: string; readonly id: string }; readonly request: Request; response: Response }) =>
        Effect.flatMap(refusedAnswer(event), Option.match({
          onNone: () => Effect.succeed(Option.none<AccountsHeld | ModelUnavailable>()),
          onSome: ({ refusal, answered }) => withPool((pool) =>
            pool.responded({
              providerID: event.model.providerID,
              sessionID: event.sessionID,
              kind: event.kind,
              refusal,
              answered,
              credentialID: Option.getOrUndefined(Option.map(sentPlacementOf(event.request), (sent) => sent.credentialID)),
              // A refusal of the request's model alone holds that model on the login, as long as the provider said.
              model: event.model.id,
              ...Option.match(Option.fromNullishOr(event.response.headers.get("retry-after")), {
                onNone: () => ({}), onSome: (retryAfter) => ({ retryAfter }),
              }),
              rateLimitHeaders: rateLimitHeaderNames(event.response.headers.keys()),
            }),
          ),
        })).pipe(
            Effect.flatMap(Option.match({
              onNone: () => Effect.void,
              onSome: (refusal) => Match.valueTags(refusal, {
                AccountsHeld: (held) => answerHeld(event, held),
                ModelUnavailable: (unavailable) => answerUnavailable(event, unavailable),
              }),
            })),
            Effect.andThen(
              observe(
                event.model.providerID,
                (now) => firstReading(METERS.map(({ meter }) => Option.fromUndefinedOr(meter.fromHeaders)), (read) => read((name) => Option.fromNullishOr(event.response.headers.get(name)), now)),
                Option.map(sentPlacementOf(event.request), (sent) => sent.credentialID),
              ),
            ),
          )
      yield* ctx.session.hook("http.response", onResponse)

      // The box endpoint's pool path (mods/pool/box-endpoint.ts, cmd/pool/box-endpoint): a box's request takes the path a
      // local session's request of its provider takes, by the same code, and its answer is read by `onResponse` as a
      // local one's is. A hold the pool meets placing it answers the box (429 until its end) and is recorded on no session.
      // - A directly signed provider: `directPlace`, the function its `http.request` hook runs (account choice, pacing,
      //   holds: `pool.place` records it), signed there.
      // - A provider its own auth plugin signs: its side's signer (host.ts `BoxSigner`), which runs that plugin's own
      //   request and response hooks, and asks the pool's own handoff decision (`pool.place`, then `pool.confirmed` once
      //   signed) for the login, as a local request whose proposal was held does.
      // Either way the request is one step of its session, started and ended here once, and counted as a local step is.
      let boxSteps = 0
      const boxPath: PoolPath = {
        send: (sent) => Effect.gen(function* () {
          const providerID = Option.getOrElse(Option.fromUndefinedOr(sent.providerID), () => "")
          const base = Option.orElse(Option.fromUndefinedOr(options.boxUpstreams[providerID]), () => Option.fromUndefinedOr(BOX_UPSTREAMS.get(providerID)))
          const signer = Option.filter(box.signer(providerID), () => signed(providerID))
          if (Option.isNone(base) || !(directSigned(providerID) || Option.isSome(signer))) return yield* new UpstreamFailed({ reason: `${providerID} is not served to boxes here` })
          const sessionID = yield* Schema.decodeUnknownEffect(HostSessionID)(sent.session).pipe(Effect.mapError(() => new UpstreamFailed({ reason: "not a session id" })))
          const headers = new Headers(Option.getOrElse(Option.fromUndefinedOr(sent.headers), () => ({})))
          headers.set("content-type", "application/json")
          // A provider the pool signs itself prepares a box's request at home as a local one is prepared (its side's
          // `boxPrepare`: the headers and body beside its login), or refuses it in its error envelope: nothing is sent, no step.
          const prepared = Option.match(Option.filter(boxPrepareOf(providerID), () => directSigned(providerID)), {
            onNone: () => ({ kind: "prepared" as const, body: sent.body }),
            onSome: (prepare) => prepare({ session: sent.session, headers, body: sent.body }),
          })
          if (prepared.kind === "refused")
            return {
              kind: "sent" as const,
              status: prepared.status,
              headers: { "content-type": "application/json" },
              chunks: Stream.make(new TextEncoder().encode(encodeRefusal({ type: "error", error: { type: prepared.type, message: prepared.message } }))),
            }
          const body = prepared.body
          const model = { providerID, id: boxModelOf(body) }
          // The step ends with its answer, however it ends, and counts as a local step does (session.step.ended:
          // Model.stepEnded keeps its spend, tallies its tokens and prices its load): the tokens the provider reported,
          // none when its usage never arrived (an aborted stream, a refusal, a hold), as a local step's tokens never reported.
          const used = usageReader(wireOf(sent.path))
          let ended = false
          const stepEnded = Effect.gen(function* () {
            if (ended) return
            ended = true
            const read = used.read()
            const at = yield* Clock.currentTimeMillis
            const messageID = `box_${Option.getOrElse(read.id, () => `${sessionID}_${at}_${(boxSteps += 1)}`)}`
            const usage = Option.map(read.tokens, (tokens): Model.StepUsage => ({ providerID, model: model.id, tokens }))
            // The cost a local step of this model and usage carries, from OpenCode's own source: the charge the endpoint
            // reported, else the host's catalog price of the model (box-endpoint/usage.ts `stepCost`).
            const catalog = yield* ctx.session.get({ sessionID }).pipe(
              Effect.flatMap((session) => ctx.model.list({ location: { directory: session.location.directory } })),
              Effect.map((answer) => Option.match(Arr.findFirst(answer.data, (each) => each.providerID === providerID && each.id === model.id), {
                onNone: (): ReadonlyArray<CatalogCost> => [],
                onSome: (each) => each.cost,
              })),
              Effect.orElseSucceed((): ReadonlyArray<CatalogCost> => []),
            )
            const cost = Option.match(read.tokens, { onNone: () => 0, onSome: (tokens) => stepCost(read.charged, tokens, catalog) })
            yield* withPool((pool) => pool.stepEnded(sessionID, cost, messageID, Option.getOrUndefined(usage)))
          })
          // The request is a step of its session, as a local one's (session.step.started): busy until it ends.
          yield* withPool((pool) => pool.stepStarted(sessionID, providerID, "session"))
          const placedAnswer = yield* Option.match(signer, {
            onSome: (signer) => signer.send({
              // This copy's location, as an auth plugin keys its own state (a test's context may name none).
              location: Option.map(Option.fromUndefinedOr(ctx.location), ({ directory, workspaceID }) => `${workspaceID}:${directory}`),
              sessionID,
              model,
              request: new Request(`${base.value}${sent.path}`, { method: "POST", headers, body: body.slice(), signal: sent.signal }),
              decide: (input) => handoff(Option.some(input), false),
              send: box.send,
              read: onResponse,
            }),
            onNone: () => Effect.gen(function* () {
              // The provider routes by a session header and may refuse a request without one: the box's own, else its home session.
              if (!headers.has("x-opencode-session")) headers.set("x-opencode-session", sent.session)
              const upstream = new Request(`${base.value}${sent.path}`, { method: "POST", headers, body: body.slice(), signal: sent.signal })
              const event = { kind: "primary" as const, sessionID, agent: "box", model, request: upstream }
              const held = yield* directPlace(event, requestCarrier(upstream))
              if (Option.isSome(held)) return { kind: "held" as const, until: held.value.retryAt }
              if (Option.isNone(sentPlacementOf(upstream))) return yield* new UpstreamFailed({ reason: `the pool has no ${providerID} login to send it on` })
              const answered = { ...event, response: yield* box.send(upstream, body, sent.signal) }
              yield* onResponse(answered)
              return { kind: "answered" as const, response: answered.response }
            }),
          }).pipe(Effect.onError(() => stepEnded.pipe(Effect.ignoreCause)))
          if (placedAnswer.kind === "held") {
            yield* stepEnded.pipe(Effect.ignoreCause)
            return placedAnswer
          }
          const response = placedAnswer.response
          return {
            kind: "sent" as const,
            status: response.status,
            headers: Object.fromEntries(["content-type", "retry-after", "x-should-retry"].flatMap((name) => Option.toArray(Option.map(Option.fromNullishOr(response.headers.get(name)), (value) => [name, value] as const)))),
            chunks: Stream.fromReadableStream({ evaluate: () => Option.getOrElse(Option.fromNullishOr(response.body), () => new ReadableStream<Uint8Array>()), onError: (cause) => new UpstreamFailed({ reason: String(cause) }) }).pipe(
              Stream.tap((chunk) => Effect.sync(() => used.feed(chunk))),
              // Counted before the box reads the answer's end, so what it does next sees it; an abort counts it as it ends.
              Stream.concat(Stream.drain(Stream.fromEffect(stepEnded.pipe(Effect.ignoreCause)))),
              Stream.ensuring(stepEnded.pipe(Effect.ignoreCause)),
            ),
          }
        }),
      }
      // In the plugin's scope: its end (the server stops) ends every grant. Built at the first box call, once: a server
      // that never serves a box makes no file and runs no process for it.
      const pluginScope = yield* Effect.scope
      const boxHost = yield* Effect.context<never>()
      const boxServicesMade = yield* Ref.make(Option.none<Result.Result<BoxServices, Error>>())
      const boxServicesOnce = yield* Semaphore.make(1)
      const buildBoxServices = Effect.result(boxServices(boxPath, {
        has: (session) => Option.match(Schema.decodeUnknownOption(HostSessionID)(session), {
          onNone: () => Effect.succeed(false),
          onSome: (sessionID) => ctx.session.get({ sessionID }).pipe(Effect.as(true), Effect.orElseSucceed(() => false)),
        }),
      }, pluginScope, box).pipe(Effect.provideContext(boxHost)))
      const boxServicesBuilt = boxServicesOnce.withPermits(1)(Effect.gen(function* () {
        const made = yield* Ref.get(boxServicesMade)
        if (Option.isSome(made)) return made.value
        const built = yield* buildBoxServices
        yield* Ref.set(boxServicesMade, Option.some(built))
        return built
      }))
      const boxesOr = <A>(use: (services: BoxServices) => Effect.Effect<A>) =>
        Effect.flatMap(boxServicesBuilt, (built) => Result.match(built, {
          onSuccess: use,
          onFailure: (error) => Effect.succeed<A | { readonly ok: false; readonly error: string }>({ ok: false, error: `the box endpoint cannot start here: ${error.message}` }),
        }))

      if (meters.size > 0)
        yield* ctx.session.hook("experimental.ws.receive", (event) =>
          observe(event.model.providerID, (now) => firstReading(METERS.map(({ meter }) => Option.fromUndefinedOr(meter.fromFrame)), (read) => read(event.frame, now))),
        )

      // A failed request the host would send again: at once where the login it went out on is now held. A
      // compaction's never sleeps a provider's retry-after (`compactionRetry`), and one line says what became of it.
      yield* ctx.session.hook("retry", (event) => {
        const kind = requestKinds.of(event.sessionID)
        return withPool((pool) => pool.retry({ providerID: event.model.providerID, sessionID: event.sessionID, error: event.error.type, model: event.model.id, kind })).pipe(
          Effect.flatMap((failOver) => {
            if (kind !== "compaction") return Effect.sync(() => {
              if (failOver) event.decision = { retry: true, delay: 0 }
            })
            return Option.match(compactionRetry(event.decision, event.error.type, failOver), {
              onNone: () => Effect.void,
              onSome: ({ decision, said }) => Effect.andThen(
                Effect.sync(() => { event.decision = decision }),
                Effect.logInfo(`pool: the compaction of ${event.sessionID} failed: ${said}`),
              ),
            })
          }),
        )
      })

      // The model each step runs, by its assistant message, from its start until it ends: the end names none.
      const stepModels = new Map<string, { readonly providerID: string; readonly id: string }>()
      // The models this server's sessions stepped on lately, newest last: `pool_available` asks of them by default.
      const recentModels = new Set<string>()

      /** What an ended step used, for the limit tally: a paced provider's step went out on the integration's active login. */
      const usageOf = (data: { readonly assistantMessageID?: string; readonly tokens?: unknown }): Effect.Effect<Model.StepUsage | undefined> => {
        const model = data.assistantMessageID === undefined ? undefined : stepModels.get(data.assistantMessageID)
        if (data.assistantMessageID !== undefined) stepModels.delete(data.assistantMessageID)
        const tokens = tokensOf(data.tokens)
        if (model === undefined || tokens === undefined) return Effect.succeed(undefined)
        const usage = { providerID: model.providerID, model: model.id, tokens }
        const paced = Object.hasOwn(options.paced, model.providerID) ? options.paced[model.providerID] : undefined
        if (paced === undefined || placed(model.providerID)) return Effect.succeed<Model.StepUsage>(usage)
        return ctx.integration.connection.active(paced).pipe(
          Effect.map((connection): Model.StepUsage => (connection?.type === "credential" ? { ...usage, credentialID: connection.id } : usage)),
          Effect.orElseSucceed((): Model.StepUsage => usage),
        )
      }

      // The sessions whose newest turn ended with background work still running (their own shell or subagent, or a
      // descendant's): the host reports such a turn as `running` and the work's end wakes the session, so it has not
      // handed back. Each turn's end sets it again before its execution's end is published. A plugin reload between the
      // two forgets it; one in the wait does not matter, for the run's force is stored.
      const waitingOnWork = new Set<string>()
      yield* ctx.session.hook("experimental.idle", (event) => Effect.sync(() => {
        if (event.background.length > 0) waitingOnWork.add(event.sessionID)
        else waitingOnWork.delete(event.sessionID)
      }))

      // A session going idle ends its run; a step's price counts on its account, and its tokens in the limit tally.
      // The host has no idle event: an execution that succeeded, failed or was interrupted is the session going
      // idle, as the host's own Idle message reads it. A shutdown is not: the resumed execution goes on with the run.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.deleted", "session.step.started", "session.step.ended", "credential.updated", "credential.switched", ...EXECUTION_ENDED] }).pipe(
          Stream.runForEach((event) => {
            if (event.type === "credential.updated" || event.type === "credential.switched") {
              const integrationID = event.data.integrationID
              if (!poolIDs.has(integrationID)) return Effect.void
              return Effect.gen(function* () {
                const current = yield* loginOf(integrationID).pipe(Effect.orElseSucceed(() => ({ active: false, id: Option.none<string>() })))
                if (!current.active) lastLogin.delete(integrationID)
                yield* withPool((pool) => pool.refreshLogins(PoolId.make(integrationID)))
                // A login the held work never had: what it holds not yet due is asked again now, as after a lift by hand.
                yield* ringLift
                yield* Effect.sync(() => wakeBells().forEach((ring) => ring()))
              }).pipe(Effect.ignoreCause)
            }
            // A removed session's run is gone: its force with it.
            if (event.type === "session.deleted")
              return sendRecords.withPermits(1)(removeHeld(event.data.sessionID)).pipe(
                Effect.tap(() => Effect.sync(() => waitingOnWork.delete(event.data.sessionID))),
                Effect.andThen(withPool((pool) => pool.endForce(event.data.sessionID))), Effect.ignoreCause)
            if (event.type === "session.execution.interrupted") {
              if (event.data.reason === "shutdown") return Effect.void
              return withPool((pool) => pool.release(event.data.sessionID))
            }
            // A turn that ended to wait on its own background work is woken by it: the same run goes on then.
            if (event.type === "session.execution.succeeded") return withPool((pool) => pool.release(event.data.sessionID, waitingOnWork.has(event.data.sessionID)))
            // A turn the pool's own hold ended (its held row, still held) resumes by itself: the same run goes on then.
            if (event.type === "session.execution.failed")
              return heldSend(event.data.sessionID).pipe(
                Effect.map((held) => held.state === "held"),
                Effect.orElseSucceed(() => false),
                Effect.flatMap((held) => withPool((pool) => pool.release(event.data.sessionID, held))),
              )
            if (event.type === "session.step.started") {
              // A step that never ends leaves its entry: past a bound, the oldest go.
              if (stepModels.size >= STEP_MODELS) stepModels.delete(stepModels.keys().next().value ?? "")
              if (event.data.model === undefined) return Effect.void
              stepModels.set(event.data.assistantMessageID, event.data.model)
              const seen = `${event.data.model.providerID}/${event.data.model.id}`
              recentModels.delete(seen)
              recentModels.add(seen)
              if (recentModels.size > RECENT_MODELS) recentModels.delete(recentModels.values().next().value ?? "")
              // The session is busy, an agent running for the reset forecast, until it goes idle.
              const providerID = event.data.model.providerID
              return withPool((pool) => pool.stepStarted(event.data.sessionID, providerID, "session"))
            }
            return usageOf(event.data).pipe(
              Effect.flatMap((usage) =>
                withPool((pool) => pool.stepEnded(event.data.sessionID, Number(event.data.cost), event.data.assistantMessageID, usage)),
              ),
            )
          }),
          Effect.ignoreCause,
        ),
      )

      // What a start on each provider and model would get now (available.ts): built at most once a minute, and again
      // when the pool changed or a hold in it ended; pools and host sides run concurrently, each bounded so one slow
      // or dead source degrades to unread while every other provider is still answered within the 1 s budget.
      let availableCache = Option.none<Available.Cached>()
      const configuredPoolNames = (skip: ReadonlySet<string>) => {
        const byPool = new Map<string, Array<string>>()
        for (const [providerID, poolID] of [...Object.entries(options.providers), ...Object.entries(options.paced)]) {
          if (skip.has(providerID)) continue
          const list = Option.getOrElse(Option.fromUndefinedOr(byPool.get(poolID)), (): Array<string> => [])
          if (!list.includes(providerID)) list.push(providerID)
          byPool.set(poolID, list)
        }
        return [...byPool.values()].map((list) => list.join(", "))
      }
      const availableText = (input: Available.AvailableToolInput, sessionID: string) => Effect.gen(function* () {
        const named = [...Option.getOrElse(Option.fromUndefinedOr(input.models), () => [])].toSorted()
        const key = [sessionID, ...named].join(" ")
        const now = yield* Clock.currentTimeMillis
        const changes = yield* withPool((pool) => pool.changes).pipe(
          Effect.timeoutOption("250 millis"),
          Effect.catchCause(() => Effect.succeedNone),
        )
        const kept = Option.flatMap(changes, (count) => Option.filter(availableCache, (cached) => Available.stillFresh(cached, key, now, count)))
        if (Option.isSome(kept)) return Available.availableText(kept.value.built, now)
        const untracked = yield* untrackedRoutes.pipe(
          Effect.timeoutOption("250 millis"),
          Effect.map(Option.getOrElse((): Record<string, Record<string, typeof noLogin.tracking>> => ({}))),
          Effect.catchCause(() => Effect.succeed<Record<string, Record<string, typeof noLogin.tracking>>>({})),
        )
        const unpaced = Object.values(untracked).flatMap((routes) => Object.keys(routes))
        const skip = new Set(unpaced)
        const asked = [...named, ...recentModels].flatMap((name) => Option.toArray(Available.parseModel(name)))
        const poolsEffect = withPool((pool) => pool.available(asked, skip, sessionID)).pipe(
          Effect.timeoutOption("800 millis"),
          Effect.map(Option.getOrElse(() => configuredPoolNames(skip).map((name) => Available.unreadPool(name, "no answer within 800 ms")))),
          Effect.catchCause(() => Effect.succeed(configuredPoolNames(skip).map((name) => Available.unreadPool(name, "the pool could not be read")))),
        )
        const moreEffect = Effect.forEach(
          [...started.entries()],
          ([id, side]) =>
            Option.match(Option.fromUndefinedOr(side.available), {
              onNone: () => Effect.succeed<Available.AvailableLines>({ lines: [], ends: [] }),
              onSome: (read) =>
                read.pipe(
                  Effect.timeoutOption("750 millis"),
                  Effect.map(Option.getOrElse(() => Available.unreadSide(Option.getOrElse(Option.fromUndefinedOr(side.availableName), () => id), "no answer within 750 ms"))),
                  Effect.catchCause(() => Effect.succeed(Available.unreadSide(Option.getOrElse(Option.fromUndefinedOr(side.availableName), () => id), "its source could not be read"))),
                ),
            }),
          { concurrency: 8 },
        )
        const [pools, more] = yield* Effect.all([poolsEffect, moreEffect], { concurrency: 2 })
        const built = { builtAt: now, sabbath: Available.sabbathEnd(now), pools, unpaced, more: more.flatMap((side) => side.lines), moreEnds: more.flatMap((side) => side.ends) }
        if (Option.isSome(changes) && !Available.hasUnread(built)) {
          availableCache = Option.some({ key, changes: changes.value, endsAt: Available.endsAt(built), built })
        }
        return Available.availableText(built, now)
      }).pipe(
        Effect.timeoutOption("1 second"),
        Effect.map(Option.getOrElse(() => Available.NOT_ANSWERING)),
        Effect.catchCause(() => Effect.succeed(Available.NOT_ANSWERING)),
      )

      // The owner's session starts, reads, ends or plans a push; the calling session scopes one that names `session`.
      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: "pool_push",
          description: PUSH_DESCRIPTION,
          input: PushToolInput,
          // A direct tool beside the others, so it is offered without code mode and reached from a kernel cell.
          options: { codemode: false },
          execute: (input, context) =>
            untrackedPools.pipe(Effect.flatMap((untracked) => withPool((pool) => pool.push({ ...input, sessionID: context.sessionID }, untracked)))).pipe(
              // A status names each host side's own rows too, as last read.
              Effect.flatMap((answer) =>
                Effect.map(
                  Effect.reduce([...started.values()], () => answer.text, (text, side) => Option.match(Option.fromUndefinedOr(side.pushText), { onNone: () => Effect.succeed(text), onSome: (more) => more(input.action, text) })),
                  (text) => ({ ...answer, text }),
                ),
              ),
              Effect.flatMap((answer) => Effect.map(withMeters(answer.text), (text) => ({ ...answer, text }))),
              Effect.flatMap((answer) =>
                answer.ok
                  ? Effect.succeed({ content: [{ type: "text" as const, text: answer.text }] })
                  : Effect.fail(new Tool.Error({ message: answer.text, error: answer })),
              ),
            ),
        })
        editor.add({
          name: Available.AVAILABLE_TOOL,
          description: Available.AVAILABLE_DESCRIPTION,
          input: Available.AvailableToolInput,
          options: { codemode: false },
          execute: (input, context) => availableText(input, context.sessionID).pipe(Effect.map((text) => ({ content: [{ type: "text" as const, text }] }))),
        })
        for (const side of HOSTS)
          if ("tools" in side) for (const [name, tool] of Object.entries(side.tools({ plugin: ctx, own: startedOf(side.provider.id) }))) editor.add({ ...tool, name })
      })

      // The pool's own RPC has no error to answer with: a pool whose logins
      // cannot be read fails the call, and its caller goes on without it. An
      // RPC that cannot be registered stops the plugin.
      const decodeHandoff = Schema.decodeUnknownOption(HandoffInput)
      const handoffUnavailable = (sessionID: string) => Clock.currentTimeMillis.pipe(Effect.map((now) =>
        Handoff.cases.Held.make({ message: requestHeldMessage(RequestHeld.make({
          sessionID, ...storeHeld(now + HOLD_STORE_RETRY_MS, now),
        })), retryAt: now + HOLD_STORE_RETRY_MS }),
      ))
      // `record`: a hold the decision meets is recorded on the session's Step (a local request's), or only answered (a box's:
      // its 429 is the answer, and nothing waits on its home session).
      const handoff = (decoded: Option.Option<HandoffInput>, record = true) => Effect.gen(function* () {
        if (Option.isNone(decoded)) return yield* handoffUnavailable("")
        const { candidate, agent, stepID, ...request } = decoded.value
        const priority = yield* priorityOf(request)
        const scope = { ...request, ...Option.match(Option.fromUndefinedOr(stepID), { onNone: () => ({}), onSome: (stepID) => ({ stepID }) }) }
        const refused = (reason: string, reasonCode: HoldReason, retryAt: number) =>
          Match.value(record).pipe(
            Match.when(true, () => recordHeld(scope, reason, reasonCode, retryAt).pipe(
              Effect.map((hold) => Handoff.cases.Held.make({ message: hold.reason, retryAt: hold.retryAt })),
            )),
            Match.orElse(() => Effect.succeed(Handoff.cases.Held.make({ message: reason, retryAt }))),
          )
        const decision = yield* withPool((pool) => Effect.gen(function* () {
          if (!active) return yield* handoffUnavailable(request.sessionID)
          const admitted = Effect.suspend(() => {
            if (!active || request.keepalive === true || scope.kind !== "primary") return Effect.void
            return removeHeld(scope.sessionID)
          })
          if (yield* pool.confirmed(request, candidate, admitted)) {
            if (active) return Handoff.cases.Send.make({})
            return yield* handoffUnavailable(request.sessionID)
          }
          if (request.keepalive === true) return Handoff.cases.Held.make({ message: "the keepalive's prepared login is held or no longer registered" })
          const terms = yield* cacheTerms(agent, request.sessionID, request.providerID)
          const source = Option.fromUndefinedOr(yield* cacheOf(HostSessionID.make(request.sessionID)))
          const placed = yield* pool.place({
            priority,
            ...request,
            ...terms,
            ...Option.match(source, { onNone: () => ({}), onSome: (cacheOf) => ({ cacheOf }) }),
          })
          const placement = Option.fromUndefinedOr(placed)
          if (Option.isNone(placement)) return yield* handoffUnavailable(request.sessionID)
          const ttl = Option.fromUndefinedOr(placement.value.cacheLifeMs)
          return Handoff.cases.Prepare.make({
            credentialID: placement.value.credentialID,
            ...Option.match(ttl, { onNone: () => ({}), onSome: (life) => ({ cacheTTL: ttlOf(life) }) }),
          })
        })).pipe(Effect.catchTags({
          AccountsHeld: (held) => refused(heldMessage(held), "account-held", held.retryAt),
          // Only a provider whose side reads a region refusal marks one (Go), and none of those hands off: a held answer
          // in the pool's words, until the mark lapses.
          ModelUnavailable: (unavailable) => refused(unavailableMessage(request.providerID, unavailable), "model-unavailable", unavailable.until),
          RequestHeld: (held) => refused(requestHeldMessage(held), held.reasonCode, held.retryAt),
        }))
        return decision
      })
      // The owner's hand (cmd/pool/lift.ts) on its own protocol: no tool offers or forwards it.
      yield* ctx.rpc
        .register(POOL_HAND, {
          holds: () => withPool((pool) => pool.holds).pipe(Effect.map((rows) => ({ holds: rows }))),
          lift: (input) =>
            Option.match(Schema.decodeUnknownOption(Model.LiftRequest)(input), {
              onNone: () => Effect.succeed<Model.LiftAnswer>({ lifted: [], refused: [{ pool: "", account: "", reason: "not a lift request: { pool, account?, model? }" }] }),
              onSome: liftByHand,
            }),
          boxOpen: (input) => Option.match(decodeBoxOpen(input), {
            onNone: () => Effect.succeed({ ok: false, error: "not a box open: { box, session, providers? }" }),
            onSome: ({ box, session, provider, providers }) => boxesOr((boxes) => boxes.models.open(session, box, Option.getOrUndefined(Option.orElse(Option.fromUndefinedOr(providers), () => Option.map(Option.fromUndefinedOr(provider), (one) => [one])))).pipe(
              Effect.flatMap(() => Effect.map(boxes.models.grants(), (held) => ({ ok: true, ...grantJson(box, Option.fromUndefinedOr(held.find((each) => each.box === box))) }))),
              Effect.catch((error) => Effect.succeed({ ok: false, error: Match.value(error).pipe(Match.tag("BoxFailed", (failed) => failed.reason), Match.orElse((other) => other._tag)) })),
            )),
          }),
          boxClose: (input) => Option.match(decodeBoxClose(input), {
            onNone: () => Effect.succeed({ ok: false, error: "not a box close: { box }" }),
            onSome: ({ box }) => boxesOr((boxes) => Effect.gen(function* () {
              const found = Option.fromUndefinedOr((yield* boxes.models.grants()).find((each) => each.box === box))
              if (Option.isNone(found)) return { ok: false, error: `no grant for ${box}` }
              yield* boxes.models.close(found.value.grant.session).pipe(Effect.ignore)
              return { ok: true, box, session: found.value.grant.session }
            })),
          }),
          boxList: () => boxesOr((boxes) => Effect.map(boxes.models.grants(), (held) => ({ ok: true, grants: held.map((each) => grantJson(each.box, Option.some(each))) }))),
        })
        .pipe(Effect.orDie)
      yield* ctx.rpc
        .register(POOL_STATUS, {
          pace: (input) => Effect.gen(function* () {
            const provider = providerOf(input)
            const integration = Option.filter(tracked(provider), () => !signed(provider))
            if (Option.isSome(integration)) {
              const tracking = yield* routeTracking(integration.value, {
                providerID: provider, sessionID: Option.getOrElse(Option.fromUndefinedOr(sessionOf(input)), () => ""),
                kind: "primary", model: modelOf(input) ?? "",
              })
              if (Option.isSome(tracking)) return tracking.value
            }
            return yield* withPool((pool) => pool.pace(provider, modelOf(input), sessionOf(input), dispatchOf(input), { forced: forceOf(input) }))
          }).pipe(Effect.orDie),
          heldSend: ({ sessionID }) => heldSend(sessionID),
          handoff: (input) => handoff(decodeHandoff(input)),
          status: () => Effect.gen(function* () {
            const status = { ...yield* withPool((pool) => pool.status) }
            for (const [id, routes] of Object.entries(yield* untrackedRoutes)) {
              const entry = Option.fromUndefinedOr(status[id])
              if (Option.isSome(entry)) status[id] = { ...entry.value, untrackedRoutes: { ...entry.value.untrackedRoutes, ...routes } }
            }
            // A paced account whose meter cannot be read says so in its row.
            for (const meter of yield* unreadableMeters) {
              const entry = Option.fromUndefinedOr(status[meter.pool])
              if (Option.isSome(entry))
                status[meter.pool] = { ...entry.value, accounts: entry.value.accounts.map((account) => Match.value(account.credentialID === meter.credentialID).pipe(
                  Match.when(true, () => ({ ...account, meter: meter.text })), Match.orElse(() => account))) }
            }
            // The host sides' own rows, in the same rows as the pools' accounts.
            for (const side of started.values()) for (const rows of Option.toArray(Option.fromUndefinedOr(side.status))) Object.assign(status, yield* rows)
            return status
          }).pipe(Effect.orDie),
          // A malformed question names no session: it has no account to name.
          session: (input) =>
            Option.match(decodeSessionQuery(input), { onNone: () => Effect.succeed({}), onSome: (query) => withPool((pool) => pool.session(query)) }),
          alerts: () => withPool((pool) => pool.alerts),
          // A malformed question names no session: it has no steps.
          logins: (input) => Option.match(decodeLoginsQuery(input), { onNone: () => Effect.succeed({ steps: [] }), onSome: (query) => withPool((pool) => pool.logins(query)) }),
          // A malformed question names no provider: nothing started.
          started: (input) =>
            Option.match(decodeStartedQuery(input), {
              onNone: () => Effect.succeed({}),
              onSome: ({ providerID, model, launchID, sessionID }) => withPool((pool) => pool.started(providerID, model, launchID, sessionID)).pipe(Effect.as({})),
            }),
          reserveLaunch: (input) => Schema.decodeUnknownEffect(LaunchRequest)(input).pipe(
            Effect.flatMap((request) => Effect.gen(function* () {
              const integration = Option.filter(tracked(request.providerID), () => !signed(request.providerID))
              if (Option.isSome(integration)) {
                const tracking = yield* routeTracking(integration.value, { ...request, kind: "primary" })
                if (Option.isSome(tracking)) return tracking.value
              }
              return yield* withPool((pool) => pool.reserveLaunch(request))
            })), Effect.orDie,
          ),
          bindLaunch: (input) => Schema.decodeUnknownEffect(Schema.Struct({ launchID: Schema.String, sessionID: Schema.String }))(input).pipe(
            Effect.flatMap(({ launchID, sessionID }) => withPool((pool) => pool.bindLaunch(launchID, sessionID))), Effect.as({}), Effect.orDie,
          ),
          // A malformed question forces nothing.
          forceRun: (input) => Schema.decodeUnknownEffect(Model.ForceRunInput)(input).pipe(
            Effect.flatMap((request) => withPool((pool) => pool.forceRun(request))), Effect.orDie,
          ),
          report: () => withPool((pool) => pool.report),
          fleet: () => withPool((pool) => pool.fleet),
          resets: () => withPool((pool) => pool.resets),
          // A malformed lease message is refused: no lease is lent on it.
          lease: (input) =>
            Option.match(decodeLease(input), {
              onNone: () => Effect.succeed({ granted: false, reason: "not a lease message" }),
              onSome: (message) => withPool((pool) => pool.lease(message)),
            }),
          limits: () => withPool((pool) => pool.limits),
          // A malformed push request changes nothing.
          push: (input) =>
            Option.match(decodePush(input), {
              onNone: () => Effect.succeed({ ok: false, text: "not a push request", pushes: [] }),
              onSome: (request) => untrackedPools.pipe(Effect.flatMap((untracked) => withPool((pool) => pool.push(request, untracked)))).pipe(Effect.flatMap((answer) => Effect.map(withMeters(answer.text), (text) => ({ ...answer, text })))),
            }),
          // Each reporting provider's status method, under its id: its peer report's answer, passed through unread.
          ...Rec.map(REPORT_METHODS, (_, id) => (input: Unread) =>
            Option.match(Option.fromUndefinedOr(startedOf(id).report), {
              onNone: () => Effect.succeed<Schema.Json>({}),
              onSome: (report) => report.status(Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)(input), () => ({}))),
            })),
          // Asked as the session wakes (idle compaction's `experimental.wake`), before its turn builds a request: the
          // placement its next primary request would get now, with its agent's lifetime, its fork's source and its
          // priority, recorded nowhere. A pool that cannot answer says it stays.
          // The cache mod's keep-warm ping, priced: a keep-warm step on the session's login (Step.keepWarm), never a turn's.
          keepWarm: (spent) => withPool((pool) => pool.keepWarmSpent(spent.sessionID, spent.cost, Option.fromUndefinedOr(spent.login))).pipe(Effect.as({})),
          move: (query) => Effect.gen(function* () {
            const terms = yield* Option.match(Option.fromUndefinedOr(query.agent), {
              onNone: () => Effect.succeed<CacheTerms>({}),
              onSome: (agent) => cacheTerms(agent, query.sessionID, query.providerID),
            })
            const source = yield* Option.match(Schema.decodeUnknownOption(HostSessionID)(query.sessionID), {
              onNone: () => Effect.succeed(Option.none<string>()),
              onSome: (sessionID) => cacheOf(sessionID).pipe(Effect.map(Option.fromUndefinedOr)),
            })
            const request = { providerID: query.providerID, sessionID: query.sessionID, kind: "primary" as const, model: query.model }
            const priority = yield* priorityOf(request)
            const move = yield* withPool((pool) => pool.moving({
              priority,
              ...request,
              ...terms,
              ...Option.match(source, { onNone: () => ({}), onSome: (cacheOf) => ({ cacheOf }) }),
            }))
            return Option.match(move, {
              onNone: (): MoveAnswer => ({ moving: false }),
              onSome: (found): MoveAnswer => ({ moving: true, ...found }),
            })
          }),
        })
        .pipe(Effect.orDie)
    }),
  })

const decodeSessionQuery = Schema.decodeUnknownOption(SessionQuery)
const decodeLoginsQuery = Schema.decodeUnknownOption(LoginsQuery)
const decodeStartedQuery = Schema.decodeUnknownOption(StartedQuery)
const decodeLease = Schema.decodeUnknownOption(LeaseMessage)
const decodePush = Schema.decodeUnknownOption(PushRequest)

const providerOf = (input: unknown) =>
  typeof input === "object" && input !== null && "providerID" in input ? String(input.providerID) : ""

/** The model a pace question names, if it names one as a string. */
const modelOf = (input: unknown) =>
  typeof input === "object" && input !== null && "model" in input && typeof input.model === "string" ? input.model : undefined

/** Whether a pace question is a request's at its dispatch (a send outside the host's hooks, the cache's keepalive), not a start's. */
const dispatchOf = Schema.is(Schema.Struct({ dispatch: Schema.Literal(true) }))
/** A start's pace asked with its orchestrator's force (orchestrate sends it only for an orchestrator's start). */
const forceOf = Schema.is(Schema.Struct({ force: Schema.Literal(true) }))

/** The session a pace question comes from, if it names one: the one whose start waits when the pace holds it. */
const sessionOf = (input: unknown) =>
  typeof input === "object" && input !== null && "sessionID" in input && typeof input.sessionID === "string" && input.sessionID !== ""
    ? input.sessionID
    : undefined

export default make(live, LIVE_STORE_HOST, LedgerLive.processHoldAuthority().lock, liveRoot)
