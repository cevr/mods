// The pool's seam to a provider, and where every usage reading is kept. One
// Layer of PoolProvider per provider, in the provider's own folder; laws.ts
// states what each owes. `Providers` is every provider of this host by id, built
// from those Layers in one place (registry.ts), and the only thing the core reads
// a provider through.
import { Context, type Effect, type Layer, type Option, Schema, type Stream } from "effect"
import type { Account, AccountId, AccountsUnavailable, Answer, ClaimAnswer, LaunchAnswer, LaunchAsk, Limit, Provider, ProviderId, Usage, UsageKey, UsageRecord, UsageUnread } from "./domain.ts"

/** A usage that reached the provider's Layer without being asked: carried by one of its responses or frames, or by another host's report of the account. */
export interface Observed {
  readonly account: AccountId
  readonly usage: Usage
}

/** One provider: its data, and what the pool asks of it. No answer holds a token or a key. */
export class PoolProvider extends Context.Service<
  PoolProvider,
  {
    /** Who the provider is: constant for the Layer's life. */
    readonly provider: Provider
    /** Its signed-in accounts on this host, in its own order, each once. Read again at most every so often unless `force`. */
    readonly accounts: (force: boolean) => Effect.Effect<ReadonlyArray<Account>, AccountsUnavailable>
    /** One account's usage, asked of the provider now (or a held answer young enough): every window as a list. */
    readonly usage: (account: AccountId) => Effect.Effect<Usage, UsageUnread>
    /**
     * The usages that reached it unasked, as they arrive: what its responses and
     * frames carried, or, for a provider whose responses carry none, what other
     * hosts reported of its accounts. It may repeat an asked usage (the store
     * joins a reading recorded twice), and is empty where nothing carries one.
     */
    readonly observed: Stream.Stream<Observed>
    /** What an answer of the provider says of a limit: none for an answer that is no limit. Pure of the clock: `now` is when the answer was seen. */
    readonly limitOf: (answer: Answer, now: number) => Option.Option<Limit>
    /** Claim a reset on an account. An outcome always: a provider with no resets answers `no-credit`. */
    readonly claim: (input: { readonly account: AccountId; readonly creditID: string; readonly requestID: string }) => Effect.Effect<ClaimAnswer>
    /** The provider's own word on a launch beyond its windows. A provider that is not gated admits. */
    readonly gate: (ask: LaunchAsk) => Effect.Effect<LaunchAnswer>
  }
>()("dotfiles-opencode/pool/provider/PoolProvider") {}

/** What a provider's folder gives the registry: its data, and its Layer over one integration's logins. */
export interface Folder<E = never, R = never> {
  readonly provider: Provider
  readonly layerOf: (integrationID: string) => Layer.Layer<PoolProvider, E, R>
}

/**
 * Every provider of this host, one service for each integration it answers:
 * those the host's configuration binds to it, else its defaults (`bind`). An
 * integration id is the configuration's to choose; a provider's data only says
 * where it signs in when the configuration is silent.
 */
export class Providers extends Context.Service<
  Providers,
  {
    /** One service for each bound integration, in `bind`'s order. */
    readonly all: ReadonlyArray<PoolProvider["Service"]>
    /** The provider's service over the first integration it answers. */
    readonly byId: (id: ProviderId) => Option.Option<PoolProvider["Service"]>
    /** The provider whose accounts an integration's logins are, over that integration: none for one nobody binds or defaults to. */
    readonly ofIntegration: (integrationID: string) => Option.Option<PoolProvider["Service"]>
  }
>()("dotfiles-opencode/pool/provider/Providers") {}

/** The usage store could not be read or written. */
export class UsageStoreUnavailable extends Schema.TaggedError<UsageStoreUnavailable>()("UsageStoreUnavailable", {
  message: Schema.String,
}) {}

/**
 * The kept usage: every reading of every provider in one store, keyed by
 * provider, account and window. Records only join: the same record twice is one,
 * and what is read does not depend on the order they were recorded in, so the
 * copies of a host and its hosts may all record. A window's records reach back
 * USAGE_RETAIN_MS from its newest one and no further (the newest is always
 * kept): the store, not its callers, forgets the older ones, and what it answers
 * depends only on the records it was given, never on a clock.
 */
export class UsageStore extends Context.Service<
  UsageStore,
  {
    readonly record: (records: ReadonlyArray<UsageRecord>) => Effect.Effect<void, UsageStoreUnavailable>
    /** The newest record of each window of an account, by window key. */
    readonly latest: (provider: ProviderId, account: AccountId) => Effect.Effect<ReadonlyArray<UsageRecord>, UsageStoreUnavailable>
    /** One window's records from `since` on, oldest first. */
    readonly history: (key: UsageKey, since: number) => Effect.Effect<ReadonlyArray<UsageRecord>, UsageStoreUnavailable>
  }
>()("dotfiles-opencode/pool/provider/UsageStore") {}
