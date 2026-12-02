import { describe, expect } from "bun:test"
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Fiber, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { done, exhausted, homeOf, layer as doubles, makeSeen, type Seen } from "./memory/doubles.ts"
import * as Model from "./model.ts"
import { AgyCli, type TurnEnd, UsageRead } from "./service.ts"

/** Wednesday 2 December 2026, noon in Knowlton; and the Saturday after it. */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")
const SATURDAY_NOON = Date.parse("2026-12-05T17:00:00Z")
const DAY = 86_400_000

/** Let the workers' fibers run until `ready` holds (the clock stands still: only fibers move). */
const settle = (ready: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let step = 0; step < 2000; step += 1) {
      if (yield* ready) return
      yield* Effect.yieldNow
    }
    return yield* Effect.die("the workers did not settle")
  })

const run = <A, E>(
  script: ReadonlyArray<TurnEnd>,
  body: (workers: typeof Model.Workers.Service, seen: Seen, gate: Deferred.Deferred<boolean>) => Effect.Effect<A, E>,
  at = WEDNESDAY_NOON,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at)
    const seen = yield* makeSeen
    const gate = yield* Deferred.make<boolean>()
    const services = yield* Layer.build(Layer.provide(Model.layer(), doubles(seen, script, Effect.asVoid(Deferred.await(gate)))))
    return yield* body(Context.get(services, Model.Workers), seen, gate)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))

const START = { model: Option.none<string>(), parent: "ses_parent", description: "worker u1 r1 — write a file", prompt: "write it", cwd: Option.some("/lane") }

describe("agy workers", () => {
  effectTest(
    "a start answers at once; the worker's answer reaches its parent, its turn is counted, and its agy ends",
    run([done("Wrote it.", 1200, 300)], (workers, seen, gate) =>
      Effect.gen(function* () {
        const started = yield* workers.start(START)
        expect(started.status).toBe("running")
        expect(started.output).toContain("background-result")
        yield* settle(Effect.map(Ref.get(seen.open), (n) => n === 1))
        yield* Deferred.succeed(gate, true)
        yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
        const [delivery] = yield* Ref.get(seen.deliveries)
        expect(delivery).toEqual({ parent: "ses_parent", child: started.sessionID, description: START.description, state: "completed", text: "Wrote it." })
        yield* settle(Effect.map(Ref.get(seen.open), (n) => n === 0))
        const turns = yield* Ref.get(seen.turns)
        expect(turns.map((turn) => [turn.sessionID, turn.model, turn.tokens.input, turn.tokens.output])).toEqual([[started.sessionID, "gemini-test", 1200, 300]])
        expect(yield* Ref.get(seen.pool)).toEqual([`started ${started.sessionID}`, `ended ${started.sessionID}`])
        const line = Option.getOrThrow(Arr.findFirst(yield* workers.lines, (row) => row.startsWith("agy (")))
        expect(line).toContain("agy (Pro)  1 turns · in 1k · out 300")
        expect(line).not.toContain("%")
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "law (c): a failed start is told its parent once; a stop that lands as its end is told adds nothing",
    run([{ stopReason: "error", text: "", usage: Option.none(), error: Option.some("agy crashed") }], (workers, seen, gate) =>
      Effect.gen(function* () {
        const started = yield* workers.start(START)
        yield* Deferred.succeed(gate, true)
        yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
        yield* workers.stop("ses_parent", started.sessionID)
        for (let step = 0; step < 50; step += 1) yield* Effect.yieldNow
        expect((yield* Ref.get(seen.deliveries)).map((delivery) => delivery.state)).toEqual(["error"])
        expect((yield* workers.list("ses_parent")).map((row) => row.state)).toEqual(["error"])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a cell call runs in the worker's own session; a stop ends the worker and its agy and tells the parent",
    run([done("never", 1, 1)], (workers, seen) =>
      Effect.gen(function* () {
        const started = yield* workers.start(START)
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.length === 1))
        const reply = yield* workers.answer({ id: "c1", conversationId: "conv-1", code: "1 + 1" })
        expect(reply).toEqual({ id: "c1", ok: true, text: `${started.sessionID} ran 1 + 1` })
        const stray = yield* workers.answer({ id: "c2", conversationId: "other", code: "1" })
        expect(stray.ok).toBe(false)
        expect(yield* workers.stop("ses_other", started.sessionID)).toContain("No agy worker")
        expect(yield* workers.stop("ses_parent", started.sessionID)).toContain("Stopped")
        expect(yield* Ref.get(seen.open)).toBe(0)
        expect((yield* Ref.get(seen.deliveries)).map((delivery) => delivery.state)).toEqual(["cancelled"])
        expect((yield* workers.list("ses_parent")).map((row) => row.state)).toEqual(["cancelled"])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a turn out of quota holds the worker until the reset, then it goes on; the quota is recorded, never an error",
    run([exhausted("2026-12-02T18:00:00Z"), done("Finished after the reset.", 10, 10)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const started = yield* workers.start(START)
        yield* settle(Effect.map(workers.list("ses_parent"), (rows) => rows.some((row) => row.state === "held")))
        expect((yield* Ref.get(seen.quota)).outUntil).toBe(Date.parse("2026-12-02T18:00:00Z"))
        expect((yield* Ref.get(seen.pool)).some((call) => call.startsWith("record reason:QUOTA_EXHAUSTED"))).toBe(true)
        expect((yield* workers.lines).join("\n")).toContain("out until")
        const later = yield* workers.start({ ...START, description: "second" })
        expect(later.status).toBe("latched")
        expect(later.output).toContain("quota")
        yield* TestClock.adjust(Duration.hours(1))
        yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 2))
        const deliveries = yield* Ref.get(seen.deliveries)
        expect(deliveries.find((delivery) => delivery.child === started.sessionID)?.text).toBe("Finished after the reset.")
        expect((yield* Ref.get(seen.prompts)).includes(Model.GO_ON)).toBe(true)
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "an external turn (subagent agent agy) streams its reply, returns its tokens, runs its cell in the child's session, and keeps its agy for the child's next turn",
    run([done("Wrote it.", 1200, 300), done("Again.", 10, 20)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        const held = yield* Ref.make<ReadonlyArray<string>>([])
        const turn = (prompt: string) =>
          workers.turn({ model: Option.none(),
            sessionID: "ses_kid",
            parent: Option.some("ses_parent"),
            prompt,
            text: (delta) => Ref.update(written, (all) => [...all, delta]),
            hold: (reason) => Ref.update(held, (all) => [...all, reason]),
          })
        expect(yield* turn("write it")).toMatchObject({ tokens: { input: 1200, output: 300 } })
        expect(yield* Ref.get(written)).toEqual(["Wrote it."])
        expect(yield* workers.answer({ id: "c1", conversationId: "conv-1", code: "1 + 1" })).toEqual({ id: "c1", ok: true, text: "ses_kid ran 1 + 1" })
        expect(yield* turn("once more")).toMatchObject({ tokens: { input: 10, output: 20 } })
        // One agy for both turns; the host hands the reply to the parent, so the plugin sends no letter.
        expect([yield* Ref.get(seen.open), (yield* Ref.get(seen.prompts)).length, (yield* Ref.get(seen.deliveries)).length, (yield* Ref.get(held)).length]).toEqual([1, 2, 0, 0])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "the host's admit: four children are admitted, the fifth is held on the cap with an opening time, and a release withdraws a held start that never ran",
    run([done("Done.", 1, 1)], (workers) =>
      Effect.gen(function* () {
        const answers: Array<Option.Option<{ readonly reason: string; readonly until: number }>> = []
        for (const n of [1, 2, 3, 4, 5]) answers.push(yield* workers.admit(`ses_kid${n}`))
        expect(answers.slice(0, 4).every(Option.isNone)).toBe(true)
        const fifth = Option.getOrThrow(answers[4]!)
        expect(fifth.reason).toBe("4 agy workers already run; this one starts when one ends.")
        expect(fifth.until).toBeGreaterThan(WEDNESDAY_NOON)
        // Asked again (a follow-up, or the host asking twice), the fifth does not count itself.
        expect(Option.isSome(yield* workers.admit("ses_kid5"))).toBe(true)
        // A stop of one admitted child that never ran frees its slot: the fifth is admitted now.
        yield* workers.release("ses_kid1")
        expect(yield* workers.admit("ses_kid5")).toEqual(Option.none())
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "an external turn the cap of four holds goes through the host's hold before any text, then runs when a worker ends, never an error",
    run([done("Done.", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        for (const n of [1, 2, 3, 4]) yield* workers.start({ ...START, description: `worker u${n} r1` })
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.length === 4))
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        const held = yield* Ref.make<ReadonlyArray<string>>([])
        const fifth = yield* Effect.forkChild(
          workers.turn({ model: Option.none(),
            sessionID: "ses_kid",
            parent: Option.some("ses_parent"),
            prompt: "fifth",
            text: (delta) => Ref.update(written, (all) => [...all, delta]),
            hold: (reason, until) =>
              Effect.andThen(
                Ref.update(held, (all) => [...all, reason]),
                Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(until - now))),
              ),
          }),
        )
        yield* settle(Effect.map(Ref.get(held), (all) => all.length === 1))
        expect([(yield* Ref.get(held))[0], (yield* Ref.get(written)).length]).toEqual(["4 agy workers already run; this one starts when one ends.", 0])
        yield* Deferred.succeed(gate, true)
        expect(yield* Fiber.join(fifth)).toMatchObject({ tokens: { input: 1, output: 1 } })
        expect(yield* Ref.get(written)).toEqual(["Done."])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a released child (stopped while idle, removed or archived) ends its kept agy; its next turn opens a new one",
    run([done("One.", 1, 1), done("Two.", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const turn = (prompt: string) => workers.turn({ model: Option.none(), sessionID: "ses_kid", parent: Option.some("ses_parent"), prompt, text: () => Effect.void, hold: () => Effect.void })
        yield* turn("one")
        expect(yield* Ref.get(seen.open)).toBe(1)
        yield* workers.release("ses_kid")
        yield* workers.release("ses_kid")
        expect(yield* Ref.get(seen.open)).toBe(0)
        expect(yield* turn("two")).toMatchObject({ tokens: { input: 1, output: 1 } })
        expect(yield* Ref.get(seen.open)).toBe(1)
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "five starts at once answer four running and one latched, the one the list shows latched",
    run([done("Done.", 1, 1)], (workers, seen) =>
      Effect.gen(function* () {
        const answers = yield* Effect.forEach([1, 2, 3, 4, 5], (n) => workers.start({ ...START, description: `worker u${n} r1` }), { concurrency: "unbounded" })
        expect(answers.map((answer) => answer.status).toSorted()).toEqual(["latched", "running", "running", "running", "running"])
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.length === 4))
        const rows = yield* workers.list("ses_parent")
        const latched = answers.filter((answer) => answer.status === "latched").map((answer) => answer.sessionID)
        expect(rows.filter((row) => row.state === "latched").map((row) => row.sessionID)).toEqual(latched)
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "an external turn on the Sabbath holds through the host's hold and runs once it is over",
    run(
      [done("Done after the Sabbath.", 1, 1)],
      (workers, _seen, gate) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(gate, true)
          const held = yield* Ref.make<ReadonlyArray<string>>([])
          const turn = yield* Effect.forkChild(
            workers.turn({ model: Option.none(),
              sessionID: "ses_kid",
              parent: Option.some("ses_parent"),
              prompt: "go",
              text: () => Effect.void,
              hold: (reason, until) => Effect.andThen(Ref.update(held, (all) => [...all, reason]), Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(until - now)))),
            }),
          )
          yield* settle(Effect.map(Ref.get(held), (all) => all.length === 1))
          expect((yield* Ref.get(held))[0]).toContain("Sabbath")
          yield* TestClock.adjust(Duration.hours(36))
          expect(yield* Fiber.join(turn)).toMatchObject({ tokens: { input: 1, output: 1 } })
        }),
      SATURDAY_NOON,
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a start on the Sabbath latches and runs once it is over",
    run(
      [done("Done after the Sabbath.", 1, 1)],
      (workers, seen, gate) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(gate, true)
          const started = yield* workers.start(START)
          expect(started.status).toBe("latched")
          expect(started.output).toContain("Sabbath")
          yield* settle(Effect.succeed(true))
          expect(yield* Ref.get(seen.prompts)).toEqual([])
          yield* TestClock.adjust(Duration.hours(36))
          yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
          expect((yield* Ref.get(seen.deliveries))[0]?.state).toBe("completed")
        }),
      SATURDAY_NOON,
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a worker goes out on the login with the most weekly room, in that login's home",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const week = (used: number) => UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "weekly", used, resetAt: WEDNESDAY_NOON + 3 * DAY }] })
        yield* Ref.set(seen.logins, ["full", "roomy"])
        yield* Ref.set(seen.usage, new Map([["full", week(0.6)], ["roomy", week(0.1)]]))
        yield* workers.start(START)
        yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("roomy")])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a login that needs a sign-in holds the start (never an error) until it is signed in",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.SignedOut.make({})]]))
        yield* workers.start(START)
        yield* settle(Effect.map(workers.list("ses_parent"), (rows) => rows.some((row) => row.note.includes("needs a sign-in"))))
        expect(yield* Ref.get(seen.homes)).toEqual([])
        expect((yield* workers.accounts).map((account) => account.hold?.kind)).toEqual(["signin"])
        // Signed in (bun cmd/pool/signin.ts): the next read, five minutes on, finds its windows.
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "5h", used: 0.1 }] })]]))
        yield* TestClock.adjust(Duration.minutes(5))
        yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
        expect((yield* Ref.get(seen.deliveries))[0]?.state).toBe("completed")
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a login signed in again in another process takes the held worker within one minute, with no word to the server",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.SignedOut.make({})]]))
        yield* workers.start(START)
        yield* settle(Effect.map(workers.list("ses_parent"), (rows) => rows.some((row) => row.note.includes("needs a sign-in"))))
        // Two minutes on, still signed out: the start stays held.
        yield* TestClock.adjust(Duration.minutes(2))
        expect(yield* Ref.get(seen.homes)).toEqual([])
        // Signed out all along, it was read once (at the start): never more often than every five minutes.
        expect(yield* Ref.get(seen.reads)).toEqual(["main"])
        // bun cmd/pool/signin.ts agy:main signs it in and leaves its mark; the server is told nothing.
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "5h", used: 0.1 }] })]]))
        yield* Ref.set(seen.signedInAt, new Map([["main", yield* Clock.currentTimeMillis]]))
        yield* TestClock.adjust(Duration.minutes(1))
        yield* settle(Effect.map(Ref.get(seen.homes), (homes) => homes.length === 1))
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("main")])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a home agy finds signed out holds that login and places the worker on another",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.logins, ["a", "b"])
        yield* Ref.set(seen.signedOut, ["a"])
        yield* workers.start(START)
        yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 1))
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("a"), homeOf("b")])
        expect((yield* Ref.get(seen.deliveries))[0]?.state).toBe("completed")
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "usage is read at most every five minutes, and at once after a turn used up the quota",
    run([exhausted("2026-12-02T18:00:00Z"), done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* workers.start(START)
        yield* settle(Effect.map(workers.list("ses_parent"), (rows) => rows.some((row) => row.state === "held")))
        expect(yield* Ref.get(seen.reads)).toEqual(["main", "main"])
        yield* workers.lines
        yield* settle(Effect.succeed(true))
        expect(yield* Ref.get(seen.reads)).toEqual(["main", "main"])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "at most four agy workers run; the fifth latches and starts when one ends",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        const first = yield* Effect.forEach([1, 2, 3, 4], (n) => workers.start({ ...START, description: `w${n}` }))
        expect(first.map((started) => started.status)).toEqual(["running", "running", "running", "running"])
        yield* settle(Effect.map(Ref.get(seen.open), (n) => n === 4))
        const fifth = yield* workers.start({ ...START, description: "w5" })
        expect(fifth.status).toBe("latched")
        expect(fifth.output).toContain("4 agy workers already run")
        yield* settle(Effect.succeed(true))
        expect(yield* Ref.get(seen.open)).toBe(4)
        yield* Deferred.succeed(gate, true)
        yield* settle(Effect.map(Ref.get(seen.deliveries), (all) => all.length === 5))
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "the first report while a login's usage read is pending never says open, and says not set up once that read answers",
    Effect.gen(function* () {
      yield* TestClock.setTime(WEDNESDAY_NOON)
      const seen = yield* makeSeen
      const gate = yield* Deferred.make<UsageRead>()
      const pendingCli = Layer.succeed(
        AgyCli,
        AgyCli.of({
          usage: () => Deferred.await(gate),
          signIn: () => Effect.die("unused"),
          signOut: () => Effect.die("unused"),
          models: () => Effect.succeed([]),
          signedInAt: () => Effect.succeed(Option.none()),
        }),
      )
      const services = yield* Layer.build(Layer.provide(Model.layer(), Layer.merge(doubles(seen, [], Effect.void), pendingCli)))
      const workers = Context.get(services, Model.Workers)
      const first = yield* workers.lines
      expect(first.join("\n")).not.toContain("open")
      expect(first).toEqual(["agy / main · reading…"])
      yield* Deferred.succeed(gate, UsageRead.cases.Unavailable.make({ why: "no agy" }))
      yield* settle(Effect.map(workers.lines, (rows) => rows[0] === "agy: not set up"))
      expect(yield* workers.lines).toEqual(["agy: not set up"])
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    hangGuard("in-memory"),
  )
})
