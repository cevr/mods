// The sign-in mark, kept once for every provider whose own usages say it: an
// account is listed as needing a sign-in from a usage that says so until a
// usage of it says otherwise. One rule in one place, laid over a provider's
// Layer; a provider whose sign-in is told another way (its own app's, where a
// usage another host carried says nothing of this host's sign-in) keeps its
// own `accounts` and the same laws (laws.ts signInLaws, signInLimitLaws).
import { Effect, HashSet, Option, Ref, Stream } from "effect"
import type { Account, AccountId, Usage, UsageUnread } from "./domain.ts"
import { PoolProvider } from "./service.ts"

/** What a usage says of its account's sign-in: its limit is the login's sign-in. */
export const saysSignIn = (usage: Usage): boolean => Option.exists(Option.fromUndefinedOr(usage.limit), (limit) => limit.kind === "signin")

/** What a usage that could not be read says of it: the provider refused the login. Any other cause says nothing, and the mark stays as it was. */
export const unreadSaysSignIn = (unread: UsageUnread): boolean => unread.cause === "signed-out"

/**
 * `under` with the mark kept over it. Marked: by a usage, asked or observed,
 * whose limit is a sign-in, and by a usage that could not be read because the
 * login is signed out. Cleared: by any other usage of the account, asked or
 * observed. Unchanged: by a usage that could not be read for another reason.
 * An account `under` already lists as needing a sign-in stays so. Everything
 * else of `under` is passed through as it is.
 */
export const marking = (under: PoolProvider["Service"]): Effect.Effect<PoolProvider["Service"]> =>
  Effect.map(Ref.make(HashSet.empty<AccountId>()), (marked) => {
    const note = (account: AccountId, needed: boolean): Effect.Effect<void> =>
      Ref.update(marked, (held) => Option.match(Option.liftPredicate(held, () => needed), { onSome: (all) => HashSet.add(all, account), onNone: () => HashSet.remove(held, account) }))
    const listed = (accounts: ReadonlyArray<Account>, held: HashSet.HashSet<AccountId>): ReadonlyArray<Account> =>
      accounts.map((account) => Option.match(Option.liftPredicate(account, (each) => HashSet.has(held, each.id)), { onNone: () => account, onSome: (each): Account => ({ ...each, signIn: true }) }))
    return PoolProvider.of({
      ...under,
      accounts: (force) => Effect.flatMap(under.accounts(force), (accounts) => Effect.map(Ref.get(marked), (held) => listed(accounts, held))),
      usage: (account) =>
        under.usage(account).pipe(
          Effect.tap((usage) => note(account, saysSignIn(usage))),
          Effect.tapError((unread) => Effect.forEach(Option.toArray(Option.liftPredicate(unread, unreadSaysSignIn)), () => note(account, true), { discard: true })),
        ),
      observed: Stream.tap(under.observed, (seen) => note(seen.account, saysSignIn(seen.usage))),
    })
  })
