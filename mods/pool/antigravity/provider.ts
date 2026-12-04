// Antigravity as a pool provider: its data, its limit reader and its own start
// gate. Its accounts are the agy logins; a login's usage is its `agy usage
// --json` (logins.ts), and an account given with no such read is read through
// the older read authority's report (source.ts). Its gate is the source's start
// gate; a pane's limit line is its limit answer; its accounts carry the sign-in
// mark it keeps from the usages it reads. Nothing live reads this Layer yet: the
// host gives it no account (cmd/pool/antigravity/host.ts `layerOf`).
import { Clock, Context, Effect, Layer, Match, Option, Ref, Stream } from "effect"
import type { HostReading, WireWhy } from "./report.ts"
import type { UnreadCause } from "../quota.ts"
import { spentLimit } from "../provider/adapt.ts"
import {
  type Account,
  type AccountId,
  ADMITTED,
  type Answer,
  LaunchAnswer,
  type Limit,
  NO_RESETS,
  rolling,
  type Span,
  UNSTATED,
  type Usage,
  UsageUnread,
  type Window,
} from "../provider/domain.ts"
import { type PeerReport, PoolProvider } from "../provider/service.ts"
import { PROVIDER as provider } from "./data.ts"
import { resolveGroup } from "./fleet.ts"
import { parseLimit } from "./limit.ts"
import type { Window as GroupWindow } from "./quota.ts"
import { LoginRead } from "./logins.ts"
import type { Source } from "./source.ts"

const FIVE_HOURS = rolling(300)
const WEEK = rolling(10_080)

export { provider }

/**
 * One account of the host: an agy login, whose usage is its `agy usage --json`
 * (`usage`, logins.ts), and the source whose start gate it is under. One with
 * no `usage` is read through `source`'s report (the older read authority).
 */
export interface Signed {
  readonly account: AccountId
  readonly label?: string
  readonly source: Pick<Source, "read" | "report" | "gate">
  readonly usage?: Effect.Effect<LoginRead>
}

/** The host's signed-in Antigravity accounts, and the readings other hosts' reports carried of them. */
export class Sources extends Context.Service<
  Sources,
  {
    readonly signedIn: Effect.Effect<ReadonlyArray<Signed>>
    readonly carried: Stream.Stream<{ readonly account: AccountId; readonly reading: HostReading }>
    /** Its peer report, there exactly when its data says `reports`: the record it sends and the status method of its id (report.ts `peerReport`). */
    readonly report?: PeerReport
  }
>()("dotfiles-opencode/pool/antigravity/Sources") {}

/** The host's one sign-in as `account`, listed while its report says it reads; what other hosts carried of it, `carried`. */
export const hostSources = (
  account: AccountId,
  source: Signed["source"],
  carried: Sources["Service"]["carried"] = Stream.empty,
): Sources["Service"] => ({
  signedIn: Effect.map(source.report, (report) => [{ account, source }].filter(() => report.readableSignIn)),
  carried,
})

const spanOf = (span: GroupWindow["span"]): Span =>
  Match.value(span).pipe(
    Match.when("5h", () => FIVE_HOURS),
    Match.when("7d", () => WEEK),
    Match.orElse(() => UNSTATED),
  )

/** A group's window as a usage window: the group is the model it limits. */
const windowOf = (window: GroupWindow): Window => ({
  span: spanOf(window.span),
  model: window.group,
  used: window.used,
  ...Option.match(Option.fromUndefinedOr(window.resetAt), { onNone: () => ({}), onSome: (resetsAt) => ({ resetsAt }) }),
})

/** Why a report has no reading, as the pool's unread causes. */
const causeOf = (why: WireWhy): UnreadCause =>
  Match.valueTags(why, {
    NoSignIn: (): UnreadCause => "signed-out",
    NotReadableHere: (): UnreadCause => "signed-out",
    SignInExpired: (): UnreadCause => "signed-out",
    KeychainRefused: (): UnreadCause => "signed-out",
    NotHeld: (): UnreadCause => "signed-out",
    NotSignedIn: (): UnreadCause => "signed-out",
    HostRefused: (): UnreadCause => "refused",
    NoQuota: (): UnreadCause => "decode",
    RequestFailed: (failed): UnreadCause =>
      Match.value(failed.why).pipe(
        Match.when("refused", (): UnreadCause => "refused"),
        Match.when("rate-limited", (): UnreadCause => "rate-limited"),
        Match.when("malformed", (): UnreadCause => "decode"),
        Match.when("failed", (): UnreadCause => "server-error"),
        Match.orElse((): UnreadCause => "network"),
      ),
    NotRead: (): UnreadCause => "unknown",
    StateUnreadable: (): UnreadCause => "unknown",
    Contained: (): UnreadCause => "unknown",
    WindowUnknown: (): UnreadCause => "unknown",
    FullWithoutReset: (): UnreadCause => "unknown",
    PeerStale: (): UnreadCause => "unknown",
    FromNewerHost: (): UnreadCause => "unknown",
  })

/** A reading as a usage: every group's window, limited by its spent windows. */
const usageOf = (reading: HostReading): Usage => {
  const usage: Usage = { at: reading.at, windows: reading.windows.map(windowOf) }
  return Option.match(spentLimit(usage), { onNone: () => usage, onSome: (limit) => ({ ...usage, limit }) })
}

/** The limit a pane's line (or an answer's body) is: the group of the request's model when it names one, until the reset it gives. */
const lineLimit = (text: string, model: Option.Option<string>, now: number): Option.Option<Limit> =>
  Option.map(parseLimit(text, now), (limited) => ({
    kind: "usage-limit" as const,
    ...Option.match(Option.flatMap(model, resolveGroup), {
      onNone: () => ({ scope: "account" as const }),
      onSome: (group) => ({ scope: "model" as const, model: group }),
    }),
    ...Option.match(limited.resetAt, { onNone: () => ({}), onSome: (until) => ({ until }) }),
  }))

/** What an Antigravity answer says of a limit: a quota refusal in a pane's line, or in an answer's body. */
export const limitOf = (answer: Answer, now: number): Option.Option<Limit> =>
  Match.valueTags(answer, {
    Line: (line) => lineLimit(line.text, line.model, now),
    Http: (http) => Option.flatMap(http.body, (body) => lineLimit(body, http.model, now)),
  })

export const layer = Layer.effect(
  PoolProvider,
  Effect.gen(function* () {
    const sources = yield* Sources
    /** Every account this Layer has seen sign in, in the order it first saw it: a refused one stays listed, marked, until it reads again. */
    const known = yield* Ref.make<ReadonlyArray<Account>>([])
    /** The accounts whose usage was last refused for want of a sign-in: the mark the Layer keeps itself. */
    const refused = yield* Ref.make<ReadonlySet<AccountId>>(new Set())
    const signed = (account: AccountId) => Effect.map(sources.signedIn, (all) => Option.fromUndefinedOr(all.find((each) => each.account === account)))
    const unread = (account: AccountId, cause: UnreadCause) => new UsageUnread({ provider: provider.id, account, cause })
    const remember = (account: AccountId, label: Option.Option<string>) =>
      Ref.update(known, (prior) => {
        const named = Option.match(label, { onNone: () => ({}), onSome: (text) => ({ label: text }) })
        if (!prior.some((each) => each.id === account)) return [...prior, { provider: provider.id, id: account, ...named }]
        return prior.map((each) => {
          if (each.id !== account) return each
          return { ...each, ...named }
        })
      })
    const mark = (account: AccountId, needsSignIn: boolean) =>
      Ref.update(refused, (prior) => {
        if (prior.has(account) === needsSignIn) return prior
        const next = new Set(prior)
        if (needsSignIn) next.add(account)
        else next.delete(account)
        return next
      })
    const usage = (account: AccountId) =>
      Effect.gen(function* () {
        const found = yield* signed(account)
        if (Option.isNone(found)) {
          if ((yield* Ref.get(known)).some((each) => each.id === account)) yield* mark(account, true)
          return yield* Effect.fail(unread(account, "signed-out"))
        }
        yield* remember(account, Option.fromUndefinedOr(found.value.label))
        const own = Option.fromUndefinedOr(found.value.usage)
        if (Option.isSome(own)) {
          const at = yield* Clock.currentTimeMillis
          return yield* LoginRead.match(yield* own.value, {
            Read: ({ windows }) => Effect.map(mark(account, false), () => usageOf({ at, host: "", windows })),
            SignedOut: () => Effect.flatMap(mark(account, true), () => Effect.fail(unread(account, "signed-out"))),
            NotRead: () => Effect.fail(unread(account, "unknown")),
          })
        }
        yield* found.value.source.read(false)
        const report = yield* found.value.source.report
        const reading = Option.fromUndefinedOr(report.reading)
        const failure = Option.filter(Option.fromUndefinedOr(report.failure), (failed) => !Option.exists(reading, (read) => read.at > failed.at))
        if (Option.isSome(failure)) {
          const cause = causeOf(failure.value.why)
          if (cause === "signed-out") yield* mark(account, true)
          return yield* Effect.fail(unread(account, cause))
        }
        return yield* Option.match(reading, {
          onNone: () => Effect.fail(unread(account, "unknown")),
          onSome: (read) => Effect.map(mark(account, false), () => usageOf(read)),
        })
      })
    return PoolProvider.of({
      provider,
      ...Option.match(Option.fromUndefinedOr(sources.report), { onNone: () => ({}), onSome: (report) => ({ report }) }),
      accounts: () =>
        Effect.gen(function* () {
          const all = yield* sources.signedIn
          yield* Effect.forEach(all, (each) => remember(each.account, Option.fromUndefinedOr(each.label)), { discard: true })
          const signedIds = new Set(all.map((each) => each.account))
          const marked = yield* Ref.get(refused)
          return (yield* Ref.get(known))
            .filter((each) => signedIds.has(each.id) || marked.has(each.id))
            .map((each): Account => {
              if (!marked.has(each.id)) return each
              return { ...each, signIn: true }
            })
        }),
      usage,
      observed: Stream.map(sources.carried, (carried) => ({ account: carried.account, usage: usageOf(carried.reading) })),
      limitOf,
      claim: () => Effect.succeed(NO_RESETS),
      gate: (ask) =>
        Effect.gen(function* () {
          const all = yield* sources.signedIn
          const chosen = Option.orElse(
            Option.fromUndefinedOr(all.find((each) => Option.contains(Option.fromUndefinedOr(ask.account), each.account))),
            () => Option.fromUndefinedOr(all[0]),
          )
          if (Option.isNone(chosen)) return ADMITTED
          const decision = yield* chosen.value.source.gate({ model: ask.model })
          // A hold is until a time after the ask, as the pool's launch answer promises.
          return Match.valueTags(decision, {
            Admitted: () => ADMITTED,
            Held: (held) => LaunchAnswer.cases.Held.make({ retryAt: Math.max(held.retryAt, ask.now + 1), cause: Option.getOrElse(Option.liftPredicate(held.reason, (reason) => reason !== ""), () => held.why) }),
          })
        }),
    })
  }),
)
