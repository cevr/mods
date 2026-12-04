// OpenCode Go keeps the laws every provider's Layer owes: its three meters
// (the `5h`, `7d` and `1mo` windows), a key, no resets. Its backend here is a
// pool of in-memory logins and quota readings, the shapes the host serves it;
// no test reaches the usage endpoint.
import { expect } from "bun:test"
import { describe, it } from "effect-bun-test"
import { Clock, Effect, Layer, Match, Option, Queue, Result, Stream } from "effect"
import { PoolId } from "../account-pool.ts"
import * as MemoryLogins from "../memory/logins.ts"
import type { Connection } from "../opencode/logins.ts"
import { type UnreadCause, type UsageRead, UsageUnread as Unread } from "../quota.ts"
import { Quota, type PublishedReading } from "../service.ts"
import { quotaWindowOf } from "../provider/adapt.ts"
import { PROVIDERS } from "../provider/catalog.ts"
import { type AccountId, AccountId as Id, Answer, familyOf, keyOf, MONTH, priceOf, recordsOf, reported, rolling, type Window, windowOfKey } from "../provider/domain.ts"
import { T0, type ProbeWindow, type RefusingProbe, providerLaws, signInLaws, signInLimitLaws } from "../provider/laws.ts"
import * as MemorySpends from "../provider/memory/spend-store.ts"
import * as MemoryUsage from "../provider/memory/usage-store.ts"
import { PoolProvider, SpendStore, UsageStore, Worth } from "../provider/service.ts"
import { spendOf, type StoredMessage } from "../provider/worth.ts"
import * as WorthLayer from "../provider/worth-layer.ts"
import * as Go from "./provider.ts"

/** The key a backend holds for every account it signs in: no answer may hold it. */
const SECRET = "go-key-secret-0001"

/** One signed-in key as the fake backend keeps it. */
interface Login {
  readonly key: string
  readonly windows: ReadonlyArray<Window>
  readonly refused: boolean
  readonly refusing: boolean
}

/** What the fake backend holds. A probe changes it between calls. */
interface World {
  /** The host's connections, in sign-in order. */
  readonly connections: Array<Connection>
  /** The signed-in keys, in sign-in order. */
  readonly accounts: Map<AccountId, Login>
  /** The backend's failure, while it has one. */
  failing: Option.Option<UnreadCause>
  /** The readings the quota publishes as they come (what the pool observes unasked). */
  readonly carried: Queue.Queue<PublishedReading>
}

const world: Effect.Effect<World> = Effect.map(Queue.unbounded<PublishedReading>(), (carried) => ({
  connections: [],
  accounts: new Map(),
  failing: Option.none(),
  carried,
}))

/** The backend's read of one key: its three meters, its refusal, or its failure. */
const read = (held: World, credentialID: string): Effect.Effect<UsageRead> =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis
    const login = Option.fromUndefinedOr(held.accounts.get(Id.make(credentialID)))
    if (Option.isNone(login) || login.value.refused) return Result.fail(Unread.make({ cause: "signed-out" }))
    if (Option.isSome(held.failing)) return Result.fail(Unread.make({ cause: held.failing.value }))
    return Result.succeed({
      at,
      windows: login.value.windows.map(quotaWindowOf),
      ...Option.match(Option.liftPredicate(login.value, (each) => each.refusing), {
        onNone: () => ({}),
        onSome: () => ({ refusal: { kind: "signin" as const } }),
      }),
    })
  })

/** The pool's quota as the backend answers it: the key's usage, its published readings, no reset to claim. */
const quota = (held: World) =>
  Layer.succeed(
    Quota,
    Quota.of({
      reading: (_pool, credentialID) => Effect.map(read(held, credentialID), Result.getOrUndefined),
      usage: (_pool, credentialID) => read(held, credentialID),
      readings: () => Stream.fromQueue(held.carried),
      claim: () => Effect.succeed({ outcome: "failed", message: "OpenCode Go has no resets to claim" }),
    }),
  )

/** A probing window as the pool's window; a key no span has is dropped. */
const windowOf = (window: ProbeWindow): ReadonlyArray<Window> =>
  Option.toArray(
    Option.map(windowOfKey(window.key), (found) => ({
      span: found.span,
      ...Option.match(found.model, { onNone: () => ({}), onSome: (model) => ({ model }) }),
      used: window.used,
      resetsAt: window.resetsAt,
    })),
  )

/** The world of one probe, once its Layer is built. */
interface Slot {
  held: Option.Option<World>
}

const probe = (): RefusingProbe => {
  const pool = PoolId.make(Go.provider.integrations[0])
  const slot: Slot = { held: Option.none() }
  const held = Effect.sync(() => Option.getOrThrow(slot.held))
  return {
    layer: Layer.unwrap(
      Effect.map(world, (made) => {
        slot.held = Option.some(made)
        const integration: MemoryLogins.Integration = { connections: new Map([[pool, made.connections]]), marks: [] }
        return Layer.provide(Go.layer, Layer.merge(MemoryLogins.layer(integration, () => [], () => "key"), quota(made)))
      }),
    ),
    secret: SECRET,
    signIn: (account, windows) =>
      Effect.map(held, (backend) => {
        if (!backend.accounts.has(account)) backend.connections.push({ type: "credential", method: "key", id: account })
        backend.accounts.set(account, { key: SECRET, windows: windows.flatMap(windowOf), refused: false, refusing: false })
      }),
    signOut: (account) =>
      Effect.flatMap(held, (backend) =>
        Option.match(Option.fromUndefinedOr(backend.accounts.get(account)), {
          onNone: () => Effect.void,
          onSome: (known) => Effect.sync(() => void backend.accounts.set(account, { ...known, refused: true })),
        }),
      ),
    refuses: (account) =>
      Effect.flatMap(held, (backend) =>
        Option.match(Option.fromUndefinedOr(backend.accounts.get(account)), {
          onNone: () => Effect.void,
          onSome: (known) => Effect.sync(() => void backend.accounts.set(account, { ...known, refusing: true })),
        }),
      ),
    accepts: (account) =>
      Effect.flatMap(held, (backend) =>
        Option.match(Option.fromUndefinedOr(backend.accounts.get(account)), {
          onNone: () => Effect.void,
          onSome: (known) => Effect.sync(() => void backend.accounts.set(account, { ...known, refusing: false })),
        }),
      ),
    fail: Effect.map(held, (backend) => void (backend.failing = Option.some("network"))),
    mend: Effect.map(held, (backend) => void (backend.failing = Option.none())),
    carry: (account, windows) =>
      Effect.flatMap(held, (backend) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) =>
          Queue.offer(backend.carried, { credentialID: String(account), reading: { at, windows: windows.flatMap(windowOf).map(quotaWindowOf) } }),
        ),
      ),
    // A 429 naming its end in `retry-after` seconds, as the key's own endpoint would.
    limited: (until) =>
      Answer.Http({
        status: 429,
        header: (name) => Option.map(Option.liftPredicate(name, (asked) => asked === "retry-after"), () => String((until - T0) / 1000)),
        body: Option.some(`limited; bearer ${SECRET}`),
        model: Option.some("law-model"),
      }),
    ordinary: Answer.Http({ status: 200, header: () => Option.none(), body: Option.some("{}"), model: Option.some("law-model") }),
  }
}

const go = (): RefusingProbe => probe()

providerLaws("OpenCode Go, placed by its client, a key, no resets", go)
signInLaws("OpenCode Go, placed by its client, a key, no resets", go)
signInLimitLaws("OpenCode Go, placed by its client, a key, no resets", go)

const HOUR = 3_600_000
const MINUTE = 60_000
const DAY = 24 * HOUR
const worthLayer = Layer.provideMerge(WorthLayer.layer(PROVIDERS), Layer.merge(MemoryUsage.layer(MemoryUsage.empty()), MemorySpends.layer(MemorySpends.empty())))

describe("OpenCode Go models, accountOf, and worth standing", () => {
  it.effect.layer(worthLayer)("tokens since the last meter read move its standing across all three windows, with cacheWrite zeroed", () =>
    Effect.gen(function* () {
      const account = Id.make("cred_go")
      const five = keyOf(rolling(300))
      const week = keyOf(rolling(10_080))
      const month = keyOf(MONTH)
      const step = { input: 100, cacheWrite: 500, cacheRead: 400, output: 10 }

      expect(familyOf(PROVIDERS, "deepseek-v4.1-flash")).toBe("deepseek")
      expect(familyOf(PROVIDERS, "glm-5.3")).toBe("glm")
      expect(Option.isSome(priceOf(PROVIDERS, "deepseek-v4.1-flash"))).toBe(true)
      expect(reported(Go.provider, step)).toEqual({ input: 100, cacheWrite: 0, cacheRead: 400, output: 10 })

      const usage = yield* UsageStore
      const spends = yield* SpendStore
      const worth = yield* Worth

      // Seed 12 intervals with varying mixes so Worth learns rates for 5h, 7d and 1mo.
      let u5 = 0
      let u7 = 0
      let um = 0
      for (let i = 0; i < 12; i += 1) {
        const at = T0 + i * HOUR
        yield* usage.record(recordsOf(Go.provider.id, account, {
          at,
          windows: [
            { span: rolling(300), used: u5 / 100, resetsAt: T0 + 100 * HOUR },
            { span: rolling(10_080), used: u7 / 100, resetsAt: T0 + 7 * DAY },
            { span: MONTH, used: um / 100, resetsAt: T0 + 30 * DAY },
          ],
        }))
        const inp = (1 + (i % 4)) * 1_000_000
        const cr = (2 + ((i * 3) % 5)) * 1_000_000
        const out = (1 + ((i * 2) % 3)) * 500_000
        const pts5 = 2 * (inp / 1e6) + 0.04 * (cr / 1e6) + 8 * (out / 1e6)
        u5 += pts5
        u7 += 0.25 * pts5
        um += 0.1 * pts5
        if (i < 11) {
          yield* spends.record([{
            id: `go-seed-${i}`,
            provider: Go.provider.id,
            account,
            family: familyOf(PROVIDERS, "deepseek-v4.1-flash"),
            at: at + 30 * MINUTE,
            tokens: reported(Go.provider, { input: inp, cacheWrite: 500_000, cacheRead: cr, output: out }),
          }])
        }
      }

      const lastAt = T0 + 12 * HOUR
      yield* usage.record(recordsOf(Go.provider.id, account, {
        at: lastAt,
        windows: [
          { span: rolling(300), used: 0.1, resetsAt: T0 + 100 * HOUR },
          { span: rolling(10_080), used: 0.2, resetsAt: T0 + 7 * DAY },
          { span: MONTH, used: 0.3, resetsAt: T0 + 30 * DAY },
        ],
      }))
      yield* spends.record([{
        id: "go-after-read",
        provider: Go.provider.id,
        account,
        family: familyOf(PROVIDERS, "deepseek-v4.1-flash"),
        at: lastAt + MINUTE,
        tokens: reported(Go.provider, { input: 5_000_000, cacheWrite: 1_000_000, cacheRead: 0, output: 1_000_000 }),
      }])

      const now = lastAt + 2 * MINUTE
      const stands = yield* Effect.forEach([five, week, month], (window) => worth.standing({ provider: Go.provider.id, account, window }, now))
      expect(stands.map((each) => each._tag)).toEqual(["Paced", "Paced", "Paced"])
      const paced = stands.flatMap((each) => Match.valueTags(each, { Paced: (state) => [state], Held: () => [] }))
      expect(paced[0].used).toBeGreaterThan(10)
      expect(paced[1].used).toBeGreaterThan(20)
      expect(paced[2].used).toBeGreaterThan(30)
      expect(paced.every((each) => each.low <= each.used && each.used <= each.high && each.tokens === 6_000_000)).toBe(true)

      // A newer meter reading replaces the estimate: only spends after it count.
      const nextAt = lastAt + 3 * MINUTE
      yield* usage.record(recordsOf(Go.provider.id, account, {
        at: nextAt,
        windows: [
          { span: rolling(300), used: 0.28, resetsAt: T0 + 100 * HOUR },
          { span: rolling(10_080), used: 0.25, resetsAt: T0 + 7 * DAY },
          { span: MONTH, used: 0.32, resetsAt: T0 + 30 * DAY },
        ],
      }))
      const replaced = yield* Effect.forEach([five, week, month], (window) => worth.standing({ provider: Go.provider.id, account, window }, nextAt + 10_000))
      expect(replaced.map((each) => Match.valueTags(each, { Paced: (state) => [Math.round(state.used), state.tokens], Held: () => [] }))).toEqual([
        [28, 0],
        [25, 0],
        [32, 0],
      ])
    }),
  )

  it.effect.layer(probe().layer)("accountOf attributes stored messages with a recorded login and leaves unattributed messages as nobody's", () =>
    Effect.gen(function* () {
      const provider = yield* PoolProvider
      const accountOf = Option.getOrThrow(Option.fromUndefinedOr(provider.accountOf))
      const base: StoredMessage = {
        id: "msg-go-1",
        at: T0,
        integration: "opencode-go",
        model: "deepseek-v4.1-flash",
        tokens: { input: 100, cacheWrite: 500, cacheRead: 400, output: 10 },
        login: Option.some("cred_go"),
      }
      expect(accountOf(base)).toEqual(Option.some(Id.make("cred_go")))
      expect(accountOf({ ...base, login: Option.none() })).toEqual(Option.none())
      expect(accountOf({ ...base, login: Option.some("") })).toEqual(Option.none())
      expect(spendOf(PROVIDERS, provider.provider, accountOf, base)).toEqual(
        Option.some({
          id: "msg-go-1",
          provider: Go.provider.id,
          account: Id.make("cred_go"),
          family: "deepseek",
          at: T0,
          tokens: { input: 100, cacheWrite: 0, cacheRead: 400, output: 10 },
        }),
      )
      expect(spendOf(PROVIDERS, provider.provider, accountOf, { ...base, login: Option.none() })).toEqual(Option.none())
    }),
  )
})
