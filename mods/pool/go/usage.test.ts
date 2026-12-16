// The OpenCode Go quota source: the usage endpoint's three meters read as the pool's 5h, 7d and 1mo windows, a
// limited meter refuses the key until its reset, one read in flight answers every caller, a held reading answers for
// a minute, and the key reaches nothing but the request's bearer.
import { Array as Arr, Clock, Effect, Fiber, Logger, Option, Schema, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { test } from "bun:test"
import { describe, expect, it } from "effect-bun-test"
import { answer, make as fakeGo, meter, USAGE_PATH } from "../../../tests/fake-go.ts"
import { decodeAnswer, fromUsage, type Answer } from "./meters.ts"
import { make, ownMeters, RECHECK_MS, STANDS_MS } from "./usage.ts"

const now = Date.parse("2026-11-20T10:00:00Z")
const HOUR = 3_600_000
const rolling = now + 3 * HOUR
const weekly = Date.parse("2026-11-23T00:00:00Z")
const monthly = Date.parse("2026-12-01T00:00:00Z")
const KEY = "fake-go-key-0001"
/** A value as JSON text, to look for a key in it. */
const printed = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
/** A body as the endpoint sends it. */
type Body = { readonly [key: string]: Schema.Json }
/** A body as the source reads it: decoded as the endpoint's answer, then as a reading at `now`. */
const readingOf = (body: Body) => Option.flatMap(decodeAnswer(printed(body)), (decoded: Answer) => fromUsage(decoded, now))

describe("OpenCode Go usage readings", () => {
  test("the docs' answer reads as the 5h, 7d and 1mo windows, a rate-limited meter refusing the key until its reset", () => {
    // The example of https://opencode.ai/docs/go/#usage, verbatim.
    const docs = { usage: {
      rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
      weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-23T00:00:00.000Z" },
      monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
    } }
    expect(readingOf(docs)).toEqual(Option.some({
      at: now, status: "rejected", usage: { at: now, samples: 1 },
      windows: [
        { name: "5h", utilization: 0.3, resetAt: Date.parse("2026-11-21T15:00:00.000Z") },
        { name: "7d", utilization: 1, resetAt: weekly },
        { name: "1mo", utilization: 0.5, resetAt: monthly },
      ],
      refusal: { kind: "usage-limit", until: weekly, cause: "the OpenCode Go usage meter reads a window at its limit" },
    }))
  })

  test("a rate-limited status under 100% still limits; the latest limited reset is the refusal's end; nothing else is an answer", () => {
    const body = answer({ rolling: { status: "rate-limited", percent: 97, resetsAt: rolling }, weekly: meter(40, weekly), monthly: meter(100, monthly) })
    const limited = Option.getOrThrow(readingOf(body))
    expect(limited).toMatchObject({ status: "rejected", refusal: { kind: "usage-limit", until: monthly } })
    expect(limited.windows[0]).toEqual({ name: "5h", utilization: 1, resetAt: rolling })
    expect(Option.getOrThrow(readingOf(answer({ rolling: meter(10, rolling), weekly: meter(20, weekly), monthly: meter(30, monthly) })))).toMatchObject({ status: "allowed" })
    expect(readingOf({})).toEqual(Option.none())
    expect(readingOf({ usage: {} })).toEqual(Option.none())
    expect(readingOf({ usage: { rolling: { status: "ok" } } })).toEqual(Option.none())
  })
})

describe("the OpenCode Go quota source", () => {
  const world = () => {
    const fake = fakeGo()
    fake.accounts.set(KEY, { rolling: meter(20, rolling), weekly: meter(30, weekly), monthly: meter(40, monthly) })
    const logs: Array<string> = []
    const client = HttpClient.make((request) => Effect.map(fake.serve({
      path: new URL(request.url).pathname, method: request.method, authorization: Option.getOrElse(Option.fromUndefinedOr(request.headers["authorization"]), () => ""),
    }, now), (answer) => HttpClientResponse.fromWeb(request, answer)))
    /** The source over the fake, its login the key `key` names; none signs nothing in. */
    const source = (key: Option.Option<string>) => make({
      login: (credentialID) => Effect.succeed(Option.filter(Option.map(key, (found) => ({ key: found })), () => credentialID === "cred_go")),
      url: `http://go.fake${USAGE_PATH}`,
      client,
      host: "scratch-host",
    })
    const logger = Logger.make<unknown, void>(({ message }) => void logs.push(printed(message)))
    return { fake, logs, source, logger }
  }

  it.effect("a hundred concurrent asks make one read, a held reading answers for a minute, and the key reaches no output", () => Effect.gen(function* () {
    const { fake, logs, source, logger } = world()
    const outputs = yield* Effect.gen(function* () {
      const go = yield* source(Option.some(KEY))
      const published = yield* go.rpc.published.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const answers = yield* Effect.forEach(Arr.range(1, 100), () => go.rpc.reading({ credentialID: "cred_go" }), { concurrency: 100 })
      expect(fake.reads).toHaveLength(1)
      expect(answers.every((each) => Option.exists(Option.fromUndefinedOr(each.reading), (reading) => reading.windows.length === 3))).toBe(true)
      yield* go.rpc.reading({ credentialID: "cred_go" })
      expect(fake.reads).toHaveLength(1)
      // The pool's own read is the same read: within the minute it asks the endpoint nothing.
      yield* Effect.forEach(Arr.range(1, 20), () => go.rpc.usage({ credentialID: "cred_go" }), { concurrency: 20 })
      expect(fake.reads).toHaveLength(1)
      const claimed = yield* go.rpc.claim({ credentialID: "cred_go", creditID: "x", requestID: "y" })
      expect(claimed.outcome).toBe("failed")
      return [answers, claimed, [...(yield* Fiber.join(published))]]
    }).pipe(Effect.scoped, Effect.withLogger(logger))
    expect(printed(outputs)).not.toContain(KEY)
    expect(logs.join("\n")).not.toContain(KEY)
  }))

  it.effect("a refused key holds the login for a new key, is not sent again, and its log names no key", () => Effect.gen(function* () {
    const { fake, logs, source, logger } = world()
    const outputs = yield* Effect.gen(function* () {
      const go = yield* source(Option.some("fake-go-key-revoked"))
      const first = yield* go.rpc.usage({ credentialID: "cred_go" })
      expect(first).toEqual({ unread: { cause: "signed-out", httpStatus: 401 } })
      // The refusal answers until its recheck; then the key, refused as it is, is not sent again.
      expect(yield* go.rpc.usage({ credentialID: "cred_go" })).toEqual(first)
      yield* TestClock.adjust(RECHECK_MS)
      const again = yield* go.rpc.usage({ credentialID: "cred_go" })
      expect(again).toEqual({ unread: { cause: "signed-out" } })
      const held = yield* go.rpc.reading({ credentialID: "cred_go" })
      expect(held.reading?.refusal?.kind).toBe("signin")
      expect(yield* (yield* source(Option.none())).rpc.usage({ credentialID: "cred_go" })).toEqual({ unread: { cause: "signed-out" } })
      return [first, again, held]
    }).pipe(Effect.scoped, Effect.withLogger(logger))
    expect(fake.reads).toHaveLength(0)
    expect(logs.some((line) => line.includes("the OpenCode Go sign-in on scratch-host must be renewed"))).toBe(true)
    expect(`${printed(outputs)}\n${logs.join("\n")}`).not.toContain("fake-go-key-revoked")
  }))

  it.effect("a held reading older than a minute is read again", () => Effect.gen(function* () {
    const { fake, source } = world()
    const go = yield* source(Option.some(KEY))
    yield* go.rpc.reading({ credentialID: "cred_go" })
    yield* TestClock.adjust("59 seconds")
    yield* go.rpc.reading({ credentialID: "cred_go" })
    expect(fake.reads).toHaveLength(1)
    yield* TestClock.adjust("2 seconds")
    yield* go.rpc.reading({ credentialID: "cred_go" })
    expect(fake.reads).toHaveLength(2)
  }).pipe(Effect.scoped))

  it.effect("a held reading whose window has reset since is read again at the reset, not a minute after the read", () => Effect.gen(function* () {
    const { fake, source } = world()
    // The rolling window is used up until 30 s from the read (the test clock starts at 0), then reopens.
    fake.accounts.set(KEY, { rolling: meter(100, 30_000), weekly: meter(30, weekly), monthly: meter(40, monthly) })
    const go = yield* source(Option.some(KEY))
    const limited = yield* go.rpc.reading({ credentialID: "cred_go" })
    expect(limited.reading?.windows.find((window) => window.name === "5h")).toMatchObject({ utilization: 1, resetAt: 30_000 })
    yield* TestClock.adjust("29 seconds")
    expect(yield* go.rpc.reading({ credentialID: "cred_go" })).toEqual(limited)
    expect(fake.reads).toHaveLength(1)
    fake.accounts.set(KEY, { rolling: meter(1, 30_000 + 5 * HOUR), weekly: meter(30, weekly), monthly: meter(40, monthly) })
    yield* TestClock.adjust("1 second")
    const reopened = yield* go.rpc.reading({ credentialID: "cred_go" })
    expect(fake.reads).toHaveLength(2)
    expect(reopened.reading?.windows.find((window) => window.name === "5h")).toMatchObject({ utilization: 0.01, resetAt: 30_000 + 5 * HOUR })
  }).pipe(Effect.scoped))

  // A 500, a body that is no usage and no answer at all are one case: the last good reading stands under STANDS_MS
  // old, then the key is held until each recheck, and the first good read releases it.
  for (const mode of ["500", "junk", "hang"] as const) {
    it.effect(`a meter that cannot be read (${mode}) keeps its last good reading ten minutes, then holds the key until a good read`, () => Effect.gen(function* () {
      const { fake, source } = world()
      const go = yield* source(Option.some(KEY))
      /** One read as the pool asks it, the clock moved past a hanging read's timeout meanwhile. */
      const read = Effect.gen(function* () {
        const asked = yield* Effect.forkScoped(go.rpc.usage({ credentialID: "cred_go" }))
        yield* TestClock.adjust("11 seconds")
        return yield* Fiber.join(asked)
      })
      const first = yield* read
      expect(first.reading?.refusal).toBeUndefined()
      fake.meter.mode = mode
      yield* TestClock.adjust(RECHECK_MS)
      const standing = yield* read
      expect(standing).toEqual(first)
      expect(fake.reads).toHaveLength(2)
      const unreadable = (yield* go.unreadable)[0]
      expect(unreadable.cause).toBe({ "500": "the usage endpoint answered 500", junk: "the usage answer did not read", hang: "no answer from the usage endpoint in 10 s" }[mode])
      expect(unreadable.lastGoodAt).toEqual(Option.some(first.reading?.at ?? 0))
      // The failure answers every path until its recheck.
      yield* go.rpc.reading({ credentialID: "cred_go" })
      yield* read
      expect(fake.reads).toHaveLength(2)
      yield* TestClock.adjust(STANDS_MS)
      const holding = yield* read
      expect(holding.reading?.refusal?.kind).toBe("rate-limit")
      // Held until the recheck: the failed read's, or, while a hanging read goes on, its end.
      expect(holding.reading?.refusal?.until).toBeLessThanOrEqual((yield* go.unreadable)[0].recheckAt)
      expect(holding.reading?.refusal?.until).toBeGreaterThan(yield* Clock.currentTimeMillis)
      expect(fake.reads).toHaveLength(3)
      fake.meter.mode = "ok"
      yield* TestClock.adjust(RECHECK_MS)
      const released = yield* read
      expect(released.reading?.refusal).toBeUndefined()
      expect(released.reading?.windows).toHaveLength(3)
      expect(yield* go.unreadable).toEqual([])
    }).pipe(Effect.scoped))
  }

  it.effect("two copies of the source and two credentials of one key make one read a minute", () => Effect.gen(function* () {
    const { fake } = world()
    const client = HttpClient.make((request) => Effect.map(fake.serve({
      path: new URL(request.url).pathname, method: request.method, authorization: Option.getOrElse(Option.fromUndefinedOr(request.headers["authorization"]), () => ""),
    }, now), (answer) => HttpClientResponse.fromWeb(request, answer)))
    const meters = ownMeters()
    const copy = () => make({ login: () => Effect.succeed(Option.some({ key: KEY })), url: `http://go.fake${USAGE_PATH}`, client, meters })
    const [one, two] = [yield* copy(), yield* copy()]
    yield* Effect.forEach(["cred_a", "cred_b"], (credentialID) => Effect.all([one.rpc.usage({ credentialID }), two.rpc.reading({ credentialID })]), { concurrency: 2 })
    expect(fake.reads).toHaveLength(1)
  }).pipe(Effect.scoped))

  it.effect("a key whose meter never read holds until its first good read", () => Effect.gen(function* () {
    const { fake, source } = world()
    const go = yield* source(Option.some(KEY))
    fake.meter.mode = "500"
    const held = yield* go.rpc.usage({ credentialID: "cred_go" })
    expect(held.reading?.refusal?.kind).toBe("rate-limit")
    expect((yield* go.unreadable)[0].lastGoodAt).toEqual(Option.none())
  }).pipe(Effect.scoped))
})
