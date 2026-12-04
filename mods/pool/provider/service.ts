// The pool's seam to a provider, and where every usage reading is kept. One
// Layer of PoolProvider per provider, in the provider's own folder; laws.ts
// states what each owes. `Providers` is every provider of this host by id, built
// from those Layers in one place (registry.ts), and the only thing the core reads
// a provider through.
import { Context, Effect, HashMap, type Layer, Option, Ref, Schema, Semaphore, type Stream } from "effect"
import type { StoreRefreshes } from "../alerts.ts"
import type { SourceStatus } from "../status.ts"
import type { Learned, Standing, StoredMessage } from "./worth.ts"
import { type Said, type SignInMark, signInStep, UNMARKED } from "./domain.ts"
import type { Account, AccountId, AccountsUnavailable, Answer, ClaimAnswer, LaunchAnswer, LaunchAsk, Limit, Provider, ProviderId, Usage, UsageKey, Spend, Tokens, UsageRecord, UsageUnread, WindowKey } from "./domain.ts"

/** A usage that reached the provider's Layer without being asked: carried by one of its responses or frames, or by another host's report of the account. */
export interface Observed {
  readonly account: AccountId
  readonly usage: Usage
}

/**
 * What a provider tells its other hosts, for one whose data says `reports`. The
 * record is the provider's own and opaque to the pool: it travels in the fleet
 * report under the field of the provider's id, as JSON.
 */
export interface PeerReport {
  /** This host's record of its accounts for its other hosts: none when this host reads none. Never a token, a key or a path on this host. Never fails: a record that cannot be made is none. */
  readonly report: Effect.Effect<Option.Option<Schema.Json>>
  /**
   * Another host's record as it arrived at `receivedAt` on this host's clock:
   * read tolerantly (a field it does not know is no failure) with every time in
   * it moved onto this host's clock, once, at arrival. None for a record it
   * cannot read, so one record never drops the report that carries it. The
   * same record at the same arrival normalizes to the same, however often.
   */
  readonly normalize: (raw: Schema.Json, receivedAt: number) => Option.Option<Schema.Json>
  /**
   * The status method of its id: the provider's own question and answer, which
   * the pool passes through unread. It answers every input (one it does not
   * know as its plain status), from what it last read: it never waits on the
   * provider and never fails.
   */
  readonly status: (input: Schema.Json) => Effect.Effect<Schema.Json>
}

/** The outside stores a provider's accounts come from, beside its integration's logins. */
export interface Stores {
  /** Each store as it lists its accounts now: the accounts it gives the provider, and the labels it skipped with why. Never a secret. */
  readonly sources: Effect.Effect<ReadonlyArray<SourceStatus>, AccountsUnavailable>
  /** What each store reports of its refreshes: the accounts whose refresh was refused and that it still holds, and its run of failed trades. Never a token. */
  readonly refreshes: Effect.Effect<ReadonlyArray<StoreRefreshes>>
}

/** One provider: its data, and what the pool asks of it. No answer holds a token or a key. */
export class PoolProvider extends Context.Service<
  PoolProvider,
  {
    /** Who the provider is: constant for the Layer's life. */
    readonly provider: Provider
    /**
     * Its signed-in accounts on this host, in its own order, each once. Read
     * again at most every so often unless `force`. The Layer keeps the sign-in
     * mark itself: an account whose usage (asked or observed) says it must sign
     * in, by a limit that is a sign-in or by not being read because the login
     * is signed out, is listed with `signIn` from then on, until a usage of it
     * says otherwise (domain.ts `signInStep` is that rule, once; sign-in.ts
     * `marking` keeps it over a Layer). This is the mark of the usages the
     * Layer itself was asked or carried. What a person sees on the host is
     * told by the pool from its own reads, by the same rule (`signInTeller`).
     */
    readonly accounts: (force: boolean) => Effect.Effect<ReadonlyArray<Account>, AccountsUnavailable>
    /** One account's usage, asked of the provider now (or a held answer young enough): every window as a list. */
    readonly usage: (account: AccountId) => Effect.Effect<Usage, UsageUnread>
    /**
     * ONE follower: the pool (provider/quota.ts `readings`). A Layer need not
     * serve a second, and whatever else wants these usages reads them where the
     * pool keeps them (its Quota's readings, the UsageStore).
     *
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
    /**
     * The pool shows it an answer of the provider that passed through the host
     * (a response's status and headers, a line of its stream), with the account
     * it went out on when the pool chose it. What usage the answer carries comes
     * out of `observed`; an answer that carries none is nothing. For a provider
     * whose answers carry usage; never fails.
     */
    readonly observe?: (seen: { readonly answer: Answer; readonly account: Option.Option<AccountId>; readonly now: number }) => Effect.Effect<void>
    /**
     * The accounts whose usage it could not read when the pool last asked and
     * still cannot, each with what a status says of it in the provider's own
     * words (the cause, what decides starts meanwhile, when it looks again).
     * For a provider that has words of its own for it; the pool shows them as
     * given. An account that reads again is listed no longer; one whose login
     * is signed out is the sign-in mark's and not listed here. No words carry
     * a token or a key.
     */
    readonly unreadable?: Effect.Effect<ReadonlyArray<{ readonly account: AccountId; readonly text: string }>>
    /** Its word to its other hosts: there exactly when its data says `reports`. */
    readonly report?: PeerReport
    /** The outside stores its accounts come from, for a provider that has any. */
    readonly stores?: Stores
    /**
     * Which of its accounts a stored session message went out on, for a
     * backfill of the tokens the pool sent before it kept them: none when the
     * message does not tell (then it is nobody's spend, never guessed). Pure,
     * from the message alone: it reads no store and no secret. For a provider
     * whose stored messages record the login; without it, its past is not
     * backfilled and its rows begin with the live tally.
     */
    readonly accountOf?: (message: StoredMessage) => Option.Option<AccountId>
  }
>()("dotfiles-opencode/pool/provider/PoolProvider") {}

/** What a provider's folder gives the registry: its data, and its Layer over one integration's logins. */
export interface Folder<E = never, R = never> {
  readonly provider: Provider
  readonly layerOf: (integrationID: string) => Layer.Layer<PoolProvider, E, R>
}

/**
 * A provider's sign-in as the owner's one sign-in command runs it (its path and
 * its spelling never change; `signInFor` says whose a label is). `Line` is the
 * command's own flags and `Io` its terminal: the command's types, which the
 * pool does not know.
 */
export interface SignIn<Line, Io, E = never, R = never> {
  /**
   * With a label, sign that account in, needed or not. With none, list the
   * accounts that need a sign-in and sign each in. The answer is the command's
   * exit code: 0, or 1 when something could not be read, written or signed in.
   * Nothing it prints holds a secret.
   */
  readonly run: (label: Option.Option<string>, line: Line, io: Io) => Effect.Effect<number, E, R>
  /**
   * Its own flags on the command's line, for a sign-in that reads any: those
   * that take a value (so the command can tell a flag's value from a label),
   * and whether a line reads as they say, with the label it names. The
   * command asks every sign-in and names none.
   */
  readonly flags?: { readonly valued: ReadonlyArray<string>; readonly reads: (line: Line, label: Option.Option<string>) => boolean }
  /** Sign a label out, for a provider whose accounts can be: its exit code, and what the command says when asked to sign out and given no label of such a provider. */
  readonly signOut?: { readonly usage: string; readonly run: (label: string, line: Line, io: Io) => Effect.Effect<number, E, R> }
}

/**
 * A provider's host side: what the composition root (the server and the
 * owner's commands) takes of a provider beside its data. The root reads one
 * list of these (core-law.ts HOSTS) and names no provider. `Ctx` is what the
 * host gives every provider (its plugin context, the owner's options: a
 * provider's own are under the key of its id, as the catalog's option table
 * spells it) and `Tool` a tool the host offers a model: the host's types.
 */
export interface Host<Ctx, Tool, Line, Io, E = never, R = never> {
  readonly provider: Provider
  /** Its Layer over one integration: its usage source, its logins and its observer, made from the host's context. */
  readonly layerOf: (integrationID: string, ctx: Ctx) => Layer.Layer<PoolProvider, E, R>
  /** The tools it adds to the host, by the names a model calls them by. */
  readonly tools?: (ctx: Ctx) => Readonly<Record<string, Tool>>
  /** Its sign-in, there exactly when its data says `signIn`. */
  readonly signIn?: SignIn<Line, Io, E, R>
}

/**
 * What is wrong with a host's list, in words: it is the catalog's providers,
 * each once and in its order, and a sign-in exactly where the data says one.
 */
export const hostFlaws = <Ctx, Tool, Line, Io, E, R>(hosts: ReadonlyArray<Host<Ctx, Tool, Line, Io, E, R>>, providers: ReadonlyArray<Provider>): ReadonlyArray<string> => [
  ...Option.toArray(Option.liftPredicate("the hosts are not the catalog's providers, each once and in its order", () => hosts.map((host) => host.provider.id).join(" ") !== providers.map((provider) => provider.id).join(" "))),
  ...hosts.flatMap((host) =>
    Option.toArray(Option.liftPredicate(`${host.provider.id}: its data and its host disagree on a sign-in`, () => Option.isSome(Option.fromUndefinedOr(host.provider.signIn)) !== Option.isSome(Option.fromUndefinedOr(host.signIn)))),
  ),
]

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

/**
 * The kept tokens: every request the pool saw go out on an account, as a
 * `Spend`, in one store beside the kept usage and for as long (USAGE_RETAIN_MS
 * back from an account's newest), so every kept interval has its tokens. A set
 * under the spend's `id`: the same request recorded twice, by two hosts or by a
 * backfill after the live tally, is one (of two copies that differ, the one
 * with more tokens, whichever came first), so what it holds never depends on
 * the order anything arrived in.
 */
export class SpendStore extends Context.Service<
  SpendStore,
  {
    readonly record: (spends: ReadonlyArray<Spend>) => Effect.Effect<void, UsageStoreUnavailable>
    /** A provider's spends from `since` on, of every account, oldest first (then by id). */
    readonly since: (provider: ProviderId, since: number) => Effect.Effect<ReadonlyArray<Spend>, UsageStoreUnavailable>
  }
>()("dotfiles-opencode/pool/provider/SpendStore") {}

/**
 * What a token is worth and where an account stands, from the two stores
 * alone (worth.ts): the pool's one answer to "how used is this window now",
 * for every provider. Nothing it answers depends on the order readings and
 * spends arrived in, or on which host kept them.
 */
export class Worth extends Context.Service<
  Worth,
  {
    /** A provider's window as learned from every account's intervals: each family's rate by token kind, and the intervals marked for spend the pool did not see. */
    readonly learned: (provider: ProviderId, window: WindowKey) => Effect.Effect<Learned, UsageStoreUnavailable>
    /** One account's window at `now`: the estimate, or a hold that names its way out. Never unpaced, and never empty for want of a reading. */
    readonly standing: (key: UsageKey, now: number) => Effect.Effect<Standing, UsageStoreUnavailable>
    /**
     * How many starts the account's window admits at `now`: `widthOf` of where
     * it stands, under the pace line `line` (the points it may have used by
     * now), each start worth `start` (its tokens by family, at the window's
     * rates' upper bound). A held window admits none. A file at the pool's root
     * asks here: it reads no rate and no count of its own.
     */
    readonly width: (key: UsageKey, now: number, line: number, start: Readonly<Record<string, Tokens>>) => Effect.Effect<number, UsageStoreUnavailable>
  }
>()("dotfiles-opencode/pool/provider/Worth") {}

/**
 * Where the host shows that a login needs a sign-in: its own status on the
 * login (in OpenCode, the integration's connection reads "needs sign-in"). The
 * pool tells it the whole of an integration's logins that need one, each time:
 * the host sets its status on those it lists and clears it on every other it
 * had set. The same list again reaches the host as nothing; a login the host
 * does not list is skipped. Never fails: a status it cannot write is tried
 * again with the next list.
 */
export class SignInStatus extends Context.Service<
  SignInStatus,
  {
    readonly show: (integrationID: string, needing: ReadonlyArray<AccountId>) => Effect.Effect<void>
  }
>()("dotfiles-opencode/pool/provider/SignInStatus") {}

/**
 * The pool tells the host of a login's sign-in from its own reads of the
 * login's usage: made once by the pool, and told what each read said and when
 * it was read (`saidOf` a reading's refusal at the reading's time,
 * `saidOfUnread` a failed read's cause at the time it failed). It keeps each
 * login's mark by the one rule (`signInStep`) and shows the host the
 * integration's logins that need a sign-in whenever a mark was said anew. The
 * pool decides nothing else: no provider's name, no reading of its own.
 *
 * One telling at a time: stepping the mark and showing the list is one step
 * under a lock of one, so two reads taken at once cannot leave the older list
 * on the host. A say older than the mark changes nothing, so the order two
 * reads arrive in does not matter either.
 */
export const signInTeller: Effect.Effect<(integrationID: string, account: AccountId, said: Said, at: number) => Effect.Effect<void>, never, SignInStatus> = Effect.gen(function* () {
  const status = yield* SignInStatus
  const one = yield* Semaphore.make(1)
  const marks = yield* Ref.make(HashMap.empty<string, HashMap.HashMap<AccountId, SignInMark>>())
  return (integrationID: string, account: AccountId, said: Said, at: number) =>
    one.withPermits(1)(Effect.gen(function* () {
      const all = yield* Ref.get(marks)
      const mine = Option.getOrElse(HashMap.get(all, integrationID), () => HashMap.empty<AccountId, SignInMark>())
      const before = Option.getOrElse(HashMap.get(mine, account), () => UNMARKED)
      const after = signInStep(before, said, at)
      if (after === before) return
      const next = HashMap.set(mine, account, after)
      yield* Ref.set(marks, HashMap.set(all, integrationID, next))
      yield* status.show(integrationID, [...next].flatMap(([id, mark]) => Option.toArray(Option.liftPredicate(id, () => mark.needed))))
    }))
})
