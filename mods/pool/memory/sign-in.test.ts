// The sign-in carry over the pool's own model: the pool reads a login's usage
// on memory layers, and OpenCode's sign-in status (opencode/sign-in-status.ts)
// over the memory integration shows the host what those reads say: by the
// carry laws through the sweep, and at each other site a usage read can come
// back unread (the recovery read, the first measure, a claim's settle).
// Nothing here reaches a provider.
import { describe, expect } from "bun:test"
import { Clock, Context, Effect, Layer, Match, Option, Result, type Schema, type Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { heldMessage, PoolId } from "../account-pool.ts"
import { CACHE_LIFE_MS } from "../accounts.ts"
import * as Model from "../model.ts"
import { requestHeldMessage } from "../pace.ts"
import { type QuotaReading, unread, type UsageRead } from "../quota.ts"
import { CARRY_ACCOUNT, type CarryProbe, type Said, signInCarryLaws } from "../provider/laws.ts"
import * as FleetTest from "./fleet.ts"
import * as LedgerTest from "./ledger.ts"
import * as LoginsTest from "./logins.ts"
import * as OwnerTest from "./owner.ts"
import * as PeersTest from "./peers.ts"
import * as QuotaTest from "./quota.ts"
import * as ResetsTest from "./resets.ts"

const ANTHROPIC = PoolId.make("anthropic")
const OPENAI = PoolId.make("openai")
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** A reading of quiet windows at `at`, refused for a sign-in when `signin`. */
const readingAt = (at: number, signin: boolean): QuotaReading => ({
  at,
  windows: [{ name: "5h", utilization: 0.1, resetAt: at + HOUR }, { name: "7d", utilization: 0.1, resetAt: at + 72 * HOUR }],
  ...Option.match(Option.liftPredicate(signin, (yes) => yes), { onNone: () => ({}), onSome: () => ({ refusal: { kind: "signin" as const, until: at + HOUR } }) }),
})

/** What the login's usage read answers for each say, read at `at`. */
const readOf = (said: Said, at: number): UsageRead =>
  Option.getOrElse(
    Option.map(Option.liftPredicate(said, (each) => each === "signed-out" || each === "unreadable"), (each) => unread(Option.getOrElse(Option.map(Option.liftPredicate(each, (one) => one === "signed-out"), () => "signed-out" as const), () => "network" as const))),
    () => Result.succeed(readingAt(at, said === "signin")),
  )

/** The logins the host shows as needing a sign-in now, by the status writes it took. */
const shownOf = (integration: LoginsTest.Integration) =>
  [...new Set(integration.marks.map((mark) => mark.credentialID))].filter((id) => Option.exists(Option.fromUndefinedOr(integration.marks.findLast((mark) => mark.credentialID === id)), (mark) => mark.needed))

/** The pool on memory layers: `logins` of each pool, every usage read answered by `usage`, the ledger holding `stored`, each claim answered by `answer`. */
const world = (
  config: Model.Config,
  logins: ReadonlyMap<PoolId, ReadonlyArray<string>>,
  usage: (pool: PoolId, credentialID: string) => Effect.Effect<UsageRead>,
  options: { readonly stored?: Map<string, Schema.Json>; readonly readings?: Map<PoolId, Map<string, QuotaReading>>; readonly answer?: QuotaTest.MemoryClaim } = {},
) => {
  const integration: LoginsTest.Integration = {
    connections: new Map([...logins].map(([pool, ids]) => [pool, ids.map((id) => ({ type: "credential", method: "oauth", id, label: id }))])),
    marks: [],
  }
  const externals = Layer.mergeAll(
    LoginsTest.layer(integration),
    QuotaTest.layer(Option.getOrElse(Option.fromUndefinedOr(options.readings), () => new Map([...logins.keys()].map((pool) => [pool, new Map()]))), new Map(), options.answer, usage),
    LedgerTest.layer(Option.getOrElse(Option.fromUndefinedOr(options.stored), () => new Map())),
    PeersTest.layer(new Map()),
    FleetTest.layer(),
    ResetsTest.layer(new Map()),
    OwnerTest.layer(OwnerTest.empty()),
  )
  const pool = Effect.map(Layer.build(Model.layer(config).pipe(Layer.provide(externals))), (services) => Context.get(services, Model.Pool))
  return { integration, pool }
}

const pooled = (): Effect.Effect<CarryProbe, never, Scope.Scope> =>
  Effect.gen(function* () {
    const next = { read: readOf("ordinary", 0) }
    const made = world({ providers: { anthropic: ANTHROPIC }, cacheLifeMs: CACHE_LIFE_MS }, new Map([[ANTHROPIC, [CARRY_ACCOUNT]]]), () => Effect.sync(() => next.read))
    const pool = yield* made.pool
    return {
      takes: (said, at) =>
        Effect.gen(function* () {
          // A read that came back unread is told at the clock's time: the clock is at the read's.
          if ((yield* Clock.currentTimeMillis) < at) yield* TestClock.setTime(at)
          next.read = readOf(said, at)
          yield* pool.sweep
        }),
      shown: Effect.sync(() => shownOf(made.integration)),
      writes: Effect.sync(() => made.integration.marks.length),
    }
  })

signInCarryLaws("the pool's own model over the memory integration", pooled)

describe("a usage read that comes back unread because the login is signed out is shown on the host", () => {
  const signedOut = () => Effect.succeed(unread("signed-out"))

  it.scoped("at the recovery read of a sign-in hold that fell due", () =>
    Effect.gen(function* () {
      const made = world({ providers: { anthropic: ANTHROPIC }, cacheLifeMs: CACHE_LIFE_MS }, new Map([[ANTHROPIC, ["cred-a"]]]), signedOut, {
        stored: new Map<string, Schema.Json>([["anthropic/hold/cred-a", { kind: "signin", at: 0, until: 0 }]]),
      })
      const pool = yield* made.pool
      yield* TestClock.adjust(1)
      yield* Effect.exit(pool.admitActive({ providerID: "anthropic", sessionID: "ses_due", kind: "primary", model: "claude-haiku-4-5" }, "cred-a", "send"))
      expect(made.integration.marks).toEqual([{ pool: ANTHROPIC, credentialID: "cred-a", needed: true }])
    }))

  it.scoped("at the first measure of a paced login", () =>
    Effect.gen(function* () {
      const made = world({ providers: {}, paced: { openai: OPENAI }, cacheLifeMs: CACHE_LIFE_MS }, new Map([[OPENAI, ["codex-a"]]]), signedOut)
      const pool = yield* made.pool
      yield* Effect.exit(pool.admitActive({ providerID: "openai", sessionID: "ses_first", kind: "primary", model: "gpt-5" }, "codex-a", "send"))
      expect(made.integration.marks).toEqual([{ pool: OPENAI, credentialID: "codex-a", needed: true }])
    }))

  it.scoped("at the read that settles a reset claim", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const credits = [{ id: "credit-soon", count: 1, usable: true, expiresAt: now + 2 * DAY }]
      const spent: QuotaReading = {
        at: now,
        windows: [{ name: "5h", utilization: 1, resetAt: now + 2 * HOUR }, { name: "7d", utilization: 1, resetAt: now + 3 * DAY }],
        resets: { available: 1, credits },
      }
      const readings = new Map([[OPENAI, new Map([["codex-a", spent]])]])
      const claimed = { done: false }
      const made = world(
        { providers: {}, paced: { openai: OPENAI }, cacheLifeMs: CACHE_LIFE_MS, resets: { openai: "codex" } },
        new Map([[OPENAI, ["codex-a"]]]),
        // Read whole until the claim went through; signed out after it.
        (pool, credentialID) => Effect.sync(() => Option.match(Option.liftPredicate(claimed.done, (done) => done), {
          onNone: () => Option.match(Option.flatMap(Option.fromUndefinedOr(readings.get(pool)), (known) => Option.fromUndefinedOr(known.get(credentialID))), { onNone: () => unread("unknown"), onSome: (reading): UsageRead => Result.succeed(reading) }),
          onSome: () => unread("signed-out"),
        })),
        { readings, answer: () => {
          claimed.done = true
          return { outcome: "reset" }
        } },
      )
      const pool = yield* made.pool
      yield* Effect.forEach([1, 2, 3], (n) => pool.stepStarted(`ses_busy_${n}`, "openai"), { discard: true })
      expect((yield* pool.pace("openai", "gpt-5", "ses_root")).ok).toBe(false)
      yield* Effect.yieldNow
      yield* pool.reviewResets
      expect([claimed.done, made.integration.marks]).toEqual([true, [{ pool: OPENAI, credentialID: "codex-a", needed: true }]])
    }))
})

describe("a dead sign-in's held letter names how to renew it, never a login", () => {
  // Every placed provider shares these letters (the pool's core names no provider): one placed by its own data
  // (anthropic) and one only paced and placed by the pool (opencode-go), every login held for a sign-in.
  const GO = PoolId.make("opencode-go")
  const LOGINS = ["cred-a-7f3e", "cred-b-91c0"]
  const cases = [
    { name: "anthropic", pool: ANTHROPIC, config: { providers: { anthropic: ANTHROPIC }, cacheLifeMs: CACHE_LIFE_MS } },
    { name: "opencode-go", pool: GO, config: { providers: {}, paced: { "opencode-go": GO }, placedPaced: { "opencode-go": GO }, cacheLifeMs: CACHE_LIFE_MS } },
  ] as const
  for (const each of cases)
    it.scoped(`${each.name}: the letter of a start held for a sign-in names no credential id`, () =>
      Effect.gen(function* () {
        const stored = new Map<string, Schema.Json>(LOGINS.map((id) => [`${each.pool}/hold/${id}`, { kind: "signin", at: 0, until: 0 }]))
        const made = world(each.config, new Map([[each.pool, LOGINS]]), () => Clock.currentTimeMillis.pipe(Effect.map((at) => Result.succeed(readingAt(at, true)))), { stored })
        const pool = yield* made.pool
        yield* TestClock.adjust(1)
        const held = yield* Effect.flip(pool.place({ providerID: each.name, sessionID: "ses_dead", kind: "primary", model: "law-model" }))
        const letter = Match.valueTags(held, { AccountsHeld: heldMessage, RequestHeld: requestHeldMessage, ModelUnavailable: (unavailable) => unavailable.model })
        expect(letter).toContain("sign-in")
        expect(LOGINS.filter((id) => letter.includes(id))).toEqual([])
      }))
})
