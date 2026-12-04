// ChatGPT (Codex) as a pool provider, over a stand-in Codex backend of its own:
// its accounts' windows and reset credits, a refused or failing backend, and
// the x-codex-* headers a response carries and a codex.rate_limits frame. Its
// Layer keeps the sign-in mark itself, and an answer it is shown comes out of
// observed for its account.
import { Clock, Effect, Fiber, Layer, Option, Queue, Result, Schema, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { PoolId } from "../account-pool.ts"
import * as MemoryLogins from "../memory/logins.ts"
import type { Connection } from "../opencode/logins.ts"
import type { ClaimAnswer, QuotaReading, UsageRead } from "../quota.ts"
import { unreadAnswer, UsageUnread } from "../quota.ts"
import { AccountId, Answer, type Provider, type WindowKey, windowKey } from "../provider/domain.ts"
import { observeLaws, type ObserveProbe, type ProbeWindow, providerLaws, type RefusingProbe, signInLaws, signInLimitLaws, T0 } from "../provider/laws.ts"
import { PoolProvider } from "../provider/service.ts"
import { type PublishedReading, Quota } from "../service.ts"
import * as ChatGPT from "./provider.ts"

const SECRET = "chatgpt-law-secret-0001"
const HOUR = 3_600_000
const A = AccountId.make("law-account-a")

const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A window's length in minutes, by its key: the two the provider declares. */
const minutesOf = (key: WindowKey): Option.Option<number> => {
  if (key === "5h") return Option.some(300)
  if (key === "7d") return Option.some(10_080)
  return Option.none()
}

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

/** Which of the endpoint's slots a window is. */
const slotNameOf = (key: WindowKey): Option.Option<string> => {
  if (key === "5h") return Option.some("primary")
  if (key === "7d") return Option.some("secondary")
  return Option.none()
}

/** A response's headers as a map, for an answer the pool is shown. */
const headersFor = (windows: ReadonlyArray<ProbeWindow>): ReadonlyMap<string, string> =>
  new Map(
    windows.flatMap((window) =>
      Option.match(slotNameOf(window.key), {
        onNone: (): Array<readonly [string, string]> => [],
        onSome: (which): Array<readonly [string, string]> => [
          ["x-codex-" + which + "-used-percent", String(Math.round(window.used * 100))],
          ["x-codex-" + which + "-window-minutes", String(Option.getOrElse(minutesOf(window.key), () => 0))],
          ["x-codex-" + which + "-reset-at", String(window.resetsAt / 1000 - 1)],
        ],
      }),
    ),
  )

/** One probe's published readings, once its Layer is built. */
interface Slot {
  queue?: Queue.Queue<PublishedReading>
}

/** A probe of ChatGPT's Layer over its own stand-in backend. */
interface Probe extends ObserveProbe, RefusingProbe {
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
    carrying: (windows) => {
      const headers = headersFor(windows)
      return Answer.Http({ status: 200, header: (name) => Option.fromUndefinedOr(headers.get(name)), body: Option.none(), model: Option.some("law-model") })
    },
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
observeLaws("ChatGPT (Codex) paced by its client", chatgpt)

describe("ChatGPT's own observer and reset credits", () => {
  const framed = probe()
  it.effect.layer(framed.layer)("a codex.rate_limits frame is observed for the account it went out on", () =>
    PoolProvider.use((provider) =>
      Effect.gen(function* () {
        const seen = yield* Effect.forkChild(Stream.runHead(provider.observed))
        yield* Effect.yieldNow
        const observe = Option.getOrThrow(Option.fromUndefinedOr(provider.observe))
        const text =
          '{"type":"codex.rate_limits","rate_limits":{"primary":{"used_percent":5,"window_minutes":300,"reset_at":1800000000}}}'
        yield* observe({ answer: Answer.Line({ text, model: Option.some("gpt-6.1-sol") }), account: Option.some(A), now: T0 })
        const observed = Option.getOrThrow(yield* Fiber.join(seen))
        expect(observed.account).toBe(A)
        expect(observed.usage.windows.map((window) => [String(windowKey(window)), window.used])).toEqual([["5h", 0.05]])
        expect(printed(observed.usage).includes(framed.secret)).toBe(false)
      })))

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
