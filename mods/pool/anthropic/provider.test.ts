// Claude's Layer keeps the laws every pool provider owes, over a fake backend
// of its own: the pool's logins and quota RPC held in memory, and the usages
// its answers carry. No test reaches a real login.
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { Clock, Effect, Layer, Option, Queue, Result } from "effect"
import { PoolId } from "../account-pool.ts"
import * as MemoryLogins from "../memory/logins.ts"
import * as MemoryQuota from "../memory/quota.ts"
import type { Connection } from "../opencode/logins.ts"
import { AccountId, Answer, NO_RESETS } from "../provider/domain.ts"
import { providerLaws, type ProbeWindow, type RefusingProbe, signInLaws, signInLimitLaws, T0 } from "../provider/laws.ts"
import { PoolProvider } from "../provider/service.ts"
import { spendOf, type StoredMessage } from "../provider/worth.ts"
import type { PublishedReading } from "../service.ts"
import { type QuotaReading, unread, type UsageRead } from "../quota.ts"
import { layer, limitOf, provider } from "./provider.ts"

const SECRET = "claude-secret-0001"

/** What the fake backend holds. Each probe makes one; its Layer reads it as it changes. */
interface World {
  /** The pool's connections, in sign-in order. */
  readonly connections: Array<Connection>
  /** The windows the usage endpoint answers for each login. */
  readonly windows: Map<string, ReadonlyArray<ProbeWindow>>
  /** The logins the backend refuses. */
  readonly out: Set<string>
  /** The logins whose reading answers a limit of kind `signin`. */
  readonly refusing: Set<string>
  /** The endpoint fails every read while it does. */
  failing: boolean
  /** The queue its answers publish readings on. */
  queue: Option.Option<Queue.Queue<PublishedReading>>
}

const readingOf = (windows: ReadonlyArray<ProbeWindow>, at: number, refusing = false): QuotaReading => ({
  at,
  windows: windows.map((window) => ({ name: window.key, utilization: window.used, resetAt: window.resetsAt })),
  ...Option.match(Option.liftPredicate(refusing, Boolean), { onNone: () => ({}), onSome: () => ({ refusal: { kind: "signin" as const } }) }),
})

const http = (status: number, headers: Readonly<Record<string, string>>, model = "law-model") =>
  Answer.Http({
    status,
    header: (name) => Option.fromUndefinedOr(new Map(Object.entries(headers)).get(name.toLowerCase())),
    body: Option.some(`{"error":"limited","token":"${SECRET}"}`),
    model: Option.some(model),
  })

const probeOf = (): RefusingProbe => {
  const pool = PoolId.make(provider.integrations[0])
  const world: World = { connections: [], windows: new Map(), out: new Set(), refusing: new Set(), failing: false, queue: Option.none() }
  const integration: MemoryLogins.Integration = { connections: new Map([[pool, world.connections]]), marks: [] }
  const usage = (_: PoolId, credentialID: string): Effect.Effect<UsageRead> =>
    Effect.map(Clock.currentTimeMillis, (now): UsageRead => {
      if (world.failing) return unread("network")
      if (world.out.has(credentialID)) return unread("signed-out")
      return Option.match(Option.fromUndefinedOr(world.windows.get(credentialID)), {
        onNone: () => unread("signed-out"),
        onSome: (windows) => Result.succeed(readingOf(windows, now, world.refusing.has(credentialID))),
      })
    })
  return {
    layer: Layer.unwrap(
      Effect.map(Queue.unbounded<PublishedReading>(), (made) => {
        world.queue = Option.some(made)
        return layer.pipe(
          Layer.provide(Layer.mergeAll(MemoryLogins.layer(integration), MemoryQuota.layer(new Map(), new Map([[pool, made]]), () => NO_RESETS, usage))),
        )
      }),
    ),
    secret: SECRET,
    signIn: (account, windows) =>
      Effect.sync(() => {
        if (!world.windows.has(account)) world.connections.push({ type: "credential", method: "oauth", id: account, label: `${account}@example.test` })
        world.windows.set(account, windows)
        world.out.delete(account)
        world.refusing.delete(account)
      }),
    signOut: (account) =>
      Effect.sync(() => {
        world.out.add(account)
      }),
    refuses: (account) =>
      Effect.sync(() => {
        world.refusing.add(account)
      }),
    accepts: (account) =>
      Effect.sync(() => {
        world.refusing.delete(account)
      }),
    fail: Effect.sync(() => {
      world.failing = true
    }),
    mend: Effect.sync(() => {
      world.failing = false
    }),
    carry: (account, windows) =>
      Effect.flatMap(
        Effect.sync(() => Option.getOrThrow(world.queue)),
        (made) => Queue.offer(made, { credentialID: account, reading: readingOf(windows, T0) }),
      ),
    limited: (until) =>
      http(429, {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-5h-utilization": "1",
        "anthropic-ratelimit-unified-5h-reset": String(until / 1000),
      }),
    ordinary: http(200, {}),
  }
}

const NAME = "Claude, placed by its pool"

providerLaws(NAME, probeOf)
signInLaws(NAME, probeOf)
signInLimitLaws(NAME, probeOf)

/** The reader the laws above run through the Layer, pinned on its own answers: a 401 is the sign-in, a 429 its window. */
describe("limitOf", () => {
  const header = (headers: Readonly<Record<string, string>>) => (name: string) => Option.fromUndefinedOr(new Map(Object.entries(headers)).get(name))
  const refused = { status: 429, header: header({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "seven_day", "anthropic-ratelimit-unified-7d-reset": "1800000000" }), body: Option.none(), model: Option.some("claude-opus-5-5") }
  test("a 401 holds the login, a refused window its end, and an ordinary answer nothing", () => {
    expect(Option.map(limitOf(Answer.Http({ ...refused, status: 401 }), 0), (limit) => [limit.kind, limit.scope])).toEqual(Option.some(["unauthorized", "account"]))
    expect(Option.flatMap(limitOf(Answer.Http(refused), 0), (limit) => Option.fromUndefinedOr(limit.until))).toEqual(Option.some(1_800_000_000_000))
    expect(limitOf(Answer.Http({ ...refused, status: 200 }), 0)).toEqual(Option.none())
    expect(limitOf(Answer.Line({ text: "limited", model: Option.some("law-model") }), 0)).toEqual(Option.none())
  })
  test("a 429 its account's status does not explain holds the model alone for its retry-after", () => {
    const model = limitOf(Answer.Http({ ...refused, header: header({ "retry-after": "20" }) }), 1_000)
    expect(Option.map(model, (limit) => [limit.kind, limit.scope, limit.model, limit.until])).toEqual(Option.some(["rate-limit", "model", "claude-opus-5-5", 21_000]))
  })
})

describe("accountOf", () => {
  const message: StoredMessage = {
    id: "msg-anth-1",
    at: T0,
    integration: "anthropic",
    model: "claude-opus-5-5",
    tokens: { input: 100, cacheWrite: 20, cacheRead: 200, output: 60 },
    login: Option.some("cred-a"),
  }

  it.effect.layer(probeOf().layer)("names the message's login when recorded, and nobody when absent or blank", () =>
    Effect.gen(function* () {
      const service = yield* PoolProvider
      const accountOf = Option.getOrThrow(Option.fromUndefinedOr(service.accountOf))
      expect(accountOf(message)).toEqual(Option.some(AccountId.make("cred-a")))
      expect(accountOf({ ...message, login: Option.none() })).toEqual(Option.none())
      expect(accountOf({ ...message, login: Option.some("") })).toEqual(Option.none())
      expect(spendOf([service.provider], service.provider, accountOf, message)).toEqual(
        Option.some({
          id: "msg-anth-1",
          provider: service.provider.id,
          account: AccountId.make("cred-a"),
          family: "Opus",
          at: T0,
          tokens: { input: 100, cacheWrite: 20, cacheRead: 200, output: 60 },
        }),
      )
      expect(spendOf([service.provider], service.provider, accountOf, { ...message, login: Option.none() })).toEqual(Option.none())
    }),
  )
})
