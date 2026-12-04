// A provider held in memory: accounts, the usage its backend answers, a backend
// that fails, a limit answer of its own, resets when its data says so and a cap
// on running launches when it is gated. The model's tests and the provider laws
// run on it; it is also the smallest whole example of a provider's folder.
import { Clock, Effect, Layer, Option, Queue, Schema, Stream } from "effect"
import type { UnreadCause } from "../../quota.ts"
import type { SourceStatus } from "../../status.ts"
import { type Account, type AccountId, ADMITTED, type Answer, type ClaimAnswer, LaunchAnswer, type LaunchAsk, type Limit, NO_RESETS, type Provider, spent, type Usage, UsageUnread, Window } from "../domain.ts"
import { type Observed, type PeerReport, PoolProvider } from "../service.ts"

/** What the memory provider's backend holds. A test changes it between calls. */
export interface World {
  readonly provider: Provider
  /** The signed-in accounts, in sign-in order. */
  readonly accounts: Map<AccountId, Account>
  /** The windows the backend answers for each account. */
  readonly windows: Map<AccountId, ReadonlyArray<Window>>
  /** The backend's failure, while it has one. */
  failing: Option.Option<UnreadCause>
  /** The reset credits each account holds, and the request ids that claimed one. */
  readonly credits: Map<AccountId, Set<string>>
  readonly redeemed: Set<string>
  /** The launches a gated provider lets run at once. */
  readonly cap: number
  /** The gate is full by the provider's own count, whatever the caller counts. */
  full: boolean
  /** The usages its responses carried. */
  readonly carried: Queue.Queue<Observed>
  /** The accounts whose usage could not be read when last asked, with why. */
  readonly unread: Map<AccountId, UnreadCause>
  /** The accounts whose usage still reads, and says the login must sign in again. */
  readonly refusing: Set<AccountId>
  /** Its word to its other hosts, for a world whose provider's data says it reports. */
  report: Option.Option<PeerReport>
  /** The outside stores its accounts come from: each one's accounts are listed after the signed-in ones. */
  readonly stores: Array<SourceStatus>
}

/** The header a memory answer carries a usage's windows in, as JSON. */
export const USAGE_HEADER = "x-memory-usage"
export const carriedWindows = Schema.fromJsonString(Schema.Array(Window))

/** The header the memory backend names a limit's end in (epoch ms). */
export const RESET_HEADER = "x-memory-reset-at"
/** How long the memory gate holds a launch past its cap. */
export const CAP_HOLD_MS = 60_000

export const world = (provider: Provider, cap = 2): Effect.Effect<World> =>
  Effect.map(Queue.unbounded<Observed>(), (carried) => ({
    provider,
    accounts: new Map(),
    windows: new Map(),
    failing: Option.none(),
    credits: new Map(),
    redeemed: new Set(),
    cap,
    full: false,
    carried,
    refusing: new Set(),
    unread: new Map(),
    report: Option.none(),
    stores: [],
  }))

/** The limit a usage's spent windows are: until the latest of their resets, on the model when every spent window is one model's. */
const limitOf = (windows: ReadonlyArray<Window>): Option.Option<Limit> =>
  Option.map(Option.liftPredicate(windows, (all) => all.length > 0), (all) => {
    const ends = all.flatMap((window) => Option.toArray(Option.fromUndefinedOr(window.resetsAt)))
    const models = all.flatMap((window) => Option.toArray(Option.fromUndefinedOr(window.model)))
    return {
      kind: "usage-limit" as const,
      ...Option.match(Option.liftPredicate(models, (named) => named.length === all.length), {
        onNone: () => ({ scope: "account" as const }),
        onSome: (named) => ({ scope: "model" as const, model: named[0] }),
      }),
      ...Option.match(Option.liftPredicate(ends, (known) => known.length > 0), { onNone: () => ({}), onSome: (known) => ({ until: Math.max(...known) }) }),
    }
  })

const usageOf = (windows: ReadonlyArray<Window>, at: number): Usage => {
  const usage: Usage = { at, windows }
  return { ...usage, ...Option.match(limitOf(spent(usage)), { onNone: () => ({}), onSome: (limit) => ({ limit }) }) }
}

const header = (answer: Answer, name: string): Option.Option<string> =>
  Option.flatMap(Option.liftPredicate(answer, (each) => each._tag === "Http"), (http) => http.header(name))

const until = (text: Option.Option<string>): { readonly until?: number } =>
  Option.match(Option.filter(Option.map(text, Number), Number.isFinite), { onNone: () => ({}), onSome: (at) => ({ until: at }) })

/** The memory backend's own limit answers: a 429 naming its end in RESET_HEADER, a 401, or the line `limit until <epoch ms>`. */
const answerLimit = (answer: Answer): Option.Option<Limit> => {
  if (answer._tag === "Line")
    return Option.map(Option.fromNullishOr(/^limit until (\d+)$/.exec(answer.text)), (found) => ({ kind: "usage-limit", scope: "account", until: Number(found[1]) }))
  if (answer.status === 429) return Option.some({ kind: "usage-limit", scope: "account", ...until(header(answer, RESET_HEADER)) })
  if (answer.status === 401) return Option.some({ kind: "unauthorized", scope: "account" })
  return Option.none()
}

export const layer = (held: World) => {
  const unread = (account: AccountId, cause: UnreadCause) => new UsageUnread({ provider: held.provider.id, account, cause })
  const signedIn = (account: AccountId) => Option.filter(Option.fromUndefinedOr(held.accounts.get(account)), (known) => known.signIn !== true)

  const usage = (account: AccountId): Effect.Effect<Usage, UsageUnread> =>
    Effect.gen(function* () {
      if (Option.isNone(signedIn(account))) return yield* unread(account, "signed-out")
      if (Option.isSome(held.failing)) {
        held.unread.set(account, held.failing.value)
        return yield* unread(account, held.failing.value)
      }
      held.unread.delete(account)
      const windows = Option.fromUndefinedOr(held.windows.get(account))
      if (Option.isNone(windows)) return yield* unread(account, "unknown")
      const read = usageOf(windows.value, yield* Clock.currentTimeMillis)
      return Option.match(Option.liftPredicate(read, () => held.refusing.has(account)), { onNone: () => read, onSome: (refused): Usage => ({ ...refused, limit: { kind: "signin", scope: "account" } }) })
    })

  const claim = (input: { readonly account: AccountId; readonly creditID: string; readonly requestID: string }): ClaimAnswer => {
    if (!held.provider.resets) return NO_RESETS
    if (Option.isNone(signedIn(input.account))) return { outcome: "signed-out" }
    if (held.redeemed.has(input.requestID)) return { outcome: "already-redeemed" }
    const credits = Option.getOrElse(Option.fromUndefinedOr(held.credits.get(input.account)), () => new Set<string>())
    if (!credits.delete(input.creditID)) return { outcome: "no-credit" }
    held.redeemed.add(input.requestID)
    held.windows.set(input.account, Option.getOrElse(Option.fromUndefinedOr(held.windows.get(input.account)), () => []).map((window) => ({ ...window, used: 0 })))
    return { outcome: "reset" }
  }

  const gate = (ask: LaunchAsk): LaunchAnswer => {
    if (!held.provider.admission.gated) return ADMITTED
    if (held.full || Option.getOrElse(Option.fromUndefinedOr(ask.running), () => 0) >= held.cap) return LaunchAnswer.cases.Held.make({ retryAt: ask.now + CAP_HOLD_MS, cause: `${held.cap} launches already run` })
    return ADMITTED
  }

  const observe = (seen: { readonly answer: Answer; readonly account: Option.Option<AccountId>; readonly now: number }) =>
    Option.match(Option.all({ account: seen.account, windows: Option.flatMap(header(seen.answer, USAGE_HEADER), Schema.decodeUnknownOption(carriedWindows)) }), {
      onNone: () => Effect.void,
      onSome: ({ account, windows }) => Effect.asVoid(Queue.offer(held.carried, { account, usage: usageOf(windows, seen.now) })),
    })

  return Layer.succeed(PoolProvider, PoolProvider.of({
    provider: held.provider,
    accounts: () => Effect.sync(() => [...held.accounts.values()]),
    observe,
    unreadable: Effect.sync(() => [...held.unread].map(([account, cause]) => ({ account, text: `usage cannot be read (${cause})` }))),
    stores: { sources: Effect.sync(() => [...held.stores]), refreshes: Effect.succeed([]) },
    ...Option.match(held.report, { onNone: () => ({}), onSome: (report) => ({ report }) }),
    usage,
    observed: Stream.fromQueue(held.carried),
    limitOf: (answer) => answerLimit(answer),
    claim: (input) => Effect.sync(() => claim(input)),
    gate: (ask) => Effect.sync(() => gate(ask)),
  }))
}
