// The waiting implementor's hour on the cache plugin's host: a subagent implementor whose turn ends with background
// work pending (heard by keep-warm) has the hour written into its session metadata, which the pool and the auth
// plugin already read (the subagent tool's cacheLifetime lever). One with none pending is left to today's size rule;
// roots and other roles are untouched. Once chosen the hour is held until its cache has expired: a request or ping
// that uses it extends the hold, and no event before then clears it (a switch down rewrites the prefix).
import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { requestCache } from "@dotfiles/opencode-pool/accounts"
import { grownLifetime, LIFETIME_MS, SESSION_LIFETIME_KEY } from "@dotfiles/opencode-pool/lifetimes"
import { marginOf, type Prices, WaitingOn } from "../keep-warm.ts"
import { KeepWarm, layer as keepWarmLayer } from "../keep-warm-model.ts"
import { WarmHost, type WarmSchedule, WarmSchedules } from "../service.ts"
import { hostFrom, waitsFrom } from "./keep-warm.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const FIVE = LIFETIME_MS["5m"]
const T0 = Date.UTC(2026, 11, 9, 15)
const CHILD = "ses_child_1"
const ROOT = "ses_root"

interface Rec {
  parentID?: string
  agent?: string
  model?: { readonly providerID: string; readonly id: string }
  metadata?: Record<string, Schema.Json>
}

const world = (records: Map<string, Rec>) => {
  const storage = new Map<string, Schema.Json>()
  const ctx: Plugin.Context = Object.assign(Object.create(null), {
    storage: {
      get: (key: string) => Effect.sync(() => storage.get(key)),
      set: (key: string, value: Schema.Json) => Effect.sync(() => void storage.set(key, value)),
      remove: (key: string) => Effect.sync(() => void storage.delete(key)),
      scan: ({ prefix }: { readonly prefix: string }) =>
        Effect.sync(() => ({
          entries: [...storage].flatMap(([key, value]) => {
            if (!key.startsWith(prefix)) return []
            return [{ key, value }]
          }),
        })),
    },
    session: {
      get: ({ sessionID }: { readonly sessionID: string }) =>
        Effect.suspend(() =>
          Option.match(Option.fromUndefinedOr(records.get(sessionID)), {
            onNone: () => Effect.fail("no session"),
            onSome: (rec) => Effect.succeed({ id: sessionID, ...rec }),
          }),
        ),
      update: ({ sessionID, metadata }: { readonly sessionID: string; readonly metadata: Record<string, Schema.Json> }) =>
        Effect.sync(() => {
          const rec = Option.fromUndefinedOr(records.get(sessionID))
          if (Option.isSome(rec)) rec.value.metadata = metadata
        }),
    },
  })
  return { ctx, storage, records }
}

const implementor = (): Map<string, Rec> =>
  new Map([
    [CHILD, { parentID: ROOT, agent: "implementor", model: { providerID: "anthropic", id: "claude-opus-5-5" }, metadata: {} }],
    [ROOT, { agent: "orchestrator", model: { providerID: "anthropic", id: "claude-opus-5-5" }, metadata: {} }],
  ])

const ttlOf = (records: Map<string, Rec>, sessionID: string): Option.Option<Schema.Json> =>
  Option.flatMap(Option.fromUndefinedOr(records.get(sessionID)), (rec) =>
    Option.flatMap(Option.fromUndefinedOr(rec.metadata), (metadata) => Option.fromUndefinedOr(metadata[SESSION_LIFETIME_KEY])),
  )

describe("a waiting implementor's session metadata", () => {
  it.effect("a subagent implementor idle with pending work is granted the hour; one with none is left untouched", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const w = world(implementor())
      const waits = yield* waitsFrom(w.ctx)
      waits.idle(CHILD, 1)
      yield* waits.save(CHILD)
      expect(ttlOf(w.records, CHILD)).toEqual(Option.some("1h"))

      const other = world(implementor())
      const waits2 = yield* waitsFrom(other.ctx)
      waits2.finished(CHILD)
      yield* waits2.save(CHILD)
      expect(ttlOf(other.records, CHILD)).toEqual(Option.none())
    }))

  it.effect("roots, other roles and other providers are unchanged", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const w = world(implementor())
      const waits = yield* waitsFrom(w.ctx)
      waits.idle(ROOT, 1)
      yield* waits.save(ROOT)
      expect(ttlOf(w.records, ROOT)).toEqual(Option.none())

      const worker = world(
        new Map([[CHILD, { parentID: ROOT, agent: "worker", model: { providerID: "anthropic", id: "claude-opus-5-5" }, metadata: {} }]]),
      )
      const waitsWorker = yield* waitsFrom(worker.ctx)
      waitsWorker.idle(CHILD, 1)
      yield* waitsWorker.save(CHILD)
      expect(ttlOf(worker.records, CHILD)).toEqual(Option.none())

      const openai = world(
        new Map([[CHILD, { parentID: ROOT, agent: "implementor", model: { providerID: "openai", id: "gpt-5.5" }, metadata: {} }]]),
      )
      const waitsOpenai = yield* waitsFrom(openai.ctx)
      waitsOpenai.idle(CHILD, 1)
      yield* waitsOpenai.save(CHILD)
      expect(ttlOf(openai.records, CHILD)).toEqual(Option.none())
    }))

  it.effect("once chosen the hour is held through the hour and cleared only after its cache expired (clock)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const w = world(implementor())
      const waits = yield* waitsFrom(w.ctx)
      waits.idle(CHILD, 1)
      yield* waits.save(CHILD)
      expect(ttlOf(w.records, CHILD)).toEqual(Option.some("1h"))

      yield* TestClock.adjust(10 * MINUTE)
      waits.finished(CHILD)
      yield* waits.save(CHILD)
      expect(ttlOf(w.records, CHILD)).toEqual(Option.some("1h"))

      yield* TestClock.adjust(50 * MINUTE - 1)
      waits.began(CHILD)
      yield* waits.save(CHILD)
      expect(ttlOf(w.records, CHILD)).toEqual(Option.some("1h"))

      yield* TestClock.adjust(1)
      yield* waits.save(CHILD)
      expect(ttlOf(w.records, CHILD)).toEqual(Option.none())
    }))

  it.effect("a request that uses the hour extends the hold to its cache's expiry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0)
        const w = world(implementor())
        const waits = yield* waitsFrom(w.ctx)
        const host = yield* Layer.build(hostFrom(w.ctx, {}, waits))
        const warm = Context.get(host, WarmHost)
        const cacheUsed = Option.getOrThrow(Option.fromUndefinedOr(warm.cacheUsed))
        waits.idle(CHILD, 1)
        yield* waits.save(CHILD)
        expect(ttlOf(w.records, CHILD)).toEqual(Option.some("1h"))

        yield* TestClock.adjust(30 * MINUTE)
        yield* cacheUsed(CHILD, T0 + 30 * MINUTE, HOUR)

        yield* TestClock.adjust(30 * MINUTE)
        waits.began(CHILD)
        yield* waits.save(CHILD)
        expect(ttlOf(w.records, CHILD)).toEqual(Option.some("1h"))

        yield* TestClock.adjust(30 * MINUTE)
        yield* waits.save(CHILD)
        expect(ttlOf(w.records, CHILD)).toEqual(Option.none())
      }),
    ))
})

describe("the runner tells the host when the cache is used", () => {
  it.effect("a primary request and a keep-warm ping both extend the chosen hour", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(T0)
        const used: Array<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number }> = []
        const schedules = new Map<string, WarmSchedule>()
        const OPUS: Prices = { input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 }
        const host = WarmHost.of({
          waiting: () => Effect.succeed(WaitingOn.cases.Work.make({ count: 1 })),
          parentOf: () => Effect.succeed(Option.none()),
          prices: () => Effect.succeed(Option.some(OPUS)),
          moved: () => Effect.succeed(false),
          ping: () => Effect.succeed(Option.some({ read: 100_000, write: 20, cost: 0.02 })),
          spent: () => Effect.void,
          cacheUsed: (sessionID, at, ttlMs) => Effect.sync(() => void used.push({ sessionID, at, ttlMs })),
        })
        const store = WarmSchedules.of({
          get: (sessionID) => Effect.sync(() => Option.fromUndefinedOr(schedules.get(sessionID))),
          put: (schedule) => Effect.sync(() => void schedules.set(schedule.sessionID, schedule)),
          remove: (sessionID) => Effect.sync(() => void schedules.delete(sessionID)),
          list: Effect.sync(() => [...schedules.values()]),
        })
        const services = yield* Layer.build(keepWarmLayer("test:/scratch").pipe(Layer.provide(Layer.merge(Layer.succeed(WarmSchedules, store), Layer.succeed(WarmHost, host)))))
        const keep = Context.get(services, KeepWarm)
        yield* keep.requested({ sessionID: CHILD, at: T0, ttlMs: HOUR, model: "anthropic/claude-opus-5-5", agent: Option.some("implementor"), login: Option.none() })
        expect(used).toEqual([{ sessionID: CHILD, at: T0, ttlMs: HOUR }])
        yield* keep.stepEnded(CHILD, 100_000)
        yield* keep.ended(CHILD)
        const due = HOUR - marginOf(HOUR)
        yield* TestClock.adjust(due)
        expect(used).toEqual([
          { sessionID: CHILD, at: T0, ttlMs: HOUR },
          { sessionID: CHILD, at: T0 + due, ttlMs: HOUR },
        ])
      }),
    ))
})

describe("property over prompt size and pending work", () => {
  it.effect("pending gets the hour at any size; none keeps today's 80k rule", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0)
      const sizes = [0, 1_000, 55_900, 79_999, 80_000, 150_000, 400_000]
      const grown = grownLifetime("anthropic", "implementor")
      for (const pending of [false, true])
        for (const promptTokens of sizes) {
          const w = world(implementor())
          const waits = yield* waitsFrom(w.ctx)
          if (pending) waits.idle(CHILD, 1)
          else waits.finished(CHILD)
          yield* waits.save(CHILD)
          const chosen = ttlOf(w.records, CHILD)
          let declared = FIVE
          if (Option.exists(chosen, (value) => value === "1h")) declared = HOUR
          const last = { credentialID: "x", at: T0 - 2 * HOUR, lifeMs: FIVE }
          const got = requestCache({ cacheLifeMs: FIVE }, last, declared, T0, grown, Option.some(promptTokens))
          const expected = Option.match(grown, {
            onNone: () => FIVE,
            onSome: (each) => {
              if (pending) return HOUR
              if (promptTokens >= each.atTokens) return HOUR
              return FIVE
            },
          })
          expect([pending, promptTokens, got.lifeMs]).toEqual([pending, promptTokens, expected])
        }
    }))
})
