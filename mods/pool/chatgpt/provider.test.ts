// ChatGPT (Codex) as a pool provider, over a stand-in Codex backend of its own:
// its accounts' windows and reset credits, a refused or failing backend, and
// readings published to its Quota. Its Layer keeps the sign-in mark itself.
import { Clock, Effect, Fiber, Layer, Option, Queue, Result, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { PoolId } from "../account-pool.ts"
import * as MemoryLogins from "../memory/logins.ts"
import type { Connection } from "../opencode/logins.ts"
import type { ClaimAnswer, QuotaReading, UsageRead } from "../quota.ts"
import { unreadAnswer, UsageUnread } from "../quota.ts"
import { AccountId, Answer, type Provider } from "../provider/domain.ts"
import { type ProbeWindow, providerLaws, type RefusingProbe, signInLaws, signInLimitLaws, T0 } from "../provider/laws.ts"
import { PoolProvider } from "../provider/service.ts"
import { spendOf, type StoredMessage } from "../provider/worth.ts"
import { type PublishedReading, Quota } from "../service.ts"
import * as ChatGPT from "./provider.ts"

const SECRET = "chatgpt-law-secret-0001"
const HOUR = 3_600_000
const A = AccountId.make("law-account-a")

/** A sign-in's windows as the backend holds them, and whether it refuses the login. */
interface Held {
  windows: ReadonlyArray<ProbeWindow>
  refused: boolean
  /** The meter holds the login for a sign-in: its later reads answer from the record, refused for one (usage.ts `holdSignIn`). */
  held?: boolean
  readonly credits: Set<string>
}

/** The stand-in Codex backend of one probe: its accounts, its reset credits and its failure. */
interface World {
  readonly accounts: Map<AccountId, Held>
  /** The newest reading of each credential the backend answered. */
  readonly readings: Map<string, QuotaReading>
  failing: boolean
}

/** A metered account's reading: its windows, and the reset credits the endpoint listed. */
const readingOf = (held: Held, now: number): QuotaReading => {
  const windows = held.windows.map((window) => ({ name: window.key, utilization: window.used, resetAt: window.resetsAt }))
  if (held.held === true) return { at: now, windows, refusal: { kind: "signin", until: now + HOUR } }
  const reading: QuotaReading = { at: now, windows }
  if (held.credits.size === 0) return reading
  return { ...reading, resets: { available: held.credits.size, credits: [...held.credits].map((id) => ({ id, count: 1, usable: true })) } }
}

/** The reading an unasked answer carried, at the law's clock. */
const readingFor = (windows: ReadonlyArray<ProbeWindow>): QuotaReading => ({ at: T0, status: "allowed", windows: windows.map((window) => ({ name: window.key, utilization: window.used, resetAt: window.resetsAt })) })

/** One probe's published readings, once its Layer is built. */
interface Slot {
  queue?: Queue.Queue<PublishedReading>
}

/** A probe of ChatGPT's Layer over its own stand-in backend. */
interface Probe extends RefusingProbe {
  /** Give the account these reset credits to list and redeem. */
  readonly grant: (account: AccountId, credits: ReadonlyArray<string>) => Effect.Effect<void>
  /** The meter holds the account for a sign-in (or, `false`, lets it go): its reads answer a reading refused for one. */
  readonly hold: (account: AccountId, held: boolean) => Effect.Effect<void>
}

const probe = (): Probe => {
  const pool = PoolId.make(ChatGPT.provider.integrations[0])
  const connections: Array<Connection> = []
  const integration: MemoryLogins.Integration = { connections: new Map([[pool, connections]]), marks: [] }
  const made: World = { accounts: new Map(), readings: new Map(), failing: false }
  const slot: Slot = {}
  // The pool's quota answers as the Codex backend does, and publishes the
  // readings another host or a response carried; its claim consumes a credit.
  const quota = (queue: Queue.Queue<PublishedReading>): Quota["Service"] => ({
    reading: (_pool, credentialID) => Effect.sync(() => made.readings.get(credentialID)),
    usage: (_pool, credentialID) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const found = Option.fromUndefinedOr(made.accounts.get(AccountId.make(credentialID)))
        if (Option.isNone(found)) return Result.fail(UsageUnread.make(unreadAnswer("signed-out")))
        if (found.value.refused) return Result.fail(UsageUnread.make(unreadAnswer("signed-out")))
        if (made.failing) return Result.fail(UsageUnread.make(unreadAnswer("network")))
        const reading = readingOf(found.value, now)
        made.readings.set(credentialID, reading)
        return Result.succeed(reading)
      }) satisfies Effect.Effect<UsageRead>,
    readings: () => Stream.fromQueue(queue),
    claim: (_pool, input) =>
      Effect.sync((): ClaimAnswer => {
        const found = Option.fromUndefinedOr(made.accounts.get(AccountId.make(input.credentialID)))
        if (Option.isNone(found)) return { outcome: "signed-out", message: "the account is not signed in" }
        if (!found.value.credits.delete(input.creditID)) return { outcome: "no-credit", message: "no_credit" }
        return { outcome: "reset", message: "1 window reset" }
      }),
  })
  const layer = Layer.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<PublishedReading>()
      slot.queue = queue
      return ChatGPT.layer.pipe(Layer.provide(Layer.merge(MemoryLogins.layer(integration), Layer.succeed(Quota, quota(queue)))))
    }),
  )
  const hold = (account: AccountId, held: boolean) =>
    Effect.sync(() => {
      for (const entry of Option.toArray(Option.fromUndefinedOr(made.accounts.get(account)))) entry.held = held
    })
  return {
    layer,
    secret: SECRET,
    signIn: (account, windows) =>
      Effect.sync(() => {
        if (!made.accounts.has(account)) connections.push({ type: "credential", method: "oauth", id: account, label: `${account}@example.test` })
        const before = made.accounts.get(account)
        made.accounts.set(account, { windows: [...windows], refused: false, credits: before?.credits ?? new Set() })
      }),
    signOut: (account) =>
      Effect.sync(() => {
        for (const entry of Option.toArray(Option.fromUndefinedOr(made.accounts.get(account)))) entry.refused = true
      }),
    fail: Effect.sync(() => {
      made.failing = true
    }),
    mend: Effect.sync(() => {
      made.failing = false
    }),
    hold,
    refuses: (account) => hold(account, true),
    accepts: (account) => hold(account, false),
    grant: (account, credits) =>
      Effect.sync(() => {
        for (const entry of Option.toArray(Option.fromUndefinedOr(made.accounts.get(account)))) for (const credit of credits) entry.credits.add(credit)
      }),
    carry: (account, windows) =>
      Effect.suspend(() =>
        Option.match(Option.fromUndefinedOr(slot.queue), {
          onNone: () => Effect.void,
          onSome: (queue) => Queue.offer(queue, { credentialID: account, reading: readingFor(windows) }),
        }),
      ),
    limited: (until) => {
      const headers = new Map([
        ["x-codex-primary-used-percent", "100"],
        ["x-codex-primary-window-minutes", "300"],
        ["x-codex-primary-reset-at", String(until / 1000 - 1)],
      ])
      return Answer.Http({ status: 429, header: (name) => Option.fromUndefinedOr(headers.get(name)), body: Option.none(), model: Option.some("law-model") })
    },
    ordinary: Answer.Http({ status: 200, header: () => Option.none(), body: Option.some("{}"), model: Option.some("law-model") }),
  }
}

/** The windows a law scripts on the provider's own data: the i-th a tenth more used and an hour later. */
const scripted = (provider: Provider): ReadonlyArray<ProbeWindow> =>
  provider.windows.map((key, index) => ({ key, used: (index + 1) / 10, resetsAt: T0 + (index + 1) * HOUR }))

const chatgpt = (): Probe => probe()

providerLaws("ChatGPT (Codex) paced by its client", chatgpt)
signInLaws("ChatGPT (Codex) paced by its client", chatgpt)
signInLimitLaws("ChatGPT (Codex) paced by its client", chatgpt)

describe("ChatGPT's sign-in mark and reset credits", () => {
  const holding = probe()
  it.effect.layer(holding.layer)("a usage the meter answers refused for a sign-in marks its account, and a usage that is not clears it", () =>
    PoolProvider.use((provider) =>
      Effect.gen(function* () {
        const signIn = Effect.map(provider.accounts(true), (listed) => listed.find((account) => account.id === A)?.signIn === true)
        yield* holding.signIn(A, scripted(provider.provider))
        yield* holding.hold(A, true)
        expect((yield* provider.usage(A)).limit?.kind).toBe("signin")
        expect(yield* signIn).toBe(true)
        yield* holding.hold(A, false)
        yield* provider.usage(A)
        expect(yield* signIn).toBe(false)
      })))

  const carrying = probe()
  it.effect.layer(carrying.layer)("a usage observed for a marked account counts: one that is not a sign-in clears the mark", () =>
    PoolProvider.use((provider) =>
      Effect.gen(function* () {
        const signIn = Effect.map(provider.accounts(true), (listed) => listed.find((account) => account.id === A)?.signIn === true)
        yield* carrying.signIn(A, scripted(provider.provider))
        yield* carrying.hold(A, true)
        yield* provider.usage(A)
        expect(yield* signIn).toBe(true)
        const seen = yield* Effect.forkChild(Stream.runHead(provider.observed))
        yield* Effect.yieldNow
        yield* carrying.carry(A, scripted(provider.provider))
        expect(Option.map(yield* Fiber.join(seen), (each) => each.account)).toEqual(Option.some(A))
        expect(yield* signIn).toBe(false)
      })))

  const credited = probe()
  it.effect.layer(credited.layer)("a usage carries the account's reset credits, and a claim redeems one", () =>
    PoolProvider.use((provider) =>
      Effect.gen(function* () {
        yield* credited.signIn(A, scripted(provider.provider))
        yield* credited.grant(A, ["credit-1"])
        const before = yield* provider.usage(A)
        expect(before.resets?.available).toBe(1)
        expect(before.resets?.credits.map((credit) => [credit.id, credit.usable])).toEqual([["credit-1", true]])
        const claim = yield* provider.claim({ account: A, creditID: "credit-1", requestID: "law-request-reset" })
        expect(claim.outcome).toBe("reset")
        expect((yield* provider.usage(A)).resets).toBeUndefined()
      })))
})

describe("ChatGPT's backfill accountOf", () => {
  const backfill = probe()
  it.effect.layer(backfill.layer)("accountOf attributes a stored ChatGPT message by its recorded login and leaves an untold or empty one as nobody's", () =>
    PoolProvider.use((provider) =>
      Effect.sync(() => {
        const accountOf = (message: StoredMessage) => Option.flatMap(Option.fromUndefinedOr(provider.accountOf), (fn) => fn(message))
        const base: StoredMessage = {
          id: "msg-chatgpt-1",
          at: T0,
          integration: "openai",
          model: "gpt-6.1-sol",
          tokens: { input: 400, cacheWrite: 999, cacheRead: 800, output: 100 },
          login: Option.some(A),
        }
        expect(Option.isSome(Option.fromUndefinedOr(provider.accountOf))).toBe(true)
        expect(accountOf(base)).toEqual(Option.some(A))
        expect(accountOf({ ...base, login: Option.none() })).toEqual(Option.none())
        expect(accountOf({ ...base, login: Option.some("") })).toEqual(Option.none())
        expect(spendOf([provider.provider], provider.provider, accountOf, base)).toEqual(
          Option.some({
            id: "msg-chatgpt-1",
            provider: provider.provider.id,
            account: A,
            family: "sol",
            at: T0,
            tokens: { input: 400, cacheWrite: 0, cacheRead: 800, output: 100 },
          }),
        )
        expect(spendOf([provider.provider], provider.provider, accountOf, { ...base, login: Option.none() })).toEqual(Option.none())
      })))
})
