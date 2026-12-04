// The sign-in mark, kept once for every provider whose own usages say it: an
// account is listed as needing a sign-in from a usage that says so until a
// usage of it says otherwise. The rule is domain.ts `signInStep`, the same the
// pool tells the host by (service.ts `signInTeller`); here it is laid over a
// provider's Layer. A provider whose sign-in is told another way (its own
// app's, where a usage another host carried says nothing of this host's
// sign-in) keeps its own `accounts` and the same laws (laws.ts signInLaws,
// signInLimitLaws).
import { Effect, HashMap, Option, Ref, Stream } from "effect"
import { type Account, type AccountId, type Said, saidOf, saidOfUnread, type SignInMark, signInStep, UNMARKED, type Usage, type UsageUnread } from "./domain.ts"
import { PoolProvider } from "./service.ts"

/** What a usage says of its account's sign-in: its limit is the login's sign-in. */
export const saysSignIn = (usage: Usage): boolean => saidOf(Option.map(Option.fromUndefinedOr(usage.limit), (limit) => limit.kind)) === "signin"

/** What a usage that could not be read says of it: the provider refused the login. Any other cause says nothing, and the mark stays as it was. */
export const unreadSaysSignIn = (unread: UsageUnread): boolean => saidOfUnread(unread.cause) === "signed-out"

interface Marks {
  readonly heard: number
  readonly marks: HashMap.HashMap<AccountId, SignInMark>
}

/**
 * `under` with the mark kept over it. Marked: by a usage, asked or observed,
 * whose limit is a sign-in, and by a usage that could not be read because the
 * login is signed out. Cleared: by any other usage of the account, asked or
 * observed. Unchanged: by a usage that could not be read for another reason.
 * The Layer hears each as it is said, so its time is the order it heard them
 * in. An account `under` already lists as needing a sign-in stays so.
 * Everything else of `under` is passed through as it is.
 */
export const marking = (under: PoolProvider["Service"]): Effect.Effect<PoolProvider["Service"]> =>
  Effect.map(Ref.make<Marks>({ heard: 0, marks: HashMap.empty() }), (state) => {
    const note = (account: AccountId, said: Said): Effect.Effect<void> =>
      Ref.update(state, (held) => ({
        heard: held.heard + 1,
        marks: HashMap.set(held.marks, account, signInStep(Option.getOrElse(HashMap.get(held.marks, account), () => UNMARKED), said, held.heard)),
      }))
    const listed = (accounts: ReadonlyArray<Account>, held: Marks): ReadonlyArray<Account> =>
      accounts.map((account) => Option.match(Option.liftPredicate(account, (each) => Option.exists(HashMap.get(held.marks, each.id), (mark) => mark.needed)), { onNone: () => account, onSome: (each): Account => ({ ...each, signIn: true }) }))
    return PoolProvider.of({
      ...under,
      accounts: (force) => Effect.flatMap(under.accounts(force), (accounts) => Effect.map(Ref.get(state), (held) => listed(accounts, held))),
      usage: (account) =>
        under.usage(account).pipe(
          Effect.tap((usage) => note(account, saidOf(Option.map(Option.fromUndefinedOr(usage.limit), (limit) => limit.kind)))),
          Effect.tapError((unread) => note(account, saidOfUnread(unread.cause))),
        ),
      observed: Stream.tap(under.observed, (seen) => note(seen.account, saidOf(Option.map(Option.fromUndefinedOr(seen.usage.limit), (limit) => limit.kind)))),
    })
  })
