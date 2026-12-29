// What every provider's Layer owes the pool, and what every usage store owes,
// as shared test suites: one law per invariant. A provider's test beside its
// Layer runs `providerLaws` over a probe of its own fake backend; adding a
// provider is that folder, that Layer and these laws green on it.
import { expect } from "bun:test"

import { Array as Arr, Clock, Context, Effect, Exit, Fiber, Layer, Match, Option, Order, Predicate, Ref, Result, Schema, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { describe, it } from "effect-bun-test"
import { PoolId } from "../account-pool.ts"
import * as Lease from "../lease.ts"
import * as Fleet from "../memory/fleet.ts"
import * as Ledger from "../memory/ledger.ts"
import * as Logins from "../memory/logins.ts"
import * as Owner from "../memory/owner.ts"
import * as Quota from "../memory/quota.ts"
import * as Resets from "../memory/resets.ts"
import * as Model from "../model.ts"
import { Peers, PeerUnreachable } from "../service.ts"
import { type TokenKind, type Tokens, AGREEMENT_HELD, AGREEMENT_SKIPPED, AGREEMENT_UNAVAILABLE, agreesOnLaunch, FLEET_BUSY, FLEET_UNAVAILABLE, MONTH, sampleModelOf, SILENT_PEER_MS, skippedPeersText, TOKEN_KINDS, AccountId, ADMITTED, type Answer, type Bindings, bind, clearedBy, declaredModelWindows, type Defaults, defaultsFlaws, familyOf, flaws, keyOf, kindLabel, kindOf, type Limit, NO_RESETS, policyOf, priceOf, pricesOf, Provider, ProviderId, type ProvidersClash, recordsOf, reportKeys, ResetKey, ResetKind, resetHolds, resetKinds, rolling, signInFor, spillsFrom, USAGE_RETAIN_MS, UsageRecord, type UsageRecord as Record, UsageUnread, WindowKey, windowKey, windowOfKey } from "./domain.ts"
import { Report } from "../status.ts"
import { type Folder, type PeerReport, PoolProvider, Providers, SpendStore, UsageStore, type UsageStoreUnavailable, Worth } from "./service.ts"
import { type FamilyRate, type Learned, type Spend, type Standing, type StoredMessage, spendOf } from "./worth.ts"

/** When the laws' clock starts. */
export const T0 = Date.parse("2026-12-03T12:00:00Z")
const HOUR = 3_600_000
const WEEK_MS = 7 * 24 * HOUR

/** How the third host behaves in a simulated launch-agreement world. */
export type PeerBehavior = "agrees" | "silent" | "hangs" | "refuses" | "skewed" | "legacy" | "incompatible"

/** A three-host simulated launch world (mac, workbox, third) configured solely from providers' domain data. */
export const peerLaunchWorld = (
  providers: ReadonlyArray<Provider>,
  third: PeerBehavior,
  now = T0,
  via = Option.none<Peers["Service"]>(),
  onThirdAsk: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const askedThird = yield* Ref.make(0)
    const countAsk = Effect.andThen(Ref.update(askedThird, (count) => count + 1), onThirdAsk)
    const pools = new Map<string, Model.Pool["Service"]>()
    const pacedProviders = providers.filter(agreesOnLaunch)
    const reading = { at: now, windows: [{ name: "5h", utilization: 0.1, resetAt: now + HOUR }, { name: "7d", utilization: 0.044, resetAt: now + WEEK_MS }] }
    const boot = (host: string, names: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const unreachable = (name: string, message: string, answered?: true) =>
          new PeerUnreachable({ peer: name, message, ...Option.match(Option.fromUndefinedOr(answered), { onNone: () => ({}), onSome: (value) => ({ answered: value }) }) })
        const other = (name: string) =>
          Option.match(Option.fromNullishOr(pools.get(name)), { onNone: () => Effect.fail(unreachable(name, "not a peer")), onSome: Effect.succeed })
        const altered = (name: string) => host === "mac" && name === "third"
        const network = Layer.succeed(Peers, Peers.of({
          names,
          report: (name) =>
            Effect.gen(function* () {
              if (altered(name)) yield* countAsk
              if (altered(name) && third === "hangs") return yield* Effect.flatMap(Effect.sleep("15 seconds"), () => unreachable(name, "no answer in 15s"))
              if (altered(name) && Option.isSome(via)) return yield* via.value.report(name)
              if (altered(name) && third === "silent") return yield* unreachable(name, "no answer in 15s")
              if (altered(name) && third === "incompatible") return yield* unreachable(name, "HTTP 500", true)
              const report = yield* Effect.flatMap(other(name), (pool) => pool.report)
              if (!altered(name)) return report
              if (third === "skewed") return { ...report, at: report.at - 10 * 60_000 }
              if (third === "legacy") { const { launchProtocol: _version, ...old } = report; return old }
              return report
            }),
          lease: (name, message) =>
            Effect.gen(function* () {
              if (altered(name) && message._tag === "Ask") yield* countAsk
              if (altered(name) && third === "hangs") return yield* Effect.never
              if (altered(name) && Option.isSome(via)) return yield* via.value.lease(name, message)
              if (altered(name) && third === "silent") return yield* unreachable(name, "no answer in 15s")
              if (altered(name) && third === "incompatible") return yield* unreachable(name, "HTTP 500", true)
              if (altered(name) && third === "refuses" && message._tag === "Ask") return { granted: false, reason: "it lent the lease to another host" }
              return yield* Effect.flatMap(other(name), (pool) => pool.lease(message))
            }),
          push: (name) => Effect.fail(unreachable(name, "takes no pushes")),
        }))
        const connections = new Map(pacedProviders.map((provider) => {
          const poolID = PoolId.make(provider.integrations[0])
          const method = Match.value(provider.login).pipe(Match.when("key", () => "key" as const), Match.orElse(() => "oauth" as const))
          return [poolID, [{ type: "credential" as const, method, id: `cred-${provider.id}`, label: provider.name }]] as const
        }))
        const methodOf = (pool: PoolId) =>
          Option.match(
            Arr.findFirst(pacedProviders, (provider) => PoolId.make(provider.integrations[0]) === pool && provider.login === "key"),
            { onNone: () => "oauth" as const, onSome: () => "key" as const },
          )
        const readings = new Map(pacedProviders.map((provider) => [PoolId.make(provider.integrations[0]), new Map([[`cred-${provider.id}`, reading]])] as const))
        const entryOf = (placement: "pool" | "client") =>
          pacedProviders.flatMap((provider) =>
            Option.toArray(Option.map(Option.liftPredicate(provider, (each) => each.admission.placement === placement), (matched) => [matched.integrations[0], PoolId.make(matched.integrations[0])] as const)),
          )
        const placedMap = Object.fromEntries(entryOf("pool"))
        const pacedMap = Object.fromEntries(entryOf("client"))
        const externals = Layer.mergeAll(
          network, Layer.succeed(Lease.Leases, Lease.make({ quietMs: 0 })),
          Logins.layer({ connections, marks: [] }, () => [], methodOf),
          Quota.layer(readings, new Map()),
          Ledger.layer(), Fleet.layer(new Map()), Resets.layer(), Owner.layer(Owner.empty()),
        )
        const services = yield* Layer.build(Model.layer({
          cacheLifeMs: HOUR,
          providers: placedMap,
          paced: pacedMap,
          fleet: { ...Model.DEFAULT_FLEET, host },
        }).pipe(Layer.provide(externals)))
        const pool = Context.get(services, Model.Pool)
        pools.set(host, pool)
        return pool
      })
    yield* boot("workbox", ["mac", "third"])
    yield* boot("third", ["mac", "workbox"])
    const mac = yield* boot("mac", ["workbox", "third"])
    const launch = (providerID: string, model: string, launchID = "one", retry = false) =>
      mac.reserveLaunch({ providerID, model, sessionID: "parent", launchID: `${providerID}-${launchID}`, retry })
    return { launch, pools, asked: Ref.get(askedThird) }
  })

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
  /** Sign `account` in; its backend answers these windows from now on. `resetsAt` is the backend's own reset: the Layer may answer it later by less than RESET_SLACK_MS. */
  readonly signIn: (account: AccountId, windows: ReadonlyArray<ProbeWindow>) => Effect.Effect<void>
  /** The backend refuses the account's login from now on. */
  readonly signOut: (account: AccountId) => Effect.Effect<void>
  /** The backend fails every usage read (no answer at all) until `mend`. */
  readonly fail: Effect.Effect<void>
  readonly mend: Effect.Effect<void>
  /** This usage of the account reaches the Layer unasked: one of the provider's responses or frames carries it, or another host's report does. */
  readonly carry: (account: AccountId, windows: ReadonlyArray<ProbeWindow>) => Effect.Effect<void>
  /** The provider's answer to a request refused for its usage limit, its own end of it at `until`, and an ordinary answer. */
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
const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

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

    law("its Layer has a word for its other hosts only when its data says it reports", (_, provider) =>
      Effect.sync(() => {
        expect(Option.isSome(Option.fromUndefinedOr(provider.report)) && provider.provider.reports !== true).toBe(false)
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
        expect(usage.windows.map((window) => ({ key: windowKey(window), used: window.used }))).toEqual(windows.map((window) => ({ key: window.key, used: window.used })))
        expect(usage.limit).toBeUndefined()
      }))

    law("a window's reset is never before the provider's own, and later by less than the slack", (probe, provider) =>
      Effect.gen(function* () {
        const windows = scripted(provider.provider)
        yield* probe.signIn(A, windows)
        const resets = (yield* provider.usage(A)).windows.map((window) => Option.fromUndefinedOr(window.resetsAt))
        expect(resets.map((reset, index) => Option.exists(reset, (read) => resetHolds(read, T0 + (index + 1) * HOUR)))).toEqual(windows.map(() => true))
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
        expect(Option.map(limit, (found: Limit) => found.kind)).toEqual(Option.some("usage-limit"))
        expect(Option.exists(Option.flatMap(limit, (found) => Option.fromUndefinedOr(found.until)), (until) => resetHolds(until, T0 + provider.provider.windows.length * HOUR))).toBe(true)
      }))

    law("its own limit answer reads as a limit until the end it names, never earlier and later by less than the slack, and an ordinary answer as none", (probe, provider) =>
      Effect.sync(() => {
        const limit = provider.limitOf(probe.limited(T0 + HOUR), T0)
        expect(Option.map(limit, (found) => found.kind)).toEqual(Option.some("usage-limit"))
        expect(Option.exists(Option.flatMap(limit, (found) => Option.fromUndefinedOr(found.until)), (until) => resetHolds(until, T0 + HOUR))).toBe(true)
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

    law("its gate holds only until a finite time after the ask and says why; a provider that is not gated admits, whatever the caller counts running", (probe, provider) =>
      Effect.gen(function* () {
        yield* probe.signIn(A, scripted(provider.provider))
        const asks = [{}, { running: 0 }, { running: 1 }, { running: 1_000 }]
        const answers = yield* Effect.forEach(asks, (counted) => provider.gate({ model: "law-model", account: A, now: T0, ...counted }))
        const holds = answers.flatMap((answer) => Option.toArray(Option.liftPredicate(answer, (each) => each._tag === "Held")))
        expect(holds.map((hold) => Number.isFinite(hold.retryAt) && hold.retryAt > T0 && hold.cause !== "")).toEqual(holds.map(() => true))
        expect(provider.provider.admission.gated || holds.length === 0).toBe(true)
        expect(answers[0]).toEqual(ADMITTED)
      }))

    law("a usage that reached it unasked is observed, for that account", (probe, provider) =>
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

    law("its launch agreement passes a silent peer within 30 s, pays one wait per burst, and holds on refuses, legacy, skewed and incompatible (unless gated)", (_, provider) =>
      Effect.gen(function* () {
        const data = provider.provider
        const providerID = data.integrations[0]
        const model = sampleModelOf(data)
        if (!agreesOnLaunch(data)) {
          // A gated provider (`admission.gated: true`) decides launches through its own start gate, not the pool's launch agreement.
          expect(data.admission.gated).toBe(true)
          for (const behavior of ["hangs", "refuses", "legacy", "skewed", "incompatible"] as const) {
            yield* TestClock.setTime(T0)
            const world = yield* peerLaunchWorld([data], behavior, T0)
            const began = yield* Clock.currentTimeMillis
            const answer = yield* world.launch(providerID, model)
            expect(answer).toMatchObject({ ok: true, measured: false })
            expect((yield* Clock.currentTimeMillis) - began).toBe(0)
            expect(yield* world.asked).toBe(0)
          }
          return
        }
        yield* TestClock.setTime(T0)
        const hanging = yield* peerLaunchWorld([data], "hangs", T0)
        const timed = (id: string) =>
          Effect.gen(function* () {
            const began = yield* Clock.currentTimeMillis
            const answer = yield* hanging.launch(providerID, model, id)
            return { id, answer, ms: (yield* Clock.currentTimeMillis) - began }
          })
        const burst = yield* Effect.forkChild(Effect.forEach(["w1", "w2", "w3", "w4"], timed, { concurrency: 4 }))
        yield* TestClock.adjust("30 seconds")
        const answers = yield* Fiber.join(burst)
        const first = Option.getOrThrow(Arr.head(answers))
        expect(first.answer).toMatchObject({ ok: true })
        expect(first.answer.reason).toContain(Option.getOrThrow(skippedPeersText([{ peer: "third", why: "no answer in 10s" }])))
        expect(first.ms).toBe(10_000)
        expect(Math.max(...answers.map((each) => each.ms))).toBeLessThanOrEqual(SILENT_PEER_MS)
        expect(answers.filter((each) => !each.answer.ok && each.answer.reasonCode === FLEET_UNAVAILABLE)).toEqual([])
        expect(yield* hanging.asked).toBe(1)

        const soon = yield* Effect.forkChild(timed("w5"))
        yield* TestClock.adjust("1 second")
        expect((yield* Fiber.join(soon)).ms).toBe(0)
        expect(yield* hanging.asked).toBe(1)

        yield* TestClock.adjust(`${SILENT_PEER_MS} millis`)
        const later = yield* Effect.forkChild(timed("w6"))
        yield* TestClock.adjust("30 seconds")
        expect((yield* Fiber.join(later)).ms).toBe(10_000)
        expect(yield* hanging.asked).toBe(2)

        yield* TestClock.setTime(T0)
        const agreed = yield* (yield* peerLaunchWorld([data], "agrees", T0)).launch(providerID, model)
        expect(agreed).toMatchObject({ ok: true })
        expect(agreed.reason).not.toContain(AGREEMENT_SKIPPED)
        expect(yield* (yield* peerLaunchWorld([data], "refuses", T0)).launch(providerID, model)).toMatchObject({ ok: false, reasonCode: FLEET_BUSY, reason: expect.stringContaining(`${AGREEMENT_HELD}third`) })
        expect(yield* (yield* peerLaunchWorld([data], "legacy", T0)).launch(providerID, model)).toMatchObject({ ok: false, reasonCode: FLEET_UNAVAILABLE, reason: expect.stringContaining("third: has not installed negotiated launch admission") })
        expect(yield* (yield* peerLaunchWorld([data], "skewed", T0)).launch(providerID, model)).toMatchObject({ ok: false, reasonCode: FLEET_UNAVAILABLE, reason: expect.stringContaining("third: clock is outside") })
        expect(yield* (yield* peerLaunchWorld([data], "incompatible", T0)).launch(providerID, model)).toMatchObject({ ok: false, reasonCode: FLEET_UNAVAILABLE, reason: expect.stringContaining(`${AGREEMENT_UNAVAILABLE}third: HTTP 500`) })
      }).pipe(Effect.scoped))
  })
}

// ── A gated provider ──

/** A gated provider under test: its probe, and a way to fill the provider's own gate (its cap of running launches, the quota group of the law's model limited) and empty it again. */
export interface GateProbe extends ProviderProbe {
  readonly saturate: Effect.Effect<void>
  readonly drain: Effect.Effect<void>
}

/** What a provider whose data says `gated` owes beside `providerLaws`: its gate is a gate. `make` as for `providerLaws`. */
export const gateLaws = (name: string, make: () => GateProbe) => {
  const probe = make()
  const ask = { model: "law-model", account: A, now: T0 }
  describe(`${name} keeps the gate laws`, () => {
    it.effect.layer(probe.layer)("its data says gated, and once its own gate is full it holds the next launch until a finite time after the ask, whatever the caller counts; emptied, it admits again", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0)
        const provider = yield* PoolProvider
        expect(provider.provider.admission.gated).toBe(true)
        yield* probe.signIn(A, scripted(provider.provider))
        expect(yield* provider.gate(ask)).toEqual(ADMITTED)
        yield* probe.saturate
        const held = yield* Effect.forEach([{}, { running: 0 }], (counted) => provider.gate({ ...ask, ...counted }))
        const holds = held.flatMap((answer) => Option.toArray(Option.liftPredicate(answer, (each) => each._tag === "Held")))
        expect(holds.map((hold) => Number.isFinite(hold.retryAt) && hold.retryAt > T0 && hold.cause !== "")).toEqual([true, true])
        yield* probe.drain
        expect(yield* provider.gate(ask)).toEqual(ADMITTED)
      }))
  })
}

// ── What a Layer may also have: a word to its other hosts, an observer, outside stores ──

/** A reporting provider under test: its Layer over a fake host of its own. */
export interface ReportProbe {
  readonly layer: Layer.Layer<PoolProvider>
  /** A secret the host holds (a token, a profile's path): no record or answer may hold it. */
  readonly secret: string
  /** The host has read its accounts: it has a record to send from now on. */
  readonly read: Effect.Effect<void>
}

/** Values no provider's record is. */
const NO_RECORDS: ReadonlyArray<Schema.Json> = [7, "law-text", true, []]

/** What a provider whose data says `reports` owes beside `providerLaws`: its record crosses hosts as JSON, whole or not at all. */
export const reportLaws = (name: string, make: () => ReportProbe) => {
  const law = <E>(title: string, body: (probe: ReportProbe, report: PeerReport) => Effect.Effect<void, E, TestClock.TestClock>) => {
    const probe = make()
    it.effect.layer(probe.layer)(title, () => PoolProvider.use((provider) => body(probe, Option.getOrThrow(Option.fromUndefinedOr(provider.report)))))
  }
  const sent = (probe: ReportProbe, report: PeerReport) => Effect.map(Effect.andThen(probe.read, report.report), Option.getOrThrow)

  describe(`${name} keeps the peer report laws`, () => {
    it.effect.layer(make().layer)("its data says it reports, and its Layer has the report", () =>
      PoolProvider.use((provider) => Effect.sync(() => expect([provider.provider.reports, Option.isSome(Option.fromUndefinedOr(provider.report))]).toEqual([true, true]))))

    law("a host that has read nothing sends no record, and still answers its status", (_, report) =>
      Effect.gen(function* () {
        expect(Option.isNone(yield* report.report)).toBe(true)
        expect(parsed(printed(yield* report.status({})))).toEqual(yield* report.status({}))
      }))

    law("its record and its status hold no secret, and the record is JSON", (probe, report) =>
      Effect.gen(function* () {
        const record = yield* sent(probe, report)
        expect(printed(record).includes(probe.secret)).toBe(false)
        expect(printed(yield* report.status({})).includes(probe.secret)).toBe(false)
        expect(parsed(printed(record))).toEqual(record)
      }))

    law("its status answers every input, one it does not know as any other", (probe, report) =>
      Effect.gen(function* () {
        yield* probe.read
        const answers = yield* Effect.forEach([{}, { "law-unknown": true }, ...NO_RECORDS], (input) => Effect.exit(report.status(input)))
        expect(answers.map(Exit.isSuccess)).toEqual(answers.map(() => true))
      }))

    law("another host reads the record it sends, and one with a field from a later version", (probe, report) =>
      Effect.gen(function* () {
        const record = yield* sent(probe, report)
        expect(Option.isSome(report.normalize(record, T0 + HOUR))).toBe(true)
        const later = Option.map(Option.liftPredicate(record, Predicate.isObject), (fields) => ({ ...fields, "law-later-field": 1 }))
        expect(Option.isSome(Option.flatMap(later, (raw) => report.normalize(raw, T0 + HOUR)))).toBe(true)
      }))

    law("a record arrives once: the same record at the same arrival reads the same, and what was read reads as itself", (probe, report) =>
      Effect.gen(function* () {
        const record = yield* sent(probe, report)
        const arrived = Option.getOrThrow(report.normalize(record, T0 + HOUR))
        expect(Option.getOrThrow(report.normalize(record, T0 + HOUR))).toEqual(arrived)
        expect(Option.getOrThrow(report.normalize(arrived, T0 + HOUR))).toEqual(arrived)
      }))

    law("a record it cannot read is none, never a failure", (_, report) =>
      Effect.sync(() => {
        expect(NO_RECORDS.map((raw) => Option.isNone(report.normalize(raw, T0)))).toEqual(NO_RECORDS.map(() => true))
      }))
  })
}

/** What every Layer owes of the sign-in mark, which the pool no longer keeps: the provider's rows run it beside `providerLaws`. */
export const signInLaws = (name: string, make: () => ProviderProbe) => {
  describe(`${name} keeps the sign-in laws`, () => {
    const probe = make()
    it.effect.layer(probe.layer)("an account whose login is refused is listed as needing a sign-in once its usage was asked, and no longer once it reads again", () =>
      PoolProvider.use((provider) =>
        Effect.gen(function* () {
          const marks = Effect.map(provider.accounts(true), (accounts) => accounts.map((account) => [account.id, account.signIn === true]))
          yield* probe.signIn(A, scripted(provider.provider))
          yield* probe.signIn(B, scripted(provider.provider))
          yield* provider.usage(A)
          expect(yield* marks).toEqual([[A, false], [B, false]])
          yield* probe.signOut(A)
          expect((yield* Effect.flip(provider.usage(A))).cause).toBe("signed-out")
          expect(yield* marks).toEqual([[A, true], [B, false]])
          yield* probe.signIn(A, scripted(provider.provider))
          yield* provider.usage(A)
          expect(yield* marks).toEqual([[A, false], [B, false]])
        })))
  })
}

/** A provider whose usage can say, while it still reads, that the login must sign in again. */
export interface RefusingProbe extends ProviderProbe {
  /** The backend's usage of the account still answers, and says its login must sign in again (a limit of kind `signin`), from now on. */
  readonly refuses: (account: AccountId) => Effect.Effect<void>
  /** The backend's usage of the account reads ordinarily again. */
  readonly accepts: (account: AccountId) => Effect.Effect<void>
}

/** The other way a usage says a sign-in: by its limit. Beside `signInLaws`, for a provider whose usage can say so. */
export const signInLimitLaws = (name: string, make: () => RefusingProbe) => {
  describe(`${name} keeps the sign-in laws of a usage that says so`, () => {
    const probe = make()
    it.effect.layer(probe.layer)("an account whose usage reads and says its login must sign in again is listed as needing a sign-in, until a usage of it says otherwise; another account's is untouched", () =>
      PoolProvider.use((provider) =>
        Effect.gen(function* () {
          const marks = Effect.map(provider.accounts(true), (accounts) => accounts.map((account) => [account.id, account.signIn === true]))
          yield* probe.signIn(A, scripted(provider.provider))
          yield* probe.signIn(B, scripted(provider.provider))
          yield* probe.refuses(A)
          expect(yield* marks).toEqual([[A, false], [B, false]])
          expect(Option.map(Option.fromUndefinedOr((yield* provider.usage(A)).limit), (limit) => limit.kind)).toEqual(Option.some("signin"))
          yield* provider.usage(B)
          expect(yield* marks).toEqual([[A, true], [B, false]])
          yield* probe.fail
          yield* Effect.flip(provider.usage(A))
          expect(yield* marks).toEqual([[A, true], [B, false]])
          yield* probe.mend
          yield* probe.accepts(A)
          yield* provider.usage(A)
          expect(yield* marks).toEqual([[A, false], [B, false]])
        })))
  })
}

import type { Said } from "./domain.ts"
export type { Said }
/** The login the carry laws read. */
export const CARRY_ACCOUNT = A

/** The pool and a host whose sign-in status is recorded, under test. */
export interface CarryProbe {
  /** The pool takes this of the login's usage, read at `at`: a reading refused for a sign-in, no reading because the login is signed out, an ordinary reading, or no reading for another reason. */
  readonly takes: (said: Said, at: number) => Effect.Effect<void>
  /** The logins the host shows as needing a sign-in now. */
  readonly shown: Effect.Effect<ReadonlyArray<string>>
  /** How often the host's status was written. */
  readonly writes: Effect.Effect<number>
}

/**
 * The host shows what the pool's reads of a login say of its sign-in: a person
 * sees on the host that a login needs a sign-in, whichever way the provider
 * said it, and sees it gone when the login reads again. Run over the pool's
 * own model and its host's status.
 */
export const signInCarryLaws = (name: string, make: () => Effect.Effect<CarryProbe, never, Scope.Scope>) => {
  describe(`${name} keeps the sign-in carry laws`, () => {
    it.scoped("a reading that says the login must sign in again is shown on the host, and a reading after it that says otherwise clears it", () =>
      Effect.gen(function* () {
        const probe = yield* make()
        yield* probe.takes("ordinary", T0)
        expect(yield* probe.shown).toEqual([])
        yield* probe.takes("signin", T0 + 1)
        expect(yield* probe.shown).toEqual([CARRY_ACCOUNT])
        yield* probe.takes("ordinary", T0 + 2)
        expect(yield* probe.shown).toEqual([])
      }))

    it.scoped("a usage that could not be read because the login is signed out is shown too; one that could not be read for another reason changes nothing", () =>
      Effect.gen(function* () {
        const probe = yield* make()
        yield* probe.takes("ordinary", T0)
        yield* probe.takes("unreadable", T0 + 1)
        expect(yield* probe.shown).toEqual([])
        yield* probe.takes("signed-out", T0 + 2)
        expect(yield* probe.shown).toEqual([CARRY_ACCOUNT])
        yield* probe.takes("unreadable", T0 + 3)
        expect(yield* probe.shown).toEqual([CARRY_ACCOUNT])
        yield* probe.takes("ordinary", T0 + 4)
        expect(yield* probe.shown).toEqual([])
      }))

    it.scoped("what was read before the login was signed out clears nothing, however late it is taken in; a reading after it does", () =>
      Effect.gen(function* () {
        const probe = yield* make()
        yield* probe.takes("signed-out", T0 + 10)
        yield* probe.takes("ordinary", T0 + 5)
        yield* probe.takes("ordinary", T0 + 9)
        expect([yield* probe.shown, yield* probe.writes]).toEqual([[CARRY_ACCOUNT], 1])
        yield* probe.takes("ordinary", T0 + 10)
        expect(yield* probe.shown).toEqual([])
      }))

    it.scoped("the host hears a change once, however often the same is said", () =>
      Effect.gen(function* () {
        const probe = yield* make()
        yield* probe.takes("signin", T0)
        const once = yield* probe.writes
        yield* probe.takes("signin", T0 + 1)
        yield* probe.takes("signin", T0 + 2)
        expect([yield* probe.writes, once]).toEqual([once, 1])
      }))
  })
}

// ── What is stored and on the wire today ──

/**
 * Today's stored and wire values, as they stand on disk and between hosts on
 * 2026-12-03. They are the provider's own words, kept here so the core names
 * none: a host's providers must still read every one, byte for byte.
 */
export const STORED = {
  /** The fleet report's fields, in their order: what a host tells its other hosts and keeps of each. A new one is optional and added here by the planner; none is renamed or dropped. */
  reportKeys: ["host", "at", "starts", "launchProtocol", "busy", "readings", "plans", "limits", "spends", "antigravity"],
  /** The providers whose accounts admit more than one start at once while a start's worth is not known, each with its number (`Admission.unrated`): the owner's word alone (base sixteen). Every other provider admits one, as it did. */
  unrated: [["antigravity", 16]],
  /** `ResetCredit.kind` in stored readings, `Reset.kind` and `Claim.kind` in the resets state, a push's `kinds`; with what a person reads for each, and the order a person is told them in. */
  kinds: [
    { kind: "session", label: "5-hour reset", notice: "5h reset" },
    { kind: "weekly", label: "weekly reset", notice: "weekly reset" },
    { kind: "fable", label: "Fable reset", notice: "Fable reset" },
    { kind: "full", label: "full reset", notice: "full reset" },
    { kind: "codex", label: "Codex reset", notice: "Codex reset" },
  ],
  /** `Reset.provider`, `Claim.provider` and the claim lease's `provider`, with what a claim of each does. */
  resetKeys: [
    { key: "claude", integration: "anthropic", clears: "named", deadline: "kept" },
    { key: "codex", integration: "openai", clears: "all", deadline: "restarted" },
  ],
  /** Credits as readings hold them, and the kind each is under each key. */
  credits: [
    { credit: { id: "g1", count: 1, usable: true, clears: ["five_hour"] }, claude: "session", codex: "codex" },
    { credit: { id: "g2", count: 1, usable: true, clears: ["seven_day"] }, claude: "weekly", codex: "codex" },
    { credit: { id: "g3", count: 1, usable: true, clears: ["five_hour", "seven_day_overage_included"] }, claude: "full", codex: "codex" },
    { credit: { id: "g4", count: 1, usable: false, clears: ["seven_day_overage_included"], givesBack: true, requiresLimit: true }, claude: "fable", codex: "codex" },
    { credit: { id: "g5", count: 2, usable: true, kind: "weekly", clears: ["five_hour"] }, claude: "weekly", codex: "codex" },
    { credit: { id: "g6", count: 1, usable: true, kind: "session", givesBack: true }, claude: "session", codex: "codex" },
    { credit: { id: "c1", count: 1, usable: true, status: "available", expiresAt: 1_796_000_000_000 }, claude: "full", codex: "codex" },
    { credit: { id: "c2", count: 1, usable: true, kind: "codex" }, claude: "codex", codex: "codex" },
  ],
  /** A grant's window names as its provider spells them, and the key the pool keeps each under. */
  cleared: { key: "claude", names: ["five_hour", "seven_day", "seven_day_overage_included", "seven_day_opus", "seven_day_sonnet", "7d", "law-unknown"], keys: ["5h", "7d", "7d:Fable", "7d:Opus", "7d:Sonnet", "7d", "law-unknown"] },
  /** The one kind that serves one window's end. */
  periods: { session: "5h" },
  /** A push's stored allowance, and the heads of a stored reset and claim record. */
  records: [
    { max: 2, asNeeded: false, kinds: ["session", "fable"] },
    { key: "r1", pool: "anthropic", provider: "claude", kind: "fable" },
    { key: "r2", pool: "openai", provider: "codex", kind: "codex" },
  ],
  /** The price table, in its order (a reader of it lists the rows). */
  prices: [
    ["claude-opus-5-5", [4, 5, 0.2, 20]],
    ["claude-sonnet-5-5", [2, 2.5, 0.2, 10]],
    ["claude-haiku-5-5", [0.1, 0.125, 0.01, 0.5]],
    ["claude-fable-5-1", [10, 12.5, 0.25, 50]],
    ["claude-fable-5-2", [8, 10, 0.2, 40]],
    ["gpt-6.1-sol", [2, 2.5, 0.1, 10]],
    ["gpt-6-luna", [0.1, 0.125, 0.01, 0.5]],
    ["gpt-6-astra", [10, 12.5, 1, 50]],
    ["gpt-5.6-luna", [0.2, 0.25, 0.02, 1.2]],
    ["gemini-4-neon", [2, 2, 0.2, 12]],
    ["gemini-4-carbon", [2, 2, 0.2, 12]],
    ["gemini-helium", [2, 2, 0.2, 12]],
    ["gemini-4-argon", [2, 2, 0.2, 12]],
    ["deepseek-v4.1-flash", [0.15, 0, 0.003, 0.6]],
    ["deepseek-v4-pro", [0.66, 0, 0.022, 1.98]],
    ["glm-5.3", [1.4, 0, 0.26, 4.4]],
    ["glm-5.2", [1.4, 0, 0.26, 4.4]],
    ["glm-5.3-flash", [0.15, 0, 0.03, 0.5]],
    ["kimi-k3", [3, 3, 0.3, 15]],
    ["kimi-k3.1-pro", [2, 2, 0.2, 10]],
    ["kimi-k2.7-code", [0.95, 0, 0.19, 4]],
    ["minimax-m3", [0.3, 0, 0.06, 1.2]],
    ["minimax-m3.1-flash", [0.15, 0, 0.015, 0.6]],
    ["minimax-m2.7", [0.3, 0.375, 0.06, 1.2]],
    ["qwen3.8-max", [2, 2.5, 0.25, 6]],
    ["qwen4-max", [1.5, 1.875, 0.075, 4.5]],
    ["qwen3.8-flash", [0.15, 0.2, 0.016, 0.47]],
    ["qwen3.7-plus", [0.4, 0.5, 0.04, 1.6]],
    ["mimo-v2.6-pro", [0.435, 0, 0.003625, 0.87]],
    ["mimo-v2.6-flash", [0.14, 0, 0.0028, 0.28]],
    ["step-5-preview", [1, 0, 0.1, 2.7]],
    ["longcat-2.5", [0.3, 0, 0.006, 1.2]],
    ["hy4", [0.834, 0, 0.042, 2.501]],
    ["hy3", [0.14, 0, 0.035, 0.58]],
  ],
  /** A model id, the family the limit tally (a stored key) names it by, and the row it weighs as. */
  models: [
    { model: "claude-opus-5-5", family: "Opus", price: [4, 5, 0.2, 20] },
    { model: "anthropic/claude-fable-5-2", family: "Fable", price: [8, 10, 0.2, 40] },
    { model: "Claude-Sonnet-5-5", family: "Sonnet", price: [2, 2.5, 0.2, 10] },
    { model: "claude-fable-9", family: "Fable", price: [10, 12.5, 0.25, 50] },
    { model: "gpt-6.1-sol", family: "sol", price: [2, 2.5, 0.1, 10] },
    { model: "openai/gpt-6.1-sol-ultrafast", family: "sol-ultrafast", price: [2, 2.5, 0.1, 10] },
    { model: "gpt-9-luna", family: "luna", price: [0.1, 0.125, 0.01, 0.5] },
    { model: "gemini-3-pro", family: "gemini-3-pro", price: [] },
    { model: "claude", family: "claude", price: [] },
  ],
  /** The model windows asked of every placed account before any is read. */
  modelWindows: ["7d:Fable"],
  /** The status method and the fleet report's field of each provider whose hosts report to each other. */
  reports: ["antigravity"],
  /** The owner's options that are one provider's own, by the key they stand under in the owner's configuration. */
  options: ["antigravity"],
  /** What the owner's configuration may hold under each such key today (absent is always one), and what it may not: the table's schema reads the first and refuses the second. */
  optionValues: {
    antigravity: {
      read: [false, {}, { profile: "law-profile" }, { stateFile: "law-state.json", auth: "business" }, { profile: "law-profile", auth: "personal", geminiCap: { perAgent: 4, fleet: 8 } }, { geminiCap: {} }],
      refused: [true, 7, "law-text", { geminiCap: { perAgent: 0 } }, { auth: "law-other" }, { profile: 7 }],
    },
  },
  /** A label as the owner types it to the sign-in command, whose it is, and the label as that provider knows it. */
  signIns: [
    { typed: "agy:main", provider: "antigravity", label: "main" },
    { typed: "alpha", provider: "anthropic", label: "alpha" },
    { typed: "other:alpha", provider: "anthropic", label: "other:alpha" },
  ],
  /** What a person is told a provider's sign-in as, by a default integration of it. */
  names: [["anthropic", "Claude"], ["openai", "Codex"], ["opencode-go", "OpenCode Go"], ["antigravity", "Antigravity"]],
  /** The integration a hold stored before holds named one was on; and whose held work a key's pools take. */
  integration: "anthropic",
  spills: [{ key: "codex", from: ["claude"] }, { key: "claude", from: [] }],
} as const

/** A host's data as the catalog holds it: the providers, the host's defaults, and the keys of the wire's method and field tables. */
export interface Catalog {
  readonly providers: ReadonlyArray<Provider>
  readonly defaults: Defaults
  readonly methods: ReadonlyArray<string>
  readonly fields: ReadonlyArray<string>
  /** The keys of the option table: the owner's options that are one provider's own. */
  readonly options: ReadonlyArray<string>
}

/** What a credit's kind is told by, as a stored reading holds it. */
const storedCredit = Schema.decodeUnknownSync(Schema.Struct({ kind: Schema.optionalKey(ResetKind), clears: Schema.optionalKey(Schema.Array(Schema.String)), givesBack: Schema.optionalKey(Schema.Boolean) }))

const Stored = Schema.Struct({ provider: Schema.optionalKey(ResetKey), kind: Schema.optionalKey(ResetKind), kinds: Schema.optionalKey(Schema.Array(ResetKind)) })

/**
 * What the data of a host's providers owes what is already stored and on the
 * wire: every stored kind, reset key, family and wire key is still read as it
 * was, so no stored value and no byte between hosts changes. The catalog of the
 * real providers runs it; a provider added later only adds.
 */
export const storedLaws = (name: string, make: () => Catalog) => {
  const policy = (key: string) => Option.getOrThrow(policyOf(make().providers, key))
  const ofIntegration = (integration: string) =>
    Option.flatMap(Arr.findFirst(Result.getOrThrow(bind(make().providers, {})), ([bound]) => bound === integration), ([, id]) => Arr.findFirst(make().providers, (provider) => provider.id === id))

  describe(`${name} still reads what is stored and on the wire`, () => {
    it.effect("the data is sound", () =>
      Effect.sync(() => {
        const { providers, defaults } = make()
        expect(flaws(providers)).toEqual([])
        expect(defaultsFlaws(providers, Result.getOrThrow(bind(providers, {})), defaults)).toEqual([])
        expect(providers.map((provider) => Schema.is(Provider)(provider))).toEqual(providers.map(() => true))
      }))

    it.effect("every stored reset kind is a kind some provider gives, read and told as it was, in the order it was", () =>
      Effect.sync(() => {
        const { providers } = make()
        expect(Arr.take(resetKinds(providers), STORED.kinds.length).map((each) => each.kind)).toEqual(STORED.kinds.map((each) => each.kind))
        expect(STORED.kinds.map(({ kind }) => ({ kind, label: kindLabel(providers, kind), notice: kindLabel(providers, kind, "notice") }))).toEqual([...STORED.kinds])
        expect(STORED.kinds.flatMap(({ kind }) => Option.toArray(Option.flatMap(Arr.findFirst(resetKinds(providers), (each) => each.kind === kind), (each) => Option.map(Option.fromUndefinedOr(each.period), (period): ReadonlyArray<string> => [kind, period])))))
          .toEqual(Object.entries(STORED.periods).map((each): ReadonlyArray<string> => each))
      }))

    it.effect("every stored reset key is the key of the provider that answered its integration, and its claims do what they did", () =>
      Effect.sync(() => {
        expect(STORED.resetKeys.map(({ key, integration }) => ({ key, integration, clears: policy(key).clears, deadline: policy(key).deadline }))).toEqual([...STORED.resetKeys])
        expect(STORED.resetKeys.map(({ integration }) => Option.getOrThrow(Option.flatMap(ofIntegration(integration), (provider) => Option.fromUndefinedOr(provider.reset))).key)).toEqual(STORED.resetKeys.map(({ key }) => key))
      }))

    it.effect("a stored credit is of the kind it was under each key, and clears the windows it did", () =>
      Effect.sync(() => {
        expect(STORED.credits.map(({ credit }) => ({ id: credit.id, claude: kindOf(policy("claude"), storedCredit(credit)), codex: kindOf(policy("codex"), storedCredit(credit)) }))).toEqual(STORED.credits.map(({ credit, claude, codex }) => ({ id: credit.id, claude, codex })))
        expect(clearedBy(policy(STORED.cleared.key), STORED.cleared.names)).toEqual([...STORED.cleared.keys])
      }))

    it.effect("a stored record's key and kinds decode and encode to the bytes they were", () =>
      Effect.sync(() => {
        expect(STORED.records.map((record) => printed(Schema.encodeSync(Stored)(Schema.decodeUnknownSync(Stored)(record))))).toEqual(STORED.records.map((record) => printed(Object.fromEntries(Object.entries(record).filter(([field]) => field === "provider" || field === "kind" || field === "kinds")))))
        expect(STORED.records.flatMap((record) => Object.entries(record)).filter(([field]) => field === "kind").map(([, kind]) => Arr.some(resetKinds(make().providers), (each) => each.kind === kind))).toEqual([true, true])
      }))

    it.effect("no provider admits more than one start before a rate is known but those the owner ruled for, each by his number", () =>
      Effect.sync(() => {
        const said = make().providers.flatMap((provider) => Option.toArray(Option.map(Option.fromUndefinedOr(provider.admission.unrated), (count) => `${provider.id}: ${count}`)))
        expect(said.filter((each) => !STORED.unrated.map(([id, count]) => `${id}: ${count}`).includes(each))).toEqual([])
      }))

    it.effect("the fleet report holds the fields it did, in their order", () =>
      Effect.sync(() => {
        expect(Object.keys(Report.fields)).toEqual([...STORED.reportKeys])
      }))

    it.effect("the price table is the table it was, a model is of the family it was and weighs as the row it did", () =>
      Effect.sync(() => {
        const { providers } = make()
        expect(pricesOf(providers).map(([model, price]) => [model, [...price]])).toEqual(STORED.prices.map(([model, price]) => [model, [...price]]))
        expect(STORED.models.map(({ model }) => ({ model, family: familyOf(providers, model), price: Option.match(priceOf(providers, model), { onNone: (): ReadonlyArray<number> => [], onSome: (price) => [...price] }) })))
          .toEqual(STORED.models.map(({ model, family, price }) => ({ model, family, price: [...price] })))
      }))

    it.effect("the model windows asked of a placed account before any is read are the ones they were", () =>
      Effect.sync(() => {
        expect(declaredModelWindows(make().providers)).toEqual(STORED.modelWindows.map((key) => WindowKey.make(key)))
      }))

    it.effect("the status method and the fleet report's field of a reporting provider are its id, as they were", () =>
      Effect.sync(() => {
        const { providers, methods, fields } = make()
        expect([reportKeys(providers), methods, fields]).toEqual([[...STORED.reports], [...STORED.reports], [...STORED.reports]])
      }))

    it.effect("an option of one provider stands under its id, and a label typed to the sign-in command is whose it was", () =>
      Effect.sync(() => {
        const { providers, options } = make()
        expect([options, options.filter((key) => providers.some((provider) => provider.id === key))]).toEqual([[...STORED.options], [...STORED.options]])
        expect(STORED.signIns.map(({ typed }) => Option.match(signInFor(providers, typed), { onNone: () => ({ typed, provider: "", label: "" }), onSome: (found) => ({ typed, provider: `${found.provider}`, label: found.label }) }))).toEqual([...STORED.signIns])
      }))

    it.effect("a provider is told to a person as it was, an old hold is its integration's, and held work spills where it did", () =>
      Effect.sync(() => {
        const { providers, defaults } = make()
        expect(STORED.names.map(([integration]) => [integration, Option.match(ofIntegration(integration), { onNone: () => "", onSome: (provider) => provider.name })])).toEqual(STORED.names.map((each) => [...each]))
        expect(defaults.integration).toBe(STORED.integration)
        expect(STORED.spills.map(({ key }) => ({ key, from: spillsFrom(providers, defaults, key) }))).toEqual(STORED.spills.map(({ key, from }) => ({ key, from: [...from] })))
      }))
  })
}

// ── Providers ──

const folder = (id: string, integrations: readonly [string, ...Array<string>]): Folder => {
  const provider: Provider = { id: ProviderId.make(id), name: id, integrations, login: "key", windows: [FIVE], resets: false, admission: { placement: "client", gated: false } }
  return {
    provider,
    // The one account it lists is named for the integration it was built over.
    layerOf: (integrationID) =>
      Layer.succeed(PoolProvider, PoolProvider.of({
        provider,
        accounts: () => Effect.succeed([{ provider: provider.id, id: AccountId.make(integrationID) }]),
        usage: (account) => Effect.fail(new UsageUnread({ provider: provider.id, account, cause: "unknown" })),
        observed: Stream.empty,
        limitOf: () => Option.none(),
        claim: () => Effect.succeed(NO_RESETS),
        gate: () => Effect.succeed(ADMITTED),
      })),
  }
}

/** Whose a service is and the integration it was built over: none for no service. */
const whose = (service: Option.Option<PoolProvider["Service"]>) =>
  Option.match(service, {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: (found) => Effect.map(found.accounts(true), (accounts) => Option.some(`${found.provider.id} over ${accounts.map((account) => account.id).join(",")}`)),
  })

/**
 * What every registry of providers owes: an integration id is the host
 * configuration's to give, a provider's data only its default. `make` builds
 * `Providers` from providers' folders and the configuration's bindings.
 */
export const providersLaws = (name: string, make: (folders: ReadonlyArray<Folder>, bindings: Bindings) => Layer.Layer<Providers, ProvidersClash>) => {
  const one = folder("law-one", ["law-one", "law-one-b"])
  const two = folder("law-two", ["law-two"])
  const law = <E>(title: string, bindings: Bindings, body: (providers: Providers["Service"]) => Effect.Effect<void, E, TestClock.TestClock>) =>
    it.effect.layer(make([one, two], bindings))(title, () => Providers.use(body))
  const builds = (folders: ReadonlyArray<Folder>, bindings: Bindings) => Effect.map(Effect.exit(Layer.build(make(folders, bindings))), Exit.isSuccess)

  describe(`${name} keeps the Providers laws`, () => {
    law("with no binding, each provider answers its default integrations, over each one", {}, (providers) =>
      Effect.gen(function* () {
        const found = yield* Effect.forEach(["law-one", "law-one-b", "law-two"], (integration) => whose(providers.ofIntegration(integration)))
        expect(found).toEqual([Option.some("law-one over law-one"), Option.some("law-one over law-one-b"), Option.some("law-two over law-two")])
      }))

    law("an integration the configuration binds is that provider's, over that integration, though no provider's data lists it", { "law-elsewhere": two.provider.id }, (providers) =>
      Effect.gen(function* () {
        expect(yield* whose(providers.ofIntegration("law-elsewhere"))).toEqual(Option.some("law-two over law-elsewhere"))
        expect(yield* whose(providers.ofIntegration("law-two"))).toEqual(Option.some("law-two over law-two"))
      }))

    law("a binding wins over a default: the integration is the bound provider's and no longer its default's", { "law-one-b": two.provider.id }, (providers) =>
      Effect.gen(function* () {
        expect(yield* whose(providers.ofIntegration("law-one-b"))).toEqual(Option.some("law-two over law-one-b"))
        expect(yield* whose(providers.ofIntegration("law-one"))).toEqual(Option.some("law-one over law-one"))
      }))

    law("an integration nobody binds or defaults to is nobody's", { "law-elsewhere": two.provider.id }, (providers) =>
      Effect.sync(() => expect(Option.isNone(providers.ofIntegration("law-nowhere"))).toBe(true)))

    law("it holds one service for each bound integration, and a provider by its id is the one over its first", { "law-elsewhere": one.provider.id }, (providers) =>
      Effect.gen(function* () {
        const all = yield* Effect.forEach(providers.all, (service) => whose(Option.some(service)))
        expect(Arr.sort(all.flatMap((each) => Option.toArray(each)), Order.String)).toEqual([
          "law-one over law-elsewhere", "law-one over law-one", "law-one over law-one-b", "law-two over law-two",
        ])
        expect(yield* whose(providers.byId(one.provider.id))).toEqual(Option.some("law-one over law-elsewhere"))
        expect(Option.isNone(providers.byId(ProviderId.make("law-none")))).toBe(true)
      }))

    it.scoped("two providers that default to one integration do not build, until a binding says whose it is", () =>
      Effect.gen(function* () {
        const rival = folder("law-rival", ["law-two"])
        expect(yield* builds([one, two, rival], {})).toBe(false)
        expect(yield* builds([one, two, rival], { "law-two": rival.provider.id })).toBe(true)
      }))

    it.scoped("a binding to a provider that is not there, or two providers of one id, do not build", () =>
      Effect.gen(function* () {
        expect(yield* builds([one, two], { "law-elsewhere": ProviderId.make("law-none") })).toBe(false)
        expect(yield* builds([one, folder("law-one", ["law-other"])], {})).toBe(false)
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

    law("a provider's revision holds while nothing is written, and moves with each write of its records", (_, store) =>
      Effect.gen(function* () {
        const before = yield* store.revision(P1)
        expect(yield* store.revision(P1)).toBe(before)
        yield* store.record([record(T0, 0.1)])
        const first = yield* store.revision(P1)
        expect(first).not.toBe(before)
        expect(yield* store.revision(P1)).toBe(first)
        yield* store.record([record(T0 + HOUR, 0.2)])
        expect(yield* store.revision(P1)).not.toBe(first)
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

/**
 * The store's retention, owed by every store that is recorded to: a window's
 * records reach back USAGE_RETAIN_MS from its newest one and no further, by the
 * records alone (no clock), so it holds in every arrival order too.
 */
export const usageRetentionLaws = (name: string, make: () => StoreProbe) => {
  const law = <E>(title: string, body: (store: UsageStore["Service"]) => Effect.Effect<void, E, TestClock.TestClock>) =>
    it.effect.layer(make().layer)(title, () => UsageStore.use(body))
  const key = { provider: P1, account: A, window: FIVE }
  const old = record(T0, 0.1)
  const edge = record(T0 + 1, 0.2)
  const newest = record(T0 + 1 + USAGE_RETAIN_MS, 0.3)

  describe(`${name} keeps the UsageStore retention laws`, () => {
    for (const [index, order] of orders([old, edge, newest]).entries())
      law(`a window's history reaches back the retention from its newest record, that far exactly, and no further (arrival order ${index + 1})`, (store) =>
        Effect.gen(function* () {
          yield* Effect.forEach(order, (each) => store.record([each]), { discard: true })
          expect(yield* store.history(key, 0)).toEqual([edge, newest])
          expect(yield* store.latest(P1, A)).toEqual([newest])
        }))

    law("a window's newest record is kept however old it grows, and a busy window forgets nothing of a quiet one", (store) =>
      Effect.gen(function* () {
        const quiet = record(T0, 0.5, WEEK)
        yield* store.record([quiet, old])
        yield* store.record([record(T0 + 3 * USAGE_RETAIN_MS, 0.9)])
        expect(yield* store.history({ ...key, window: WEEK }, 0)).toEqual([quiet])
        expect(yield* store.latest(P1, A)).toEqual([record(T0 + 3 * USAGE_RETAIN_MS, 0.9), quiet])
      }))

    law("a record older than a window's retention is not kept when it arrives late", (store) =>
      Effect.gen(function* () {
        yield* store.record([newest])
        yield* store.record([old])
        expect(yield* store.history(key, 0)).toEqual([newest])
      }))
  })
}

// ── What a token is worth ──

/** A seeded run of numbers in [0, 1): the same world every run. */
export const seeded = (seed: number) => {
  const state = { at: seed % 4_294_967_296 }
  return (): number => {
    state.at = (state.at * 1_664_525 + 1_013_904_223) % 4_294_967_296
    return state.at / 4_294_967_296
  }
}

/** The worth laws' window: twelve hours, read every hour. */
export const WORTH_SPAN = rolling(720)
export const WORTH_WINDOW = keyOf(WORTH_SPAN)
/** A window the laws' provider gives no meter for, and declares an allowance of. */
export const UNMETERED = keyOf(MONTH)
const PERIOD = 12 * HOUR
const READS = 9
export const WORTH_FAMILY = "big"
const WORTH_MODEL = "law-big-1"
/** The laws' provider: one metered window, one declared; its price row says a cache read costs a tenth of an input token. */
export const WORTH_PROVIDER: Provider = {
  id: P1,
  name: "Law",
  integrations: ["law"],
  login: "oauth",
  windows: [WORTH_WINDOW],
  resets: false,
  models: { family: { pattern: "^law-([a-z]+)", capital: false }, prices: { [WORTH_MODEL]: [4, 5, 0.4, 20] }, allowance: [{ window: UNMETERED, mtok: 1_000 }] },
  admission: { placement: "pool", gated: false },
}
/** A meter that follows the price row: half a point per million input tokens. */
export const PRICED = { input: 0.5, cacheWrite: 0.625, cacheRead: 0.05, output: 2.5 }
/** A meter whose cache reads cost two fifths of what the price row says. */
export const CHEAP_READS = { ...PRICED, cacheRead: 0.02 }

export const worthOf = (truth: Readonly<{ [K in TokenKind]: number }>, tokens: Tokens): number => TOKEN_KINDS.reduce((sum, kind) => sum + (truth[kind] * tokens[kind]) / 1_000_000, 0)

export interface World {
  readonly readings: ReadonlyArray<Record>
  /** Each as the stored message a backfill would read it from. */
  readonly messages: ReadonlyArray<StoredMessage>
  readonly spends: ReadonlyArray<Spend>
  /** One more spend after the last reading, and the meter's true value after it. */
  readonly tail: Spend
  readonly now: number
  readonly meter: number
}

/**
 * A world of `periods` windows of one account: the meter read every hour (in
 * whole points when `whole`), one request between two readings, its mix
 * different each time and mostly cache reads, the meter moving by `truth`.
 */
export const worldOf = (input: { readonly seed: number; readonly periods: number; readonly truth: Readonly<{ [K in TokenKind]: number }>; readonly whole: boolean; readonly account?: AccountId; readonly start?: number }): World => {
  const next = seeded(input.seed)
  const account = Option.getOrElse(Option.fromUndefinedOr(input.account), () => A)
  const start = Option.getOrElse(Option.fromUndefinedOr(input.start), () => T0)
  const between = (low: number, high: number) => Math.round((low + next() * (high - low)) * 1_000_000)
  const request = (): Tokens => ({ input: between(1, 4), cacheWrite: between(0, 2), cacheRead: between(20, 120), output: between(0.1, 1) })
  const message = (id: string, at: number): StoredMessage => ({ id, at, integration: "law", model: WORTH_MODEL, tokens: request(), login: Option.some(account) })
  const read = (points: number) => Option.getOrElse(Option.liftPredicate(Math.floor(points), () => input.whole), () => points) / 100
  const periods = Arr.makeBy(input.periods, (period) => {
    const from = start + period * PERIOD
    const messages = Arr.makeBy(READS - 1, (index) => message(`${account}-${input.seed}-${period}-${index}`, from + index * HOUR + HOUR / 2))
    const meters = Arr.scan(messages, 0, (points, each) => points + worthOf(input.truth, each.tokens))
    return { messages, readings: meters.map((points, index): Record => ({ provider: P1, account, window: WORTH_WINDOW, reading: { used: read(points), resetsAt: from + PERIOD }, at: from + index * HOUR })), last: Option.getOrElse(Arr.last(meters), () => 0) }
  })
  const asSpend = (each: StoredMessage) => Option.getOrThrow(spendOf([WORTH_PROVIDER], WORTH_PROVIDER, (stored) => Option.map(stored.login, AccountId.make), each))
  const messages = periods.flatMap((period) => period.messages)
  const lastAt = start + (input.periods - 1) * PERIOD + (READS - 1) * HOUR
  const tail = message(`${account}-${input.seed}-tail`, lastAt + HOUR / 2)
  return {
    readings: periods.flatMap((period) => period.readings),
    messages: [...messages, tail],
    spends: messages.map(asSpend),
    tail: asSpend(tail),
    now: lastAt + (3 * HOUR) / 4,
    meter: Option.getOrElse(Option.map(Arr.last(periods), (period) => period.last), () => 0) + worthOf(input.truth, tail.tokens),
  }
}

/** `items` in a seeded order. */
export const shuffled = <T>(items: ReadonlyArray<T>, seed: number): ReadonlyArray<T> => {
  const next = seeded(seed)
  return Arr.sort(items.map((item) => ({ item, key: next() })), Order.mapInput(Order.Number, (each: { readonly key: number }) => each.key)).map((each) => each.item)
}

const tokens = (cacheRead: number, input = 0): Tokens => ({ input, cacheWrite: 0, cacheRead, output: 0 })
const spend = (id: string, at: number, counted: Tokens, account = A, provider = P1): Spend => ({ id, provider, account, family: WORTH_FAMILY, at, tokens: counted })

/** A spend store under test: its Layer, and a way to make it unreadable and readable again. */
export interface SpendProbe {
  readonly layer: Layer.Layer<SpendStore>
  readonly spoil: Effect.Effect<void>
  readonly mend: Effect.Effect<void>
}

/** `make` gives a fresh, empty store each time it is called. */
export const spendStoreLaws = (name: string, make: () => SpendProbe) => {
  const law = <E>(title: string, body: (probe: SpendProbe, store: SpendStore["Service"]) => Effect.Effect<void, E, TestClock.TestClock>) => {
    const probe = make()
    it.effect.layer(probe.layer)(title, () => SpendStore.use((store) => body(probe, store)))
  }
  const first = spend("law-1", T0, tokens(10))
  const second = spend("law-2", T0 + 1, tokens(20))
  const third = spend("law-3", T0 + 2, tokens(30), B)
  const other = spend("law-4", T0 + 1, tokens(40), A, P2)

  describe(`${name} keeps the SpendStore laws`, () => {
    law("a store nothing was recorded in reads empty", (_, store) =>
      Effect.gen(function* () {
        expect(yield* store.since(P1, 0)).toEqual([])
      }))

    law("a provider's spends from a time on, of every account, oldest first; never another provider's", (_, store) =>
      Effect.gen(function* () {
        yield* store.record([third, other, first, second])
        expect(yield* store.since(P1, 0)).toEqual([first, second, third])
        expect(yield* store.since(P1, T0 + 1)).toEqual([second, third])
        expect(yield* store.since(P2, 0)).toEqual([other])
        expect(yield* store.since(P1, T0 + 3)).toEqual([])
      }))

    law("by id and by account, a read answers what `since` answers of those, and nothing else", (_, store) =>
      Effect.gen(function* () {
        yield* store.record([third, other, first, second])
        expect(yield* store.byIds(P1, [third.id, first.id, other.id, "law-none", first.id], 0)).toEqual([first, third])
        expect(yield* store.byIds(P1, [first.id, second.id], T0 + 1)).toEqual([second])
        expect(yield* store.byIds(P1, [], 0)).toEqual([])
        expect(yield* store.accounts(P1, 0)).toEqual([...new Set([first, second, third].map((each) => each.account))].toSorted())
        expect(yield* store.accounts(P1, T0 + 2)).toEqual([third.account])
        expect(yield* store.accounts(P2, 0)).toEqual([other.account])
        expect(yield* store.accounts(P1, T0 + 3)).toEqual([])
      }))

    law("the same request twice is one: recorded again, by another host or by a backfill", (_, store) =>
      Effect.gen(function* () {
        yield* store.record([first, first])
        yield* store.record([first])
        expect(yield* store.since(P1, 0)).toEqual([first])
      }))

    for (const [index, order] of orders([first, spend("law-1", T0, tokens(10, 5)), second, third]).entries())
      it.effect(`what it holds never depends on the order spends arrived in, and of two copies that differ the fuller is kept (arrival order ${index + 1})`, () =>
        Effect.provide(
          SpendStore.use((store) =>
            Effect.gen(function* () {
              yield* Effect.forEach(order, (each) => store.record([each]), { discard: true })
              expect(yield* store.since(P1, 0)).toEqual([spend("law-1", T0, tokens(10, 5)), second, third])
            })),
          make().layer,
        ))

    law("an account's spends reach back as far as its usage is kept from its newest, and a busy account forgets nothing of a quiet one", (_, store) =>
      Effect.gen(function* () {
        const edge = spend("law-edge", T0 + 1, tokens(5))
        const newest = spend("law-new", T0 + 1 + USAGE_RETAIN_MS, tokens(6))
        yield* store.record([first, edge, third])
        yield* store.record([newest])
        yield* store.record([first])
        expect(yield* store.since(P1, 0)).toEqual([edge, third, newest])
      }))

    law("a provider's revision holds while nothing is written, and moves with each write of its spends", (_, store) =>
      Effect.gen(function* () {
        const before = yield* store.revision(P1)
        expect(yield* store.revision(P1)).toBe(before)
        yield* store.record([first])
        const once = yield* store.revision(P1)
        expect(once).not.toBe(before)
        expect(yield* store.revision(P1)).toBe(once)
        yield* store.record([second])
        expect(yield* store.revision(P1)).not.toBe(once)
      }))

    law("a store that cannot be read fails UsageStoreUnavailable and says why; readable again, it holds what it held", (probe, store) =>
      Effect.gen(function* () {
        yield* store.record([first])
        yield* probe.spoil
        const failures = yield* Effect.all([Effect.flip(store.since(P1, 0)), Effect.flip(store.record([second]))], { concurrency: "unbounded" })
        expect(failures.map((failure) => failure._tag)).toEqual(["UsageStoreUnavailable", "UsageStoreUnavailable"])
        expect(failures.map((failure) => failure.message !== "")).toEqual([true, true])
        yield* probe.mend
        expect(yield* store.since(P1, 0)).toEqual([first])
      }))
  })
}

/** Worth under test: `make` gives it over fresh, empty stores of its own, for these providers' data, each time it is called. */
export type WorthProbe = (providers: ReadonlyArray<Provider>) => Layer.Layer<Worth | UsageStore | SpendStore>

interface Fed {
  readonly learned: Learned
  readonly standing: Standing
}

type Arrival = { readonly reading: Record } | { readonly spend: Spend }
const arrivalsOf = (world: World, spends: ReadonlyArray<Spend> = [...world.spends, world.tail]): ReadonlyArray<Arrival> => [...world.readings.map((reading) => ({ reading })), ...spends.map((each) => ({ spend: each }))]

const rateOf = (learned: Learned, kind: TokenKind): number => Option.getOrElse(Option.map(Arr.findFirst(learned.rates, (rate: FamilyRate) => rate.family === WORTH_FAMILY), (rate) => rate.rates[kind].rate), () => 0)
const usedOf = (stands: Standing): Option.Option<number> => Option.map(Option.liftPredicate(stands, (each) => each._tag === "Paced"), (paced) => paced.used)

export const worthLaws = (name: string, make: WorthProbe) => {
  /** Everything arrives, one at a time in this order, into fresh stores; then the window is learned and the account stands at `now`. */
  const fed = (arrivals: ReadonlyArray<Arrival>, now: number, window: WindowKey = WORTH_WINDOW, account = A): Effect.Effect<Fed, UsageStoreUnavailable> =>
    Effect.provide(
      Effect.gen(function* () {
        const usage = yield* UsageStore
        const spends = yield* SpendStore
        const worth = yield* Worth
        yield* Effect.forEach(arrivals, (each) => Option.match(Option.liftPredicate(each, (arrival) => "reading" in arrival), { onSome: (arrival) => usage.record([arrival.reading]), onNone: () => Effect.forEach(Option.toArray(Option.liftPredicate(each, (arrival) => "spend" in arrival)), (arrival) => spends.record([arrival.spend]), { discard: true }) }), { discard: true })
        return { learned: yield* worth.learned(P1, window), standing: yield* worth.standing({ provider: P1, account, window }, now) }
      }),
      make([WORTH_PROVIDER]),
    )
  const exact = worldOf({ seed: 7, periods: 2, truth: PRICED, whole: false })
  const whole = worldOf({ seed: 11, periods: 3, truth: PRICED, whole: true })

  describe(`${name} keeps the Worth laws`, () => {
    it.effect("with exact readings and every token seen, the estimate is the true meter: the last reading plus what the tokens since are worth", () =>
      Effect.gen(function* () {
        const answer = yield* fed(arrivalsOf(exact), exact.now)
        expect(Option.map(usedOf(answer.standing), (used) => Math.round(used * 1e6))).toEqual(Option.some(Math.round(exact.meter * 1e6)))
        expect(TOKEN_KINDS.map((kind) => Math.round(rateOf(answer.learned, kind) * 1e6))).toEqual(TOKEN_KINDS.map((kind) => Math.round(PRICED[kind] * 1e6)))
      }))

    it.effect("what is learned and where an account stands never depend on the order readings and spends arrived in, on any host", () =>
      Effect.gen(function* () {
        const arrivals = arrivalsOf(whole)
        const answers = yield* Effect.forEach([arrivals, [...arrivals].reverse(), shuffled(arrivals, 1), shuffled(arrivals, 2), shuffled(arrivals, 3)], (order) => fed(order, whole.now))
        expect(answers.map((answer) => answer.standing._tag)).toEqual(["Paced", "Paced", "Paced", "Paced", "Paced"])
        for (const answer of answers) expect(answer).toEqual(Option.getOrThrow(Arr.head(answers)))
      }))

    it.effect("a reading or a spend kept twice, by two hosts, is one: nothing is counted double", () =>
      Effect.gen(function* () {
        const arrivals = arrivalsOf(whole)
        expect(yield* fed([...arrivals, ...shuffled(arrivals, 4)], whole.now)).toEqual(yield* fed(arrivals, whole.now))
      }))

    it.effect("a backfill and the live tally commute, a backfill run twice adds nothing, and no row tells which kept its tokens", () =>
      Effect.gen(function* () {
        const backfill = whole.messages.flatMap((message) => Option.toArray(spendOf([WORTH_PROVIDER], WORTH_PROVIDER, (stored) => Option.map(stored.login, AccountId.make), message)))
        const live = Arr.takeRight(backfill, READS)
        const [all, liveFirst, backFirst, twice] = yield* Effect.all([
          fed(arrivalsOf(whole), whole.now),
          fed(arrivalsOf(whole, [...live, ...backfill]), whole.now),
          fed(arrivalsOf(whole, [...backfill, ...live]), whole.now),
          fed(arrivalsOf(whole, [...backfill, ...backfill]), whole.now),
        ])
        expect([liveFirst, backFirst, twice]).toEqual([all, all, all])
        const before = yield* fed(arrivalsOf(whole, live), whole.now)
        expect(Option.isSome(usedOf(before.standing)) && before.learned.rates.every((rate) => rate.rows < Option.getOrElse(Option.map(Arr.head(all.learned.rates), (each) => each.rows), () => 0))).toBe(true)
      }))

    it.effect("a window on a quota group counts the spends of the families its provider's data puts in the group, however they are spelled, and no other's; with no group said, the family of the window's own name alone", () => {
      const window = (model: string) => keyOf(WORTH_SPAN, Option.some(model))
      const models = { family: { pattern: "^law-([a-z]+)", capital: true }, prices: { [WORTH_MODEL]: [4, 5, 0.4, 20] } } as const
      const grouped: Provider = { ...WORTH_PROVIDER, windows: [window("grp")], models: { ...models, groups: { grp: "^big" } } }
      const named: Provider = { ...WORTH_PROVIDER, windows: [window("Big")], models }
      /** The families the account's window is held for want of a rate of: the families it counted a spend of. */
      const countedOf = (provider: Provider, families: ReadonlyArray<string>) =>
        Effect.provide(
          Effect.gen(function* () {
            const key = { provider: P1, account: A, window: Option.getOrThrow(Arr.head(provider.windows)) }
            yield* UsageStore.use((usage) => usage.record([{ ...key, reading: { used: 0.1, resetsAt: T0 + PERIOD }, at: T0 }]))
            yield* SpendStore.use((spends) => spends.record(families.map((family, index) => ({ id: `law-group-${index}`, provider: P1, account: A, family, at: T0 + 1, tokens: tokens(1_000_000) }))))
            const stands = yield* Worth.use((worth) => worth.standing(key, T0 + 2))
            return Option.match(Option.liftPredicate(stands, (each) => each._tag === "Held"), { onNone: (): ReadonlyArray<string> => [], onSome: (held) => families.filter((family) => held.way.includes(` ${family}`)) })
          }),
          make([provider]),
        )
      return Effect.gen(function* () {
        expect(yield* countedOf(grouped, ["Big", "big-old", "Small"])).toEqual(["Big", "big-old"])
        expect(yield* countedOf(grouped, ["Small"])).toEqual([])
        expect(yield* countedOf(named, ["Big", "BIG", "big-old", "Small"])).toEqual(["Big"])
      })
    })

    it.effect("while what a start is worth is not known, an account under its line admits as many starts as its provider's data says for that case and one where it says nothing, and goes on admitting them between reads, held for want of a rate, where the data says a number; none at its line, never read or stale; and a known worth gives what fits, whatever the data says", () => {
      const widths = (provider: Provider) =>
        Effect.provide(
          Effect.gen(function* () {
            yield* UsageStore.use((usage) => usage.record(exact.readings))
            yield* SpendStore.use((spends) => spends.record([...exact.spends, exact.tail]))
            const worth = yield* Worth
            const key = { provider: P1, account: A, window: WORTH_WINDOW }
            const lines = [exact.meter + 10.5, exact.meter + 1.5, exact.meter - 5]
            return {
              unknown: yield* Effect.forEach(lines, (line) => worth.width(key, exact.now, line, {})),
              unrated: yield* Effect.forEach(lines, (line) => worth.width(key, exact.now, line, { "law-family-with-no-rate": tokens(1) })),
              held: [yield* worth.width({ ...key, account: B }, exact.now, 100, {}), yield* worth.width(key, exact.now + 3 * HOUR, 100, {})],
              known: yield* Effect.forEach(lines, (line) => worth.width(key, exact.now, line, { [WORTH_FAMILY]: tokens(40_000_000) })),
              between: yield* Effect.andThen(
                SpendStore.use((spends) => spends.record([{ id: "law-first-start", provider: P1, account: A, family: "law-family-with-no-rate", at: exact.now - 1, tokens: tokens(1_000_000) }])),
                Effect.all({
                  why: Effect.map(worth.standing(key, exact.now), (stands) => Option.getOrElse(Option.map(Option.liftPredicate(stands, (each) => each._tag === "Held"), (each) => each.why), () => "paced")),
                  unknown: Effect.forEach([100, exact.meter - 5], (line) => worth.width(key, exact.now, line, { "law-family-with-no-rate": tokens(1) })),
                  known: worth.width(key, exact.now, 100, { [WORTH_FAMILY]: tokens(40_000_000) }),
                  stale: worth.width(key, exact.now + 3 * HOUR, 100, { "law-family-with-no-rate": tokens(1) }),
                }),
              ),
            }
          }),
          make([provider]),
        )
      return Effect.gen(function* () {
        const four = yield* widths({ ...WORTH_PROVIDER, admission: { ...WORTH_PROVIDER.admission, unrated: 4 } })
        expect(four).toEqual({ unknown: [4, 4, 0], unrated: [4, 4, 0], held: [0, 0], known: [5, 0, 0], between: { why: "no-rate", unknown: [4, 0], known: 0, stale: 0 } })
        expect(yield* widths(WORTH_PROVIDER)).toEqual({ ...four, unknown: [1, 1, 0], unrated: [1, 1, 0], between: { why: "no-rate", unknown: [0, 0], known: 0, stale: 0 } })
      })
    })

    it.effect("how many starts a window admits is asked of Worth: as many as fit under the pace line above where it stands, none for a held window, and no count is given it", () =>
      Effect.provide(
        Effect.gen(function* () {
          yield* UsageStore.use((usage) => usage.record(exact.readings))
          yield* SpendStore.use((spends) => spends.record([...exact.spends, exact.tail]))
          const worth = yield* Worth
          const key = { provider: P1, account: A, window: WORTH_WINDOW }
          const start = { [WORTH_FAMILY]: tokens(40_000_000) }
          const widths = yield* Effect.forEach([exact.meter + 10.5, exact.meter + 1.5, exact.meter - 5], (line) => worth.width(key, exact.now, line, start))
          expect(widths).toEqual([5, 0, 0])
          expect(yield* worth.width({ ...key, account: B }, exact.now, 100, start)).toBe(0)
          expect(yield* worth.width(key, exact.now + 3 * HOUR, 100, start)).toBe(0)
          expect(yield* worth.width({ ...key, window: UNMETERED }, exact.now, 50, start)).toBe(Math.floor((50 - Option.getOrElse(usedOf(yield* worth.standing({ ...key, window: UNMETERED }, exact.now)), () => 0)) / 0.4))
        }),
        make([WORTH_PROVIDER]),
      ))

    it.effect("a stored message that does not tell its account is nobody's spend", () =>
      Effect.gen(function* () {
        const untold = whole.messages.flatMap((message) => Option.toArray(spendOf([WORTH_PROVIDER], WORTH_PROVIDER, () => Option.none(), message)))
        expect(untold).toEqual([])
      }))

    it.effect("an account whose usage was never read is held and told the way out: never paced, never read as empty", () =>
      Effect.gen(function* () {
        const answer = yield* fed([{ spend: spend("law-unread", T0, tokens(1_000_000), B) }, ...arrivalsOf(exact)], exact.now, WORTH_WINDOW, B)
        expect([answer.standing._tag, Option.getOrElse(Option.map(Option.liftPredicate(answer.standing, (each) => each._tag === "Held"), (held) => held.why), () => "")]).toEqual(["Held", "unread"])
        expect(Option.exists(Option.liftPredicate(answer.standing, (each) => each._tag === "Held"), (held) => held.way.length > 20)).toBe(true)
      }))

    it.effect("a reading grown too old is a hold that names the next usage read, with what is known at least: never the old number", () =>
      Effect.gen(function* () {
        const answer = yield* fed(arrivalsOf(exact), exact.now + 3 * HOUR)
        expect(Option.map(Option.liftPredicate(answer.standing, (each) => each._tag === "Held"), (held) => [held.why, held.way.includes("usage read"), Math.round(Option.getOrElse(Option.fromUndefinedOr(held.low), () => 0) * 1e6)])).toEqual(Option.some(["stale", true, Math.round(exact.meter * 1e6)]))
      }))

    it.effect("a window the provider gives no meter for is paced by its declared allowance, from the tokens alone", () =>
      Effect.gen(function* () {
        const answer = yield* fed([{ spend: spend("law-a", T0, tokens(50_000_000, 5_000_000)) }, { spend: spend("law-b", T0 + HOUR, tokens(0, 10_000_000)) }], T0 + 2 * HOUR, UNMETERED)
        expect(Option.map(Option.liftPredicate(answer.standing, (each) => each._tag === "Paced"), (paced) => [Math.round(paced.used * 1e6), paced.regime])).toEqual(Option.some([Math.round(((5 + 10 + 50 * 0.1) / 1_000) * 100 * 1e6), "declared"]))
      }))

    it.effect("an interval with spend the pool did not see is marked, and moves no rate", () =>
      Effect.gen(function* () {
        const cut = Option.getOrThrow(Arr.get(whole.readings, 4)).at
        const sameWindow = (reading: Record) => reading.at >= cut && reading.at < T0 + PERIOD
        const unseen = whole.readings.map((reading): Record => Option.match(Option.liftPredicate(reading, sameWindow), { onNone: () => reading, onSome: (late) => ({ ...late, reading: { ...late.reading, used: late.reading.used + 0.2 } }) }))
        const [clean, marked] = yield* Effect.all([fed(arrivalsOf(whole), whole.now), fed(arrivalsOf({ ...whole, readings: unseen }), whole.now)])
        expect([clean.learned.unseen.length, marked.learned.unseen.map((row) => row.to)]).toEqual([0, [cut]])
        for (const kind of TOKEN_KINDS) expect(Math.abs(rateOf(marked.learned, kind) - rateOf(clean.learned, kind)) / PRICED[kind]).toBeLessThan(0.1)
      }))

    it.effect("with a prior that is wrong, the rate of the kind it is wrong about is found as rows grow, and the estimate with it", () =>
      Effect.gen(function* () {
        const worlds = (periods: number) => [A, B].map((account, index) => worldOf({ seed: 23 + index, periods, truth: CHEAP_READS, whole: true, account }))
        const miss = (periods: number) =>
          Effect.map(fed(worlds(periods).flatMap((world) => arrivalsOf(world)), Option.getOrThrow(Arr.head(worlds(periods))).now), (answer) => ({
            rate: Math.abs(rateOf(answer.learned, "cacheRead") - CHEAP_READS.cacheRead) / CHEAP_READS.cacheRead,
            used: Option.map(usedOf(answer.standing), (used) => Math.abs(used - Option.getOrThrow(Arr.head(worlds(periods))).meter)),
            free: answer.learned.rates.flatMap((rate) => rate.free),
            covered: answer.learned.rates.map((rate) => rate.rates.cacheRead.low <= CHEAP_READS.cacheRead && CHEAP_READS.cacheRead <= rate.rates.cacheRead.high),
          }))
        const [few, many] = yield* Effect.all([miss(1), miss(12)])
        expect(many.free).toContain("cacheRead")
        expect([few.covered, many.covered]).toEqual([[true], [true]])
        expect(many.rate).toBeLessThan(0.1)
        expect(many.rate).toBeLessThan(few.rate)
        expect(Option.getOrElse(many.used, () => Number.POSITIVE_INFINITY)).toBeLessThan(QUANTUM_POINTS)
      }))
  })
}
/** A reading is in whole points: an estimate from one is that near at best. */
const QUANTUM_POINTS = 1.5

// ── The owner's options that are one provider's own ──

/**
 * The option table (the catalog's, each provider's schema under its id) is the
 * one schema an owner's option is read by: it reads every value the owner's
 * configuration may hold today back to the same value, an absent key too, and
 * refuses what the provider's own reader refuses. So no host side reads its
 * option by a second schema, and the table is never "any object".
 */
/** One provider's option schema, as a field of the owner's configuration: read with no service. */
export type OptionField = Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never }

export const optionLaws = (name: string, make: () => Readonly<{ [key: string]: OptionField }>) => {
  describe(`${name} keeps the option laws`, () => {
    const table = Schema.Struct(make())
    const reads = Schema.decodeUnknownOption(table)
    const writes = Schema.encodeUnknownOption(table)

    it.effect("the table has the stored keys, and reads a configuration with none of them", () =>
      Effect.sync(() => {
        expect(Object.keys(make())).toEqual([...STORED.options])
        expect(Option.isSome(reads({}))).toBe(true)
      }))

    for (const [key, values] of Object.entries(STORED.optionValues)) {
      it.effect(`every value the owner may write under ${key} is read, and written back the same`, () =>
        Effect.sync(() => {
          expect(values.read.map((value) => Option.match(Option.flatMap(reads({ [key]: value }), writes), { onNone: () => "unread", onSome: printed }))).toEqual(values.read.map((value) => printed({ [key]: value })))
        }))

      it.effect(`a value the provider's own reader refuses under ${key} is refused by the table`, () =>
        Effect.sync(() => {
          expect(values.refused.map((value) => Option.isSome(reads({ [key]: value })))).toEqual(values.refused.map(() => false))
        }))
    }
  })
}

// ── One learner: the launch forecast asked two ways (row W9) ──

/** One fresh pace decision over one fixture, made twice: with today's launch forecast and with Worth's start. */
export interface ForecastCase {
  readonly name: string
  /** Whether the start is sent, by today's forecast (the limit tally's cost of completed jobs). */
  readonly today: boolean
  /** The same decision with the start worth what Worth says (the completed jobs' kept spends at the learned rates). */
  readonly worth: boolean
}

/** The live pace over fixtures, under test. */
export interface ForecastProbe {
  /** Every fixture's decision, both ways, each from the same history. */
  readonly cases: Effect.Effect<ReadonlyArray<ForecastCase>>
  /** The fixtures whose decision is known to move, by name: the list a person judged before the limit tally's learner goes. */
  readonly judged: ReadonlyArray<string>
}

/** The fixtures whose decision differs between the two forecasts, by name, in the order given. */
export const movedOf = (cases: ReadonlyArray<ForecastCase>): ReadonlyArray<string> => cases.flatMap((each) => Option.toArray(Option.map(Option.liftPredicate(each, (found) => found.today !== found.worth), (found) => found.name)))

/**
 * Before one learner replaces the other, every fresh decision that moves is
 * known and judged: the two forecasts run over the same fixtures, and the ones
 * that differ are exactly the judged list. A move nobody judged fails; so does
 * a judged move that no longer happens.
 */
export const forecastLaws = (name: string, make: () => ForecastProbe) => {
  describe(`${name} keeps the forecast laws`, () => {
    it.effect("there are fixtures, each named once", () =>
      Effect.gen(function* () {
        const names = (yield* make().cases).map((each) => each.name)
        expect([names.length > 0, new Set(names).size]).toEqual([true, names.length])
      }))

    it.effect("the fresh decisions that differ between today's forecast and Worth's are exactly the judged ones", () =>
      Effect.gen(function* () {
        const probe = make()
        expect(movedOf(yield* probe.cases)).toEqual([...probe.judged])
      }))
  })
}
