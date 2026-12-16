// The pool's pace over a stand-in for the pool's RPC: the laws, and the
// answers that fail open (no pool, a timeout, a failure, an answer that is
// not a pace), each saying why.
import { expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Fiber, Layer, Logger, Option } from "effect"
import { Answered } from "../pace.ts"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { poolPaceLaws } from "../laws.ts"
import { PoolPace } from "../service.ts"
import * as OpenCodePoolPace from "./pool-pace.ts"

poolPaceLaws("OpenCode's PoolPace", (world) =>
  OpenCodePoolPace.layer(
    ({ providerID }) =>
      Object.hasOwn(world, providerID) ? Effect.succeed(world[providerID]) : Effect.fail(new Error(`no pool for ${providerID}`)),
    ({ providerID }) => (Object.hasOwn(world, providerID) ? Effect.succeed({}) : Effect.fail(new Error(`no pool for ${providerID}`))),
  ),
)

const told = () => Effect.succeed({})

it.effect("a negotiated launch is one call, fails closed on an outage, and only an absent pool fails open", () => Effect.gen(function* () {
  const calls: Array<unknown> = []
  const ask: OpenCodePoolPace.Ask = () => Effect.sync(() => { calls.push("quote"); return { ok: true, measured: true, reason: "room" } })
  const tell: OpenCodePoolPace.Tell = () => Effect.sync(() => { calls.push("started"); return {} })
  const reserve: OpenCodePoolPace.Reserve = (input) => Effect.sync(() => { calls.push(input); return { ok: true, measured: true, reason: "reserved" } })
  const launch = PoolPace.use((pool) => pool.reserveLaunch("anthropic", "claude-opus-5-5#high", "parent", "one"))
  const on = (query: OpenCodePoolPace.Ask, reservation: OpenCodePoolPace.Reserve) => {
    const plugin = OpenCodePoolPace.layer(query, tell, Option.some(reservation))
    return launch.pipe(Effect.provide(plugin))
  }
  const allowed = (reply: import("../pace.ts").PaceReply) => reply._tag === "Answered" && reply.pace.ok
  expect(allowed(yield* on(ask, reserve))).toBe(true)
  expect(calls).toEqual([{ providerID: "anthropic", model: "claude-opus-5-5", sessionID: "parent", launchID: "one", retry: false }])
  const unavailable: OpenCodePoolPace.Reserve = () => Effect.fail({ type: "rpc.internal", message: "store down" })
  expect(allowed(yield* on(ask, unavailable))).toBe(false)
  expect(calls).toHaveLength(1)
  const absent = () => Effect.fail({ type: "rpc.method_not_found", message: "old plugin" })
  expect((yield* on(ask, absent))._tag).toBe("FailedOpen")
  expect(calls.slice(1)).toEqual(["started"])
  expect((yield* on(absent, absent))._tag).toBe("FailedOpen")
}))

/** The reply of a pool whose `pace` method is `ask`. */
const replyOf = (ask: OpenCodePoolPace.Ask) =>
  PoolPace.use((pool) => pool.pace("anthropic")).pipe(Effect.provide(OpenCodePoolPace.layer(ask, told)))

test("the pool is asked of a start's model by its bare id, however it is named, and of the provider alone when none is", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const asked: Array<unknown> = []
      const ask: OpenCodePoolPace.Ask = (input) => Effect.sync(() => asked.push(input)).pipe(Effect.as({ ok: true, measured: false, reason: "room" }))
      const pool = OpenCodePoolPace.layer(ask, told)
      yield* PoolPace.use((pace) =>
        Effect.all([
          pace.pace("anthropic", "claude-fable-5-2"),
          pace.pace("anthropic", "anthropic/claude-fable-5-2#high"),
          pace.pace("anthropic", "claude-opus-5-5#max"),
          pace.pace("anthropic"),
          pace.pace("anthropic", "claude-opus-5-5", "ses_parent"),
        ]),
      ).pipe(Effect.provide(pool))
      expect(asked).toEqual([
        { providerID: "anthropic", model: "claude-fable-5-2" },
        { providerID: "anthropic", model: "claude-fable-5-2" },
        { providerID: "anthropic", model: "claude-opus-5-5" },
        { providerID: "anthropic" },
        { providerID: "anthropic", model: "claude-opus-5-5", sessionID: "ses_parent" },
      ])
    }),
  ))

test("a measured answer is the pool's own", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* replyOf(() => Effect.succeed({ ok: true, measured: true, reason: "weekly pace 20% of 57%" }))).toEqual({
        _tag: "Answered",
        pace: { ok: true, measured: true, reason: "weekly pace 20% of 57%" },
      })
    }),
  ))

test("no pool plugin fails open, saying so", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* replyOf(() => Effect.fail({ type: "rpc.unavailable", message: "no plugin answers dotfiles-opencode.pool" }))).toEqual({
        _tag: "FailedOpen",
        why: "no pool: rpc.unavailable (no plugin answers dotfiles-opencode.pool)",
      })
      expect(yield* replyOf(() => Effect.fail({ type: "rpc.method_not_found", message: "" }))).toEqual({
        _tag: "FailedOpen",
        why: "no pool: rpc.method_not_found",
      })
    }),
  ))

test("a failed ask fails open with its error, and a defect with its message", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* replyOf(() => Effect.fail({ type: "rpc.internal", message: "logins unavailable" }))).toEqual({
        _tag: "FailedOpen",
        why: "error: rpc.internal: logins unavailable",
      })
      expect(yield* replyOf(() => Effect.fail(new Error("socket closed")))).toEqual({ _tag: "FailedOpen", why: "error: socket closed" })
      expect(yield* replyOf(() => Effect.die("broken"))).toEqual({ _tag: "FailedOpen", why: "defect: broken" })
    }),
  ))

test("an answer that is not a pace fails open, quoting it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(yield* replyOf(() => Effect.succeed({ ok: "yes" }))).toEqual({ _tag: "FailedOpen", why: 'undecodable: {"ok":"yes"}' })
      expect(yield* replyOf(() => Effect.succeed(undefined))).toEqual({ _tag: "FailedOpen", why: "undecodable: undefined" })
    }),
  ))

test("a pool that does not answer in 8 seconds fails open as a timeout", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reply = yield* Effect.forkChild(replyOf(() => Effect.never))
      yield* TestClock.adjust("8 seconds")
      expect(yield* Fiber.join(reply)).toEqual({ _tag: "FailedOpen", why: "timeout: no answer in 8 seconds" })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

// An agreement the pool cannot give (it does not answer in 25 s, it fails, its answer is no pace) holds the start with
// its cause and a real next try, logged once per cause. A pool that did not answer holds its provider's starts on it at
// once (one wait for the lot, not one each) and the first start at its end asks again as a retry (the pool then passes
// a peer it found silent); a failure costs no wait, so each start asks; an answer ends it at once.
const logs: Array<string> = []
const logged = Logger.layer([Logger.make((entry) => void logs.push(String(Arr.ensure(entry.message)[0])))])
it.effect("an agreement the pool cannot give holds its starts with the cause and a real next try, logged once, and is asked again then", () => Effect.gen(function* () {
  let calls = 0
  const answers: Array<"hang" | "fail" | "ok"> = ["hang", "ok", "fail", "ok"]
  const retries: Array<boolean> = []
  const reserve: OpenCodePoolPace.Reserve = (input) => Effect.suspend(() => {
    calls += 1
    retries.push(input.retry === true)
    const next = answers.shift() ?? "ok"
    if (next === "hang") return Effect.never
    if (next === "fail") return Effect.fail({ type: "rpc.internal", message: "store down" })
    return Effect.succeed({ ok: true, measured: true, reason: "reserved" })
  })
  const pace = Context.get(yield* Layer.build(OpenCodePoolPace.layer(() => Effect.void, () => Effect.void, Option.some(reserve))), PoolPace)
  const launch = (id: string) => pace.reserveLaunch("opencode-go", "opencode-go/deepseek-v4.1-flash", "parent", `parent/${id}`)
  const first = yield* Effect.forkChild(launch("call_one/1"))
  yield* TestClock.adjust("25 seconds")
  const held = yield* Fiber.join(first)
  const now = 25_000
  expect(held).toEqual(Answered.make({ pace: { ok: false, measured: true, reason: "launch agreement is unavailable: the pool did not answer in 25 seconds; no worker was started", retryAt: now + OpenCodePoolPace.UNANSWERED_RETRY_MS } }))
  // Meanwhile another start is held on the same cause at once, with the same next try, and the pool is not asked.
  expect(yield* launch("call_two/1")).toEqual(held)
  expect(calls).toBe(1)
  // Another provider's start is not held by it: it asks the pool.
  expect(yield* pace.reserveLaunch("anthropic", "anthropic/claude-opus-5-5", "parent", "claude")).toMatchObject({ pace: { ok: true } })
  expect(calls).toBe(2)
  // At its next try the pool is asked again; it fails: a new cause, logged, and its own next try.
  yield* TestClock.adjust(OpenCodePoolPace.UNANSWERED_RETRY_MS)
  const failed = yield* launch("call_one/2")
  expect(failed).toMatchObject({ pace: { ok: false, reason: "launch agreement is unavailable: the pool failed: error: rpc.internal: store down; no worker was started", retryAt: now + OpenCodePoolPace.UNANSWERED_RETRY_MS + OpenCodePoolPace.FAILED_RETRY_MS } })
  expect(calls).toBe(3)
  // A failure holds no other start: the next asks at once, the pool answers, and that ends it.
  expect(yield* launch("call_two/2")).toMatchObject({ pace: { ok: true } })
  expect(calls).toBe(4)
  // Each start held because the pool did not answer (the one that waited, and the one held on it) tries again as a retry.
  expect(retries).toEqual([false, false, true, true])
  expect(logs).toEqual([
    "orchestrate: opencode-go: launch agreement is unavailable: the pool did not answer in 25 seconds; its starts are held and it is asked again at 1970-01-01T00:00:35.000Z",
    "orchestrate: opencode-go: launch agreement is unavailable: the pool failed: error: rpc.internal: store down; its starts are held and it is asked again at 1970-01-01T00:01:35.000Z",
    "orchestrate: opencode-go: the pool answers launch agreements again (3 starts were held on: the pool failed: error: rpc.internal: store down)",
  ])
}).pipe(Effect.scoped, Effect.provide(logged)))

// A forced start (an orchestrator's force passes the pool's spend-evenly lines, never the launch agreement) whose
// reservation goes unanswered waits and retries exactly as an unforced one: held with the same cause and next try,
// another start held on it at once, and its next try a retry; each try carries its force.
it.effect("a forced start whose reservation goes unanswered waits and retries as an unforced one", () => Effect.gen(function* () {
  const asked: Array<{ readonly retry: boolean; readonly force: boolean }> = []
  const answers: Array<"hang" | "ok"> = ["hang", "ok"]
  const reserve: OpenCodePoolPace.Reserve = (input) => Effect.suspend(() => {
    asked.push({ retry: input.retry === true, force: input.force === true })
    if (answers.shift() === "hang") return Effect.never
    return Effect.succeed({ ok: true, measured: true, reason: "reserved" })
  })
  const pace = Context.get(yield* Layer.build(OpenCodePoolPace.layer(() => Effect.void, () => Effect.void, Option.some(reserve))), PoolPace)
  const launch = (id: string, force: boolean) => pace.reserveLaunch("opencode-go", "opencode-go/deepseek-v4.1-flash", "parent", `parent/${id}`, force)
  const first = yield* Effect.forkChild(launch("call_forced/1", true))
  yield* TestClock.adjust("25 seconds")
  const held = Answered.make({ pace: { ok: false, measured: true, reason: "launch agreement is unavailable: the pool did not answer in 25 seconds; no worker was started", retryAt: 25_000 + OpenCodePoolPace.UNANSWERED_RETRY_MS } })
  expect(yield* Fiber.join(first)).toEqual(held)
  // Before its next try another forced start is held on it at once, the pool not asked.
  expect(yield* launch("call_other/1", true)).toEqual(held)
  expect(asked).toHaveLength(1)
  // At its next try it asks again as a retry, with its force.
  yield* TestClock.adjust(OpenCodePoolPace.UNANSWERED_RETRY_MS)
  expect(yield* launch("call_forced/2", true)).toMatchObject({ pace: { ok: true } })
  expect(asked).toEqual([{ retry: false, force: true }, { retry: true, force: true }])
}).pipe(Effect.scoped, Effect.provide(Logger.layer([]))))
