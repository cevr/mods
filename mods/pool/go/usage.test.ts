// The OpenCode Go quota source: the usage endpoint's three meters read as the pool's 5h, 7d and 1mo windows, a
// limited meter refuses the key until its reset, one read in flight answers every caller, a held reading answers for
// a minute, and the key reaches nothing but the request's bearer.
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Logger, Stream } from "effect"
import { TestClock } from "effect/testing"
import { answer, make as fakeGo, meter, USAGE_PATH } from "../../../tests/fake-go.ts"
import { fromUsage, make } from "./usage.ts"

const now = Date.parse("2026-11-20T10:00:00Z")
const HOUR = 3_600_000
const rolling = now + 3 * HOUR
const weekly = Date.parse("2026-11-23T00:00:00Z")
const monthly = Date.parse("2026-12-01T00:00:00Z")
const KEY = "fake-go-key-0001"

describe("OpenCode Go usage readings", () => {
  test("the docs' answer reads as the 5h, 7d and 1mo windows, a rate-limited meter refusing the key until its reset", () => {
    // The example of https://opencode.ai/docs/go/#usage, verbatim.
    const docs = { usage: {
      rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
      weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-23T00:00:00.000Z" },
      monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
    } }
    expect(fromUsage(docs, now)).toEqual({
      at: now, status: "rejected", usage: { at: now, samples: 1 },
      windows: [
        { name: "5h", utilization: 0.3, resetAt: Date.parse("2026-11-21T15:00:00.000Z") },
        { name: "7d", utilization: 1, resetAt: weekly },
        { name: "1mo", utilization: 0.5, resetAt: monthly },
      ],
      refusal: { kind: "usage-limit", until: weekly },
    })
  })

  test("a rate-limited status under 100% still limits; the latest limited reset is the refusal's end; nothing else is an answer", () => {
    const body = answer({ rolling: { status: "rate-limited", percent: 97, resetsAt: rolling }, weekly: meter(40, weekly), monthly: meter(100, monthly) })
    expect(fromUsage(body, now)).toMatchObject({ status: "rejected", refusal: { kind: "usage-limit", until: monthly } })
    expect(fromUsage(body, now)?.windows[0]).toEqual({ name: "5h", utilization: 1, resetAt: rolling })
    expect(fromUsage(answer({ rolling: meter(10, rolling), weekly: meter(20, weekly), monthly: meter(30, monthly) }), now)).toMatchObject({ status: "allowed" })
    expect(fromUsage({}, now)).toBeUndefined()
    expect(fromUsage({ usage: {} }, now)).toBeUndefined()
    expect(fromUsage({ usage: { rolling: { status: "ok" } } }, now)).toBeUndefined()
  })
})

describe("the OpenCode Go quota source", () => {
  const world = () => {
    const fake = fakeGo()
    fake.accounts.set(KEY, { rolling: meter(20, rolling), weekly: meter(30, weekly), monthly: meter(40, monthly) })
    const logs: Array<string> = []
    const source = (key: string | null = KEY) => make({
      login: (credentialID) => Effect.succeed(credentialID === "cred_go" && key !== null ? { key } : undefined),
      url: `http://go.fake${USAGE_PATH}`,
      fetch: async (url, init) => fake.handle(new Request(url, init), now),
      host: "scratch-host",
    })
    const logger = Logger.make<unknown, void>(({ message }) => void logs.push(JSON.stringify(message)))
    return { fake, logs, source, logger }
  }

  test("a hundred concurrent asks make one read, a held reading answers for a minute, and the key reaches no output", async () => {
    const { fake, logs, source, logger } = world()
    const outputs = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const go = yield* source()
      const published = yield* go.rpc.published.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const answers = yield* Effect.all(Array.from({ length: 100 }, () => go.rpc.reading({ credentialID: "cred_go" })), { concurrency: "unbounded" })
      expect(fake.reads).toHaveLength(1)
      expect(answers.every((each) => each.reading?.windows.length === 3)).toBe(true)
      yield* go.rpc.reading({ credentialID: "cred_go" })
      expect(fake.reads).toHaveLength(1)
      // A forced read is one read too, however many ask at once.
      yield* Effect.all(Array.from({ length: 20 }, () => go.rpc.usage({ credentialID: "cred_go" })), { concurrency: "unbounded" })
      expect(fake.reads).toHaveLength(2)
      const claimed = yield* go.rpc.claim({ credentialID: "cred_go", creditID: "x", requestID: "y" })
      expect(claimed.outcome).toBe("failed")
      return [answers, claimed, [...(yield* Fiber.join(published))]]
    }).pipe(Effect.provide(Logger.layer([logger])))))
    expect(JSON.stringify(outputs)).not.toContain(KEY)
    expect(logs.join("\n")).not.toContain(KEY)
  })

  test("a refused key holds the login for a new key, is not sent again, and its log names no key", async () => {
    const { fake, logs, source, logger } = world()
    const outputs = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const go = yield* source("fake-go-key-revoked")
      const first = yield* go.rpc.usage({ credentialID: "cred_go" })
      expect(first).toEqual({ unread: { cause: "signed-out", httpStatus: 401 } })
      const again = yield* go.rpc.usage({ credentialID: "cred_go" })
      expect(again).toEqual({ unread: { cause: "signed-out" } })
      const held = yield* go.rpc.reading({ credentialID: "cred_go" })
      expect(held.reading?.refusal?.kind).toBe("signin")
      expect(yield* (yield* source(null)).rpc.usage({ credentialID: "cred_go" })).toEqual({ unread: { cause: "signed-out" } })
      return [first, again, held]
    }).pipe(Effect.provide(Logger.layer([logger])))))
    expect(fake.reads).toHaveLength(0)
    expect(logs.some((line) => line.includes("the OpenCode Go sign-in on scratch-host must be renewed"))).toBe(true)
    expect(JSON.stringify(outputs) + logs.join("\n")).not.toContain("fake-go-key-revoked")
  })

  test("a held reading older than a minute is read again", async () => {
    const { fake, source } = world()
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const go = yield* source()
      yield* go.rpc.reading({ credentialID: "cred_go" })
      yield* TestClock.adjust("59 seconds")
      yield* go.rpc.reading({ credentialID: "cred_go" })
      expect(fake.reads).toHaveLength(1)
      yield* TestClock.adjust("2 seconds")
      yield* go.rpc.reading({ credentialID: "cred_go" })
      expect(fake.reads).toHaveLength(2)
    }).pipe(Effect.provide(TestClock.layer()))))
  })
})
