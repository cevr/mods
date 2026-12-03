// What every provider's Layer owes the pool, and what every usage store owes,
// as shared test suites: one law per invariant. A provider's test beside its
// Layer runs `providerLaws` over a probe of its own fake backend; adding a
// provider is that folder, that Layer and these laws green on it.
import { expect } from "bun:test"
import { Array as Arr, Effect, Fiber, type Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { describe, it } from "effect-bun-test"
import { AccountId, ADMITTED, type Answer, keyOf, type Limit, Provider, ProviderId, recordsOf, rolling, UsageRecord, type UsageRecord as Record, WindowKey, windowKey, windowOfKey } from "./domain.ts"
import { PoolProvider, UsageStore } from "./service.ts"

/** When the laws' clock starts. */
export const T0 = Date.parse("2026-12-03T12:00:00Z")
const HOUR = 3_600_000

/** A window as a law scripts it on a provider's backend. */
export interface ProbeWindow {
  readonly key: WindowKey
  readonly used: number
  readonly resetsAt: number
}

/** A provider under test: its Layer over a fake backend of its own, and the ways a law moves that backend. No law reaches a real provider. */
export interface ProviderProbe {
  readonly layer: Layer.Layer<PoolProvider>
  /** A secret the backend holds for every account it signs in (a token, a key): no answer may hold it. */
  readonly secret: string
  /** Sign `account` in; its backend answers these windows from now on. */
  readonly signIn: (account: AccountId, windows: ReadonlyArray<ProbeWindow>) => Effect.Effect<void>
  /** The backend refuses the account's login from now on. */
  readonly signOut: (account: AccountId) => Effect.Effect<void>
  /** The backend fails every usage read (no answer at all) until `mend`. */
  readonly fail: Effect.Effect<void>
  readonly mend: Effect.Effect<void>
  /** A response of the provider carries this usage of the account, unasked. */
  readonly carry: (account: AccountId, windows: ReadonlyArray<ProbeWindow>) => Effect.Effect<void>
  /** The provider's answer to a request refused for its usage limit until `until`, and an ordinary answer. */
  readonly limited: (until: number) => Answer
  readonly ordinary: Answer
}

const A = AccountId.make("law-account-a")
const B = AccountId.make("law-account-b")
const NOBODY = AccountId.make("law-account-none")

/** The provider's declared windows, each with its own use and reset: the i-th a tenth more used and an hour later. */
const scripted = (provider: Provider, spentKey: Option.Option<WindowKey> = Option.none()): ReadonlyArray<ProbeWindow> =>
  provider.windows.map((key, index) => ({
    key,
    used: Option.match(Option.filter(spentKey, (spent) => spent === key), { onNone: () => (index + 1) / 10, onSome: () => 1 }),
    resetsAt: T0 + (index + 1) * HOUR,
  }))

const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** `make` gives a fresh provider with nobody signed in, each time it is called. */
export const providerLaws = (name: string, make: () => ProviderProbe) => {
  const law = <E>(title: string, body: (probe: ProviderProbe, provider: PoolProvider["Service"]) => Effect.Effect<void, E, TestClock.TestClock>) => {
    const probe = make()
    it.effect.layer(probe.layer)(title, () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0)
        yield* body(probe, yield* PoolProvider)
      }))
  }

  describe(`${name} keeps the PoolProvider laws`, () => {
    law("its data is a Provider: one id, an integration at least, and every tracked window a key a span has", (_, provider) =>
      Effect.sync(() => {
        const data = Schema.decodeUnknownSync(Provider)(provider.provider)
        expect(new Set(data.integrations).size).toBe(data.integrations.length)
        expect(new Set(data.windows).size).toBe(data.windows.length)
        expect(data.windows.length).toBeGreaterThan(0)
        expect(data.windows.map((key) => Option.isSome(windowOfKey(key)))).toEqual(data.windows.map(() => true))
      }))

    law("it lists nobody before a sign-in, then each signed-in account once, in sign-in order, under its own id", (probe, provider) =>
      Effect.gen(function* () {
        expect(yield* provider.accounts(true)).toEqual([])
        yield* probe.signIn(B, scripted(provider.provider))
        yield* probe.signIn(A, scripted(provider.provider))
        yield* probe.signIn(B, scripted(provider.provider))
        const listed = yield* provider.accounts(true)
        expect(listed.map((account) => account.id)).toEqual([B, A])
        expect(listed.map((account) => account.provider)).toEqual([provider.provider.id, provider.provider.id])
      }))

    law("a usage is every tracked window as a span, a share used and a reset, each key once, read at the clock's time", (probe, provider) =>
      Effect.gen(function* () {
        const windows = scripted(provider.provider)
        yield* probe.signIn(A, windows)
        const usage = yield* provider.usage(A)
        expect(usage.at).toBe(T0)
        expect(usage.windows.map((window) => ({ key: windowKey(window), used: window.used, resetsAt: window.resetsAt }))).toEqual([...windows])
        expect(usage.limit).toBeUndefined()
      }))

    law("each account's usage is its own", (probe, provider) =>
      Effect.gen(function* () {
        const [first] = provider.provider.windows
        yield* probe.signIn(A, scripted(provider.provider))
        yield* probe.signIn(B, scripted(provider.provider, Option.fromUndefinedOr(first)))
        const [a, b] = yield* Effect.all([provider.usage(A), provider.usage(B)], { concurrency: "unbounded" })
        expect(a.windows.map((window) => window.used)).not.toEqual(b.windows.map((window) => window.used))
        expect(a.limit).toBeUndefined()
      }))

    law("an account that is not signed in is unread as signed-out, never a usage of nothing", (probe, provider) =>
      Effect.gen(function* () {
        const never = yield* Effect.flip(provider.usage(NOBODY))
        expect({ tag: never._tag, cause: never.cause, account: never.account, provider: never.provider }).toEqual({ tag: "UsageUnread", cause: "signed-out", account: NOBODY, provider: provider.provider.id })
        yield* probe.signIn(A, scripted(provider.provider))
        yield* probe.signOut(A)
        expect((yield* Effect.flip(provider.usage(A))).cause).toBe("signed-out")
      }))

    law("a backend that fails is unread with a cause, and read again once it answers", (probe, provider) =>
      Effect.gen(function* () {
        yield* probe.signIn(A, scripted(provider.provider))
        yield* probe.fail
        const failed = yield* Effect.flip(provider.usage(A))
        expect(failed._tag).toBe("UsageUnread")
        expect(failed.cause).not.toBe("signed-out")
        yield* probe.mend
        yield* TestClock.adjust(24 * HOUR)
        expect((yield* provider.usage(A)).windows.length).toBe(provider.provider.windows.length)
      }))

    law("a tracked window at its whole allowance is a usage limit until that window's reset", (probe, provider) =>
      Effect.gen(function* () {
        const spentKey = provider.provider.windows[provider.provider.windows.length - 1]
        const windows = scripted(provider.provider, Option.fromUndefinedOr(spentKey))
        yield* probe.signIn(A, windows)
        const limit = Option.fromUndefinedOr((yield* provider.usage(A)).limit)
        expect(Option.map(limit, (found: Limit) => ({ kind: found.kind, until: found.until }))).toEqual(
          Option.some({ kind: "usage-limit", until: T0 + provider.provider.windows.length * HOUR }),
        )
      }))

    law("its own limit answer reads as a limit until the reset it names, and an ordinary answer as none", (probe, provider) =>
      Effect.sync(() => {
        const limit = provider.limitOf(probe.limited(T0 + HOUR), T0)
        expect(Option.map(limit, (found) => ({ kind: found.kind, until: found.until }))).toEqual(Option.some({ kind: "usage-limit", until: T0 + HOUR }))
        expect(provider.limitOf(probe.ordinary, T0)).toEqual(Option.none())
      }))

    law("a claim always answers: without resets it is no-credit and no usage holds resets; a credit nobody holds is never a reset", (probe, provider) =>
      Effect.gen(function* () {
        yield* probe.signIn(A, scripted(provider.provider))
        const answer = yield* provider.claim({ account: A, creditID: "law-credit-none", requestID: "law-request-1" })
        expect(answer.outcome).not.toBe("reset")
        const usage = yield* provider.usage(A)
        expect(provider.provider.resets || (answer.outcome === "no-credit" && Option.isNone(Option.fromUndefinedOr(usage.resets)))).toBe(true)
      }))

    law("its gate holds only until a finite time after the ask and says why; a provider that is not gated admits", (probe, provider) =>
      Effect.gen(function* () {
        yield* probe.signIn(A, scripted(provider.provider))
        const answers = yield* Effect.forEach([0, 1, 1_000], (running) => provider.gate({ model: "law-model", account: A, running, now: T0 }))
        const holds = answers.flatMap((answer) => Option.toArray(Option.liftPredicate(answer, (each) => each._tag === "Held")))
        expect(holds.map((hold) => Number.isFinite(hold.retryAt) && hold.retryAt > T0 && hold.cause !== "")).toEqual(holds.map(() => true))
        expect(provider.provider.admission.gated || holds.length === 0).toBe(true)
        expect(answers[0]).toEqual(ADMITTED)
      }))

    law("a usage its response carried is observed once, for that account", (probe, provider) =>
      Effect.gen(function* () {
        const windows = scripted(provider.provider)
        yield* probe.signIn(A, windows)
        const seen = yield* Effect.forkChild(Stream.runCollect(Stream.take(provider.observed, 1)))
        yield* probe.carry(A, windows)
        const [observed] = yield* Fiber.join(seen)
        expect(Option.map(Option.fromUndefinedOr(observed), (each) => ({ account: each.account, keys: each.usage.windows.map(windowKey) }))).toEqual(
          Option.some({ account: A, keys: windows.map((window) => window.key) }),
        )
      }))

    law("every window of its usage keeps as one record under its provider, account and window", (probe, provider) =>
      Effect.gen(function* () {
        yield* probe.signIn(A, scripted(provider.provider))
        const records = recordsOf(provider.provider.id, A, yield* provider.usage(A))
        expect(records.map((record) => Schema.decodeUnknownSync(UsageRecord)(record))).toEqual([...records])
        expect(new Set(records.map((record) => record.window)).size).toBe(provider.provider.windows.length)
        expect(Arr.dedupe(records.map((record) => [record.provider, record.account, record.at].join(" ")))).toEqual([[provider.provider.id, A, T0].join(" ")])
      }))

    law("no answer holds an account's secret", (probe, provider) =>
      Effect.gen(function* () {
        yield* probe.signIn(A, scripted(provider.provider, Option.fromUndefinedOr(provider.provider.windows[0])))
        const answers = [
          provider.provider,
          yield* provider.accounts(true),
          yield* provider.usage(A),
          yield* Effect.flip(provider.usage(NOBODY)),
          yield* provider.claim({ account: A, creditID: "law-credit-none", requestID: "law-request-2" }),
          yield* provider.gate({ model: "law-model", account: A, running: 1_000, now: T0 }),
          Option.getOrUndefined(provider.limitOf(probe.limited(T0 + HOUR), T0)),
        ]
        expect(probe.secret.length).toBeGreaterThan(7)
        expect(printed(answers)).not.toContain(probe.secret)
      }))
  })
}

// ── UsageStore ──

/** A usage store under test: its Layer, and a way to make it unreadable and readable again. */
export interface StoreProbe {
  readonly layer: Layer.Layer<UsageStore>
  readonly spoil: Effect.Effect<void>
  readonly mend: Effect.Effect<void>
}

const P1 = ProviderId.make("law-provider")
const P2 = ProviderId.make("law-other")
const FIVE = keyOf(rolling(300))
const WEEK = keyOf(rolling(10_080))
const record = (at: number, used: number, window = FIVE, account = A, provider = P1): Record => ({ provider, account, window, reading: { used, resetsAt: at + HOUR }, at })

/** Every order of `items`. */
const orders = <T>(items: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<T>> =>
  Arr.match(items, {
    onEmpty: () => [[]],
    onNonEmpty: (all) => all.flatMap((item, index) => orders(all.filter((_, other) => other !== index)).map((rest) => [item, ...rest])),
  })

/** `make` gives a fresh, empty store each time it is called. */
export const usageStoreLaws = (name: string, make: () => StoreProbe) => {
  const law = <E>(title: string, body: (probe: StoreProbe, store: UsageStore["Service"]) => Effect.Effect<void, E, TestClock.TestClock>) => {
    const probe = make()
    it.effect.layer(probe.layer)(title, () => UsageStore.use((store) => body(probe, store)))
  }

  describe(`${name} keeps the UsageStore laws`, () => {
    law("a store nothing was recorded in reads empty", (_, store) =>
      Effect.gen(function* () {
        expect(yield* store.latest(P1, A)).toEqual([])
        expect(yield* store.history({ provider: P1, account: A, window: FIVE }, 0)).toEqual([])
      }))

    law("latest is each window's newest record, by window", (_, store) =>
      Effect.gen(function* () {
        yield* store.record([record(T0, 0.1), record(T0 + 2, 0.3), record(T0 + 1, 0.2), record(T0, 0.5, WEEK)])
        expect(yield* store.latest(P1, A)).toEqual([record(T0 + 2, 0.3), record(T0, 0.5, WEEK)])
      }))

    law("a window's history is its records from a time on, oldest first", (_, store) =>
      Effect.gen(function* () {
        yield* store.record([record(T0 + 2, 0.3), record(T0, 0.1), record(T0 + 1, 0.2), record(T0 + 1, 0.9, WEEK)])
        const key = { provider: P1, account: A, window: FIVE }
        expect(yield* store.history(key, 0)).toEqual([record(T0, 0.1), record(T0 + 1, 0.2), record(T0 + 2, 0.3)])
        expect(yield* store.history(key, T0 + 1)).toEqual([record(T0 + 1, 0.2), record(T0 + 2, 0.3)])
        expect(yield* store.history(key, T0 + 3)).toEqual([])
      }))

    law("the same record twice is one", (_, store) =>
      Effect.gen(function* () {
        yield* store.record([record(T0, 0.1), record(T0, 0.1)])
        yield* store.record([record(T0, 0.1)])
        expect(yield* store.history({ provider: P1, account: A, window: FIVE }, 0)).toEqual([record(T0, 0.1)])
      }))

    law("one provider's or account's records never show under another", (_, store) =>
      Effect.gen(function* () {
        yield* store.record([record(T0, 0.1), record(T0, 0.6, FIVE, B), record(T0, 0.7, FIVE, A, P2)])
        expect(yield* store.latest(P1, A)).toEqual([record(T0, 0.1)])
        expect(yield* store.latest(P1, B)).toEqual([record(T0, 0.6, FIVE, B)])
        expect(yield* store.latest(P2, A)).toEqual([record(T0, 0.7, FIVE, A, P2)])
        expect(yield* store.latest(P2, B)).toEqual([])
      }))

    law("a store that cannot be read fails UsageStoreUnavailable and says why; readable again, it holds what it held", (probe, store) =>
      Effect.gen(function* () {
        yield* store.record([record(T0, 0.1)])
        yield* probe.spoil
        const failures = yield* Effect.all([Effect.flip(store.latest(P1, A)), Effect.flip(store.history({ provider: P1, account: A, window: FIVE }, 0)), Effect.flip(store.record([record(T0 + 1, 0.2)]))], { concurrency: "unbounded" })
        expect(failures.map((failure) => failure._tag)).toEqual(["UsageStoreUnavailable", "UsageStoreUnavailable", "UsageStoreUnavailable"])
        expect(failures.map((failure) => failure.message !== "")).toEqual([true, true, true])
        yield* probe.mend
        expect(yield* store.latest(P1, A)).toEqual([record(T0, 0.1)])
      }))
  })

  // The order records arrive in is nobody's to choose (a host's copies and its
  // hosts all record): every order of the same records reads the same, two
  // readings of one window at one time included.
  describe(`${name} reads the same whatever order records arrive in`, () => {
    const records = [record(T0, 0.1), record(T0 + 1, 0.2), record(T0 + 1, 0.4), record(T0, 0.5, WEEK)]
    const expected = { latest: [record(T0 + 1, 0.4), record(T0, 0.5, WEEK)], history: [record(T0, 0.1), record(T0 + 1, 0.4)] }
    for (const [index, order] of orders(records).entries())
      law(`order ${index + 1}: ${order.map((each) => records.indexOf(each)).join(" ")}`, (_, store) =>
        Effect.gen(function* () {
          yield* Effect.forEach(order, (each) => store.record([each]), { discard: true })
          expect({ latest: yield* store.latest(P1, A), history: yield* store.history({ provider: P1, account: A, window: FIVE }, 0) }).toEqual(expected)
        }))
  })
}
