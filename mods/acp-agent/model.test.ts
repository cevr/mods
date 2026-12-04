import { describe, expect } from "bun:test"
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Fiber, Layer, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { done, exhausted, homeOf, layer as doubles, makeSeen, type Seen } from "./memory/doubles.ts"
import { CAP } from "./admission.ts"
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

/** A child's turn as the host's subagent tool runs it, in the background: its reply as written, and each hold it met. */
const child = (workers: typeof Model.Workers.Service, sessionID: string, prompt = "write it") =>
  Effect.gen(function* () {
    const written = yield* Ref.make<ReadonlyArray<string>>([])
    const held = yield* Ref.make<ReadonlyArray<string>>([])
    const fiber = yield* Effect.forkChild(
      workers.turn({
        model: Option.none(),
        sessionID,
        prompt,
        text: (delta) => Ref.update(written, (all) => [...all, delta]),
        hold: (reason, until) => Effect.andThen(Ref.update(held, (all) => [...all, reason]), Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Duration.millis(Math.max(until - now, 0))))),
      }),
    )
    return { fiber, written, held }
  })

/** A login's week read with room, and one used up (its refresh three days on). */
const roomy = UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "weekly", used: 0.1, resetAt: WEDNESDAY_NOON + 3 * DAY }] })
const usedUp = UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "weekly", used: 1, resetAt: WEDNESDAY_NOON + 3 * DAY }] })

/** Whether a hold the turn met says `words`. */
const heldFor = (held: Ref.Ref<ReadonlyArray<string>>, words: string) => Effect.map(Ref.get(held), (all) => all.some((reason) => reason.includes(words)))

describe("agy workers", () => {
  effectTest(
    "a child's turn streams its reply, is counted with the pool while it runs, and keeps its agy for the next turn",
    run([done("Wrote it.", 1200, 300)], (workers, seen, gate) =>
      Effect.gen(function* () {
        const one = yield* child(workers, "ses_kid")
        yield* settle(Effect.map(Ref.get(seen.open), (n) => n === 1))
        yield* Deferred.succeed(gate, true)
        expect(yield* Fiber.join(one.fiber)).toMatchObject({ tokens: { input: 1200, output: 300 } })
        expect(yield* Ref.get(one.written)).toEqual(["Wrote it."])
        const turns = yield* Ref.get(seen.turns)
        expect(turns.map((turn) => [turn.sessionID, turn.model, turn.tokens.input, turn.tokens.output])).toEqual([["ses_kid", "gemini-test", 1200, 300]])
        expect(yield* Ref.get(seen.pool)).toEqual(["started ses_kid", "ended ses_kid"])
        expect(yield* Ref.get(seen.open)).toBe(1)
        const line = Option.getOrThrow(Arr.findFirst(yield* workers.lines, (row) => row.startsWith("agy (")))
        expect(line).toContain("agy (Pro)  1 turns · in 1k · out 300")
        expect(line).not.toContain("%")
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a cell call runs in the worker's own session; a stop of the turn ends its agy",
    run([done("never", 1, 1)], (workers, seen) =>
      Effect.gen(function* () {
        const one = yield* child(workers, "ses_kid")
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.length === 1))
        expect(yield* workers.answer({ id: "c1", conversationId: "conv-1", code: "1 + 1" })).toEqual({ id: "c1", ok: true, text: "ses_kid ran 1 + 1" })
        expect((yield* workers.answer({ id: "c2", conversationId: "other", code: "1" })).ok).toBe(false)
        yield* Fiber.interrupt(one.fiber)
        expect(yield* Ref.get(seen.open)).toBe(0)
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a turn out of quota holds the worker until the reset, then it goes on; the quota is recorded, never an error",
    run([exhausted("2026-12-02T18:00:00Z"), done("Finished after the reset.", 10, 10)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const one = yield* child(workers, "ses_kid")
        yield* settle(heldFor(one.held, "quota"))
        expect((yield* Ref.get(seen.quota)).outUntil).toBe(Date.parse("2026-12-02T18:00:00Z"))
        expect((yield* Ref.get(seen.pool)).some((call) => call.startsWith("record reason:QUOTA_EXHAUSTED"))).toBe(true)
        expect((yield* workers.lines).join("\n")).toContain("out until")
        // Another child asked for meanwhile is held on the quota, never an error.
        expect(Option.map(yield* workers.admit("ses_two"), (hold) => hold.reason.includes("quota"))).toEqual(Option.some(true))
        yield* TestClock.adjust(Duration.hours(1))
        yield* Fiber.join(one.fiber)
        expect(yield* Ref.get(one.written)).toContain("Finished after the reset.")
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
            prompt,
            text: (delta) => Ref.update(written, (all) => [...all, delta]),
            hold: (reason) => Ref.update(held, (all) => [...all, reason]),
          })
        expect(yield* turn("write it")).toMatchObject({ tokens: { input: 1200, output: 300 } })
        expect(yield* Ref.get(written)).toEqual(["Wrote it."])
        expect(yield* workers.answer({ id: "c1", conversationId: "conv-1", code: "1 + 1" })).toEqual({ id: "c1", ok: true, text: "ses_kid ran 1 + 1" })
        expect(yield* turn("once more")).toMatchObject({ tokens: { input: 10, output: 20 } })
        // One agy for both turns; the host hands the reply to the parent, so the plugin sends no letter.
        expect([yield* Ref.get(seen.open), (yield* Ref.get(seen.prompts)).length, (yield* Ref.get(held)).length]).toEqual([1, 2, 0])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "the host's admit: CAP children are admitted, the next is held on the cap with an opening time, and a release withdraws a held start that never ran",
    run([done("Done.", 1, 1)], (workers) =>
      Effect.gen(function* () {
        const answers: Array<Option.Option<{ readonly reason: string; readonly until: number }>> = []
        const over = `ses_kid${CAP + 1}`
        for (let n = 1; n <= CAP + 1; n += 1) answers.push(yield* workers.admit(`ses_kid${n}`))
        expect(answers.slice(0, CAP).every(Option.isNone)).toBe(true)
        const next = Option.getOrThrow(answers[CAP]!)
        expect(next.reason).toBe(`${CAP} agy workers already run; this one starts when one ends.`)
        expect(next.until).toBeGreaterThan(WEDNESDAY_NOON)
        // Asked again (a follow-up, or the host asking twice), the held one does not count itself.
        expect(Option.isSome(yield* workers.admit(over))).toBe(true)
        // A stop of one admitted child that never ran frees its slot: the held one is admitted now.
        yield* workers.release("ses_kid1")
        expect(yield* workers.admit(over)).toEqual(Option.none())
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "an external turn the cap of CAP holds goes through the host's hold before any text, then runs when a worker ends, never an error",
    run([done("Done.", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        for (let n = 1; n <= CAP; n += 1) yield* child(workers, `ses_w${n}`)
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.length === CAP))
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        const held = yield* Ref.make<ReadonlyArray<string>>([])
        const fifth = yield* Effect.forkChild(
          workers.turn({ model: Option.none(),
            sessionID: "ses_kid",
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
        expect([(yield* Ref.get(held))[0], (yield* Ref.get(written)).length]).toEqual([`${CAP} agy workers already run; this one starts when one ends.`, 0])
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
        const turn = (prompt: string) => workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt, text: () => Effect.void, hold: () => Effect.void })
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
    "a worker goes out on the login with the most weekly room, in that login's home",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const week = (used: number) => UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "weekly", used, resetAt: WEDNESDAY_NOON + 3 * DAY }] })
        yield* Ref.set(seen.logins, ["full", "roomy"])
        yield* Ref.set(seen.usage, new Map([["full", week(0.6)], ["roomy", week(0.1)]]))
        // Both read (a start goes on the first login read with room, without waiting for the others).
        yield* settle(Effect.map(workers.lines, (lines) => lines.join("\n").includes("60%") && lines.join("\n").includes("10%")))
        yield* Fiber.join((yield* child(workers, "ses_kid")).fiber)
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("roomy")])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a worker placed on a login whose usage is not read (no read login has room) notes it on its session, with the read's reason; one on a read login has no note",
    run([done("ok", 1, 1), done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const week = (used: number) => UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "weekly", used, resetAt: WEDNESDAY_NOON + 3 * DAY }] })
        yield* Ref.set(seen.logins, ["dark"])
        yield* Ref.set(seen.usage, new Map([["dark", UsageRead.cases.NotRead.make({ why: "fetch failed: ECONNREFUSED" })]]))
        yield* settle(Effect.map(workers.lines, (lines) => lines.join("\n").includes("ECONNREFUSED")))
        expect(yield* workers.admit("ses_dark")).toEqual(Option.none())
        const unpaced = "agy: usage not read for login dark (fetch failed: ECONNREFUSED); started because no read login has room"
        expect(yield* Ref.get(seen.notes)).toEqual(new Map([["ses_dark", unpaced]]))
        yield* Fiber.join((yield* child(workers, "ses_dark")).fiber)
        expect([yield* Ref.get(seen.homes), yield* Ref.get(seen.notes)]).toEqual([[homeOf("dark")], new Map([["ses_dark", unpaced]])])
        // A read login with room: placed on it, paced, with no note.
        yield* Ref.set(seen.logins, ["dark", "roomy"])
        yield* Ref.set(seen.usage, new Map<string, UsageRead>([["dark", UsageRead.cases.NotRead.make({ why: "fetch failed: ECONNREFUSED" })], ["roomy", week(0.1)]]))
        yield* settle(Effect.map(workers.lines, (lines) => lines.join("\n").includes("10%")))
        expect(yield* workers.admit("ses_paced")).toEqual(Option.none())
        expect((yield* Ref.get(seen.notes)).has("ses_paced")).toBe(false)
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a start waits at most ADMIT_READ_WAIT on a usage read that hangs: it is decided on what is known, its note says the login is not read yet, and once the read ends the turn's claim clears it",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "weekly", used: 0.1, resetAt: WEDNESDAY_NOON + 3 * DAY }] })]]))
        // agy hangs on /usage up to its own limit (cli.ts USAGE_TIMEOUT).
        yield* Ref.set(seen.usageTakes, new Map([["main", Duration.seconds(45)]]))
        const asked = yield* Clock.currentTimeMillis
        const admitting = yield* Effect.forkChild(workers.admit("ses_hang"))
        yield* settle(Effect.map(Ref.get(seen.reads), (reads) => reads.length === 1))
        yield* TestClock.adjust(Model.ADMIT_READ_WAIT)
        // The start answers once the bound is up (a join that waited longer would never return here), admitted.
        expect(yield* Fiber.join(admitting)).toEqual(Option.none())
        expect((yield* Clock.currentTimeMillis) - asked).toBe(Duration.toMillis(Model.ADMIT_READ_WAIT))
        expect(yield* Ref.get(seen.notes)).toEqual(new Map([["ses_hang", "agy: usage not read yet for login main; started because no read login has room"]]))
        // The read goes on in the background; the turn's claim waits for it, finds the login read with room, and clears the note.
        const one = yield* child(workers, "ses_hang")
        yield* TestClock.adjust(Duration.seconds(45))
        yield* Fiber.join(one.fiber)
        expect([yield* Ref.get(seen.reads), yield* Ref.get(seen.homes), yield* Ref.get(seen.notes)]).toEqual([["main"], [homeOf("main")], new Map()])
      }),
    ),
    hangGuard("in-memory"),
  )

  for (const [first, second] of [["a", "b"], ["b", "a"]] as const) {
    effectTest(
      `one login's read hangs (${first}) and the other's (${second}) answers in 200 ms with room: the start is decided then, on ${second}, with no note`,
      run([done("ok", 1, 1)], (workers, seen, gate) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(gate, true)
          yield* Ref.set(seen.logins, ["a", "b"])
          yield* Ref.set(seen.usage, new Map([[first, roomy], [second, roomy]]))
          yield* Ref.set(seen.usageTakes, new Map([[first, Duration.seconds(45)], [second, Duration.millis(200)]]))
          const asked = yield* Clock.currentTimeMillis
          const admitting = yield* Effect.forkChild(workers.admit("ses_start"))
          yield* settle(Effect.map(Ref.get(seen.reads), (reads) => reads.length === 2))
          yield* TestClock.adjust(Duration.millis(200))
          expect(yield* Fiber.join(admitting)).toEqual(Option.none())
          expect((yield* Clock.currentTimeMillis) - asked).toBe(200)
          expect(yield* Ref.get(seen.notes)).toEqual(new Map())
          // Its turn goes on that login at once, the other's read still running.
          yield* Fiber.join((yield* child(workers, "ses_start")).fiber)
          expect(yield* Ref.get(seen.homes)).toEqual([homeOf(second)])
        }),
      ),
      hangGuard("in-memory"),
    )

    effectTest(
      `one login's read hangs (${first}) and the other's (${second}) answers used up: the start waits to the bound, then goes on ${first} as not read yet, with the note`,
      run([done("ok", 1, 1)], (workers, seen, gate) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(gate, true)
          yield* Ref.set(seen.logins, ["a", "b"])
          yield* Ref.set(seen.usage, new Map([[first, roomy], [second, usedUp]]))
          yield* Ref.set(seen.usageTakes, new Map([[first, Duration.seconds(45)], [second, Duration.millis(200)]]))
          const answered = yield* Ref.make(false)
          const admitting = yield* Effect.forkChild(Effect.tap(workers.admit("ses_start"), () => Ref.set(answered, true)))
          yield* settle(Effect.map(Ref.get(seen.reads), (reads) => reads.length === 2))
          yield* TestClock.adjust(Duration.millis(200))
          yield* settle(Effect.map(workers.lines, (lines) => lines.join("\n").includes("100%")))
          expect(yield* Ref.get(answered)).toBe(false)
          yield* TestClock.adjust(Duration.millis(Duration.toMillis(Model.ADMIT_READ_WAIT) - 200))
          expect(yield* Fiber.join(admitting)).toEqual(Option.none())
          expect(yield* Ref.get(seen.notes)).toEqual(new Map([["ses_start", `agy: usage not read yet for login ${first}; started because no read login has room`]]))
        }),
      ),
      hangGuard("in-memory"),
    )
  }

  effectTest(
    "a login that needs a sign-in holds the turn (never an error) until it is signed in",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.SignedOut.make({})]]))
        const one = yield* child(workers, "ses_kid")
        yield* settle(heldFor(one.held, "needs a sign-in"))
        expect(yield* Ref.get(seen.homes)).toEqual([])
        expect((yield* workers.accounts).map((account) => account.hold?.kind)).toEqual(["signin"])
        // Signed in (bun cmd/pool/signin.ts): the next read, five minutes on, finds its windows.
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.Read.make({ windows: [{ group: "Gemini Models", span: "5h", used: 0.1 }] })]]))
        yield* TestClock.adjust(Duration.minutes(5))
        expect(yield* Fiber.join(one.fiber)).toMatchObject({ tokens: { input: 1, output: 1 } })
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a login signed in again in another process takes the held turn within one minute, with no word to the server",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.usage, new Map([["main", UsageRead.cases.SignedOut.make({})]]))
        const one = yield* child(workers, "ses_kid")
        yield* settle(heldFor(one.held, "needs a sign-in"))
        // Two minutes on, still signed out: the turn stays held.
        yield* TestClock.adjust(Duration.minutes(2))
        expect(yield* Ref.get(seen.homes)).toEqual([])
        // Signed out all along, it was read once (at the turn's start): never more often than every five minutes.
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
        expect(yield* Fiber.join((yield* child(workers, "ses_kid")).fiber)).toMatchObject({ tokens: { input: 1, output: 1 } })
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("a"), homeOf("b")])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "usage is read at most every five minutes, and at once after a turn used up the quota",
    run([exhausted("2026-12-02T18:00:00Z"), done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const one = yield* child(workers, "ses_kid")
        yield* settle(heldFor(one.held, "quota"))
        expect(yield* Ref.get(seen.reads)).toEqual(["main", "main"])
        yield* workers.lines
        yield* settle(Effect.succeed(true))
        expect(yield* Ref.get(seen.reads)).toEqual(["main", "main"])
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
