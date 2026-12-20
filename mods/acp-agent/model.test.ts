import { describe, expect, test } from "bun:test"
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Fiber, Layer, Match, Option, Queue, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { done, exhausted, homeOf, layer as doubles, makeSeen, type Seen } from "./memory/doubles.ts"
import { type PoolWidth, WIDTH_RECHECK_MS } from "./admission.ts"
import * as Model from "./model.ts"
import { AgyCli, ModelsRead, type TurnEnd, UsageRead } from "./service.ts"
import { Turn } from "./usage.ts"

/** Wednesday 2 December 2026, noon in Knowlton; and the Saturday after it. */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")
const SATURDAY_NOON = Date.parse("2026-12-05T17:00:00Z")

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


/** The pool's answer for a start: its fleet takes one more, and each login's width. */
const widths = (each: Readonly<Record<string, number>>): Option.Option<PoolWidth> =>
  Option.some({ allowed: true, text: "gemini: admitted", logins: Object.entries(each).map(([label, width]) => ({ label, width, text: `${label} ${width}` })) })

/** Whether a hold the turn met says `words`. */
const heldFor = (held: Ref.Ref<ReadonlyArray<string>>, words: string) => Effect.map(Ref.get(held), (all) => all.some((reason) => reason.includes(words)))

describe("agy workers", () => {
  test("a turn kept before the login was recorded still reads, as no login's; a new one carries its login", () => {
    const old = { at: 1, sessionID: "ses_old", model: "gemini-fake", tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, thought: 0 } }
    expect(Schema.decodeUnknownSync(Turn)(old)).toEqual(old)
    expect(Schema.decodeUnknownSync(Turn)({ ...old, login: "main" }).login).toBe("main")
  })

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
        expect(turns.map((turn) => [turn.sessionID, turn.model, turn.tokens.input, turn.tokens.output])).toEqual([["ses_kid", "gemini-4-neon-high", 1200, 300]])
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

  // E3: the host delivers its own background work to a child around its end (a shell's <background-result>, the
  // wakes' settled-handles letter). A child whose worker already ended must read them as the end it gave, never run
  // agy again for them: else its turn never ends and the parent waits for a result it already has.
  const SHELL_RESULT = `<background-result kind="shell" id="sh_1" state="completed" command="sleep 5">\noutput\n</background-result>`
  const HANDLES_LETTER = "1 handle settled. Read each with `await tools.handles.get(id)`.\n- h_1 call shell: succeeded at 2026-12-02T17:00:00Z"
  effectTest(
    "a background result or a settled-handles letter is no task: its turn ends at once, running no agy, before or after its worker; a real task still runs",
    run([done("Wrote it.", 1200, 300), done("Again.", 10, 20)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        const at = (sessionID: string) => (prompt: string) => workers.turn({ model: Option.none(), sessionID, prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
        const turn = at("ses_kid")
        expect(yield* turn("write it")).toMatchObject({ tokens: { input: 1200, output: 300 } })
        expect(yield* turn(SHELL_RESULT)).toMatchObject({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0 } })
        expect(yield* turn(HANDLES_LETTER)).toMatchObject({ tokens: { input: 0, output: 0 } })
        expect(yield* Ref.get(seen.prompts)).toEqual(["write it"])
        // Its agy is kept, not started again: the next real task runs on it.
        expect(yield* Ref.get(seen.open)).toBe(1)
        // A child this plugin never ran gets no agy for a notice either.
        expect(yield* at("ses_fresh")(SHELL_RESULT)).toMatchObject({ tokens: { input: 0, output: 0 } })
        expect(yield* Ref.get(seen.prompts)).toEqual(["write it"])
        expect(yield* turn("once more")).toMatchObject({ tokens: { input: 10, output: 20 } })
        expect(yield* Ref.get(seen.prompts)).toEqual(["write it", "once more"])
        // Each notice turn answered with the result its worker gave, so the step's report carries it.
        expect(yield* Ref.get(written)).toEqual(["Wrote it.", "Wrote it.", "Wrote it.", "Again."])
      }),
    ),
    hangGuard("in-memory"),
  )

  // The fact: a worker that started a build in the background and ended its turn saying it waits on it never went on:
  // its turn of the build's notice answered with the waiting reply again, which its parent got as its result.
  effectTest(
    "waits, then the result arrives: the notice runs on the worker's own agy conversation, as its prompt, and agy's new reply is the answer; a wake with nothing new gives it again to no one",
    run([done("Started the build; WAITING for it.", 1200, 300), done("The build passed: output", 10, 20), done("Again.", 30, 40)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        const turn = (prompt: string, hold: (reason: string) => Effect.Effect<void> = () => Effect.void) =>
          workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold })
        expect(yield* turn("write it")).toMatchObject({ tokens: { input: 1200, output: 300 } })
        // What the host holds after the worker's waiting reply and the end of the shell it started: no user task since it.
        const waited = [{ type: "user", text: "write it" }, { type: "assistant", text: "Started the build; WAITING for it.", finish: "stop" }, { type: "synthetic", text: SHELL_RESULT }]
        yield* Ref.set(seen.messages, new Map([["ses_kid", waited]]))
        yield* Ref.set(written, [])
        // The host's prompt for that period is the last task again (runner/llm.ts turnInput): agy is given the notice.
        expect(yield* turn("write it")).toMatchObject({ tokens: { input: 10, output: 20 } })
        expect([yield* Ref.get(written), yield* Ref.get(seen.prompts), yield* Ref.get(seen.open)]).toEqual([["The build passed: output"], ["write it", SHELL_RESULT], 1])
        // Given once: a later wake with nothing new (none, a restart's notice) answers with that reply and starts no agy,
        // nor asks the pool, which admits 0 now.
        const held = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Ref.set(seen.widths, widths({ main: 0 }))
        for (const more of [[], [{ type: "synthetic", text: "The server restarted while you were working. Continue from where you left off.", notice: "restart" }]]) {
          yield* Ref.set(seen.messages, new Map([["ses_kid", [...waited, { type: "assistant", text: "The build passed: output", finish: "stop" }, ...more]]]))
          yield* Ref.set(written, [])
          expect(yield* turn("write it", (reason) => Ref.update(held, (all) => [...all, reason]))).toMatchObject({ tokens: { input: 0, output: 0 } })
          expect([yield* Ref.get(written), yield* Ref.get(seen.prompts), yield* Ref.get(held)]).toEqual([["The build passed: output"], ["write it", SHELL_RESULT], []])
        }
        yield* Ref.set(seen.widths, widths({ main: 20 }))
        // A user's task beside a notice is a task again.
        yield* Ref.update(seen.messages, (all) => new Map(all).set("ses_kid", [...(all.get("ses_kid") ?? []), { type: "synthetic", text: HANDLES_LETTER }, { type: "user", text: "once more" }]))
        expect(yield* turn("once more")).toMatchObject({ tokens: { input: 30, output: 40 } })
        expect(yield* Ref.get(seen.prompts)).toEqual(["write it", SHELL_RESULT, "once more"])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a result that arrives after a restart took the worker's conversation: a new one is given the task, its reply and the result, once",
    run([done("Saw the result.", 5, 5)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        // The host's store after the worker ended and a restart took the plugin's memory: its turn's reply, the resumed
        // step's own empty message, then the shell's notice that resumed the session.
        const history = [{ type: "user", text: "write it" }, { type: "assistant", text: "Wrote it.", finish: "stop" }, { type: "assistant", text: "" }, { type: "synthetic", text: SHELL_RESULT }]
        yield* Ref.set(seen.messages, new Map([["ses_kid", history]]))
        const turn = (prompt: string) => workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
        expect(yield* turn("write it")).toMatchObject({ tokens: { input: 5, output: 5 } })
        expect([yield* Ref.get(written), yield* Ref.get(seen.prompts)]).toEqual([["Saw the result."], [Model.freshReact("write it", "Wrote it.", SHELL_RESULT)]])
        // Its answer follows the result: the next wake answers with it and runs nothing.
        yield* Ref.set(seen.messages, new Map([["ses_kid", [...history, { type: "assistant", text: "Saw the result.", finish: "stop" }]]]))
        yield* turn("write it")
        expect([yield* Ref.get(written), (yield* Ref.get(seen.prompts)).length]).toEqual([["Saw the result.", "Saw the result."], 1])
      }),
    ),
    hangGuard("in-memory"),
  )

  // The law, over generated histories of {a task, agy's reply, a background notice (new), a background notice (already
  // given: agy's reply to it follows), a restart's notice, a cut reply, a step left unfinished, a failed turn}: the
  // decision is "run the latest task on agy" exactly when no ended reply follows it and either nothing after it settled
  // (the turn that runs it, or a step a restart left unfinished) or the host's restart notice follows the last step that
  // settled after it; "run agy with the results" exactly when new notices follow the latest ended reply and, the same
  // way, nothing settled after them or a restart cut their run (they are given, those alone, each once); else "answer
  // with the ended reply that follows it", or with nothing (a cancel, a failure on agy: their end is what the parent
  // already heard).
  type Said = { type: string; text?: string; finish?: string; notice?: string }
  const TASKS = ["write the round's files", "add the second part", "check the fold"]
  const REPLIES = ["wrote them", "added it", "the fold is right"]
  const taskAt = (n: number): Said => ({ type: "user", text: TASKS[n % TASKS.length]! })
  const replyAt = (n: number): Said => ({ type: "assistant", text: REPLIES[n % REPLIES.length]!, finish: "stop" })
  /** The host's notice when it resumes a turn a restart cut (the fork's restart.ts: metadata.notice "restart"). */
  const RESTARTED: Said = { type: "synthetic", text: "The server restarted while you were working. Continue from where you left off without repeating completed work.", notice: "restart" }
  /** A step settled as interrupted after agy's first words (finish "error", error "aborted"): a restart's cut, or a cancel's. */
  const CUT: Said = { type: "assistant", text: "wrote the first part and", finish: "error" }
  /** A step left unfinished (no finish), with no words or some: the host continues it as itself. */
  const openAt = (n: number): Said => Match.value(n % 2).pipe(Match.when(0, (): Said => ({ type: "assistant", text: "" })), Match.orElse((): Said => ({ type: "assistant", text: "wrote the first" })))
  /** A turn that failed on agy (finish "error", error "external"): its report told the parent. */
  const FAILED: Said = { type: "assistant", text: "agy could not run: signed out", finish: "error" }
  const NOTICE: Said = { type: "synthetic", text: SHELL_RESULT }
  /** A result agy was given already: its reply to it follows. */
  const GIVEN: ReadonlyArray<Said> = [{ type: "synthetic", text: SHELL_RESULT.replace("sh_1", "sh_0").replace("output", "given before") }, { type: "assistant", text: "took the result", finish: "stop" }]
  const SYMBOLS = ["task", "reply", "notice", "given", "restart", "cut", "open", "failed"] as const
  const piece = (symbol: (typeof SYMBOLS)[number], n: number): ReadonlyArray<Said> =>
    Match.value(symbol).pipe(
      Match.when("task", () => [taskAt(n)]),
      Match.when("reply", () => [replyAt(n)]),
      Match.when("notice", () => [NOTICE]),
      Match.when("given", () => GIVEN),
      Match.when("restart", () => [RESTARTED]),
      Match.when("cut", () => [CUT]),
      Match.when("open", () => [openAt(n)]),
      Match.orElse(() => [FAILED]),
    )
  /** Every history of up to four pieces, and the facts' own: round one answered, then round two cut by a restart (no words, some words), cancelled, or failed. */
  const histories = (): ReadonlyArray<ReadonlyArray<Said>> => {
    const all: Array<ReadonlyArray<Said>> = []
    const grow = (prefix: ReadonlyArray<Said>, left: number) => {
      if (prefix.length > 0) all.push(prefix)
      if (left === 0) return
      for (const symbol of SYMBOLS) grow([...prefix, ...piece(symbol, prefix.length)], left - 1)
    }
    grow([], 4)
    const before = [taskAt(0), replyAt(0), taskAt(1)]
    all.push([...before, openAt(0), RESTARTED, NOTICE], [...before, CUT, RESTARTED], [...before, CUT, NOTICE], [...before, FAILED, NOTICE], [...before, CUT, RESTARTED, FAILED, NOTICE])
    // A worker that waits on its shell: the result arrives (and again, two of them), its run is cut by a restart, cancelled, or answered.
    const waited = [taskAt(0), { type: "assistant", text: "WAITING on the build", finish: "stop" }]
    all.push([...waited, NOTICE], [...waited, NOTICE, NOTICE], [...waited, NOTICE, openAt(0)], [...waited, NOTICE, CUT, RESTARTED], [...waited, NOTICE, CUT], [...waited, ...GIVEN, NOTICE], [...waited, NOTICE, replyAt(1), RESTARTED])
    return all
  }
  /**
   * The law's own reading of a history, told without the plugin as one pass over what follows the latest task: the task
   * to run on agy, else the results to give it, else the reply to write (none for a run that ended with no answer and
   * no restart after it, or without a task).
   */
  const oracle = (history: ReadonlyArray<Said>) => {
    const none = { run: Option.none<string>(), give: Option.none<string>(), reply: Option.none<string>() }
    const at = history.findLastIndex((message) => message.type === "user" && !Model.noticesOnly(message.text ?? ""))
    if (at < 0) return none
    let reply = Option.none<string>()
    let waiting: ReadonlyArray<string> = []
    let stopped = false
    for (const message of history.slice(at + 1)) {
      const words = message.text ?? ""
      const ended = message.type === "assistant" && Option.isSome(Option.fromUndefinedOr(message.finish))
      if (ended && words.trim() !== "" && message.finish !== "error") [reply, waiting, stopped] = [Option.some(words), [], false]
      else if (ended) stopped = true
      else if (message.notice === "restart") stopped = false
      else if (message.type === "synthetic") waiting = [...waiting, words]
    }
    if (stopped && (Option.isNone(reply) || waiting.length > 0)) return none
    if (Option.isNone(reply)) return { ...none, run: Option.some(history[at]?.text ?? "") }
    if (waiting.length === 0) return { ...none, reply }
    return { ...none, give: Option.some(waiting.join("\n\n")) }
  }
  /** The host's prompt for a turn of that history (runner/llm.ts turnInput): the users after the last reply, else the latest user's words. */
  const hostPrompt = (history: ReadonlyArray<Said>) => {
    const users = history.filter((message) => message.type === "user")
    const after = history.slice(history.findLastIndex((message) => message.type === "assistant") + 1).filter((message) => message.type === "user")
    const one = Match.value(after.length).pipe(Match.when(0, () => users.slice(-1)), Match.orElse(() => after))
    return one.map((message) => message.text ?? "").join("\n\n")
  }

  test("the law: over generated histories, the decision runs the latest task on agy exactly when no ended reply follows it and nothing settled after it or a restart notice follows its last settled step, gives agy the new results exactly when they follow the latest ended reply and their run did not end, else answers with the ended reply that follows it or with nothing, never an older or a cut one", () => {
    const none = { run: Option.none<string>(), give: Option.none<string>(), reply: Option.none<string>() }
    const read = Model.Decision.match({
      Run: (decision) => ({ ...none, run: Option.some(decision.task) }),
      React: (decision) => ({ ...none, give: Option.some(decision.notice) }),
      Answer: (decision) => ({ ...none, reply: decision.text }),
    })
    for (const history of histories()) expect(read(Model.decideIn(history))).toEqual(oracle(history))
  })

  effectTest(
    "the law, end to end: each generated history's turn runs the latest task on agy, or gives agy the new results (each once, and only those), when the law says so, else writes the ended reply that follows it (or nothing) and starts no agy",
    run(
      Array.from({ length: histories().filter((history) => Option.isSome(oracle(history).run) || Option.isSome(oracle(history).give)).length }, () => done("ran it now", 1, 1)),
      (workers, seen, gate) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(gate, true)
          for (const [n, history] of histories().entries()) {
            const sessionID = `ses_law${n}`
            yield* Ref.update(seen.messages, (all) => new Map(all).set(sessionID, history))
            const written = yield* Ref.make<ReadonlyArray<string>>([])
            const before = (yield* Ref.get(seen.prompts)).length
            yield* workers.turn({ model: Option.none(), sessionID, prompt: hostPrompt(history), text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
            const prompted = (yield* Ref.get(seen.prompts)).slice(before)
            const want = oracle(history)
            const said = history.map((message) => [message.type, Option.getOrElse(Option.fromUndefinedOr(message.text), () => "")].join(":")).join(" ")
            // A task to run: agy is asked once, with that task's words, and its answer is written; results to give: agy is
            // asked once (a new conversation: the task, then the results), with those results and never one it was given
            // before, and its answer is written; else agy is never asked and the reply that follows the latest task (none
            // without one) is written.
            const asked = Option.orElse(want.run, () => want.give)
            const expected = Option.match(asked, {
              onSome: () => [said, 1, true, ["ran it now"]],
              onNone: () => [said, 0, true, Option.toArray(want.reply)],
            })
            const right = (text: string) =>
              Option.match(want.run, { onSome: (task) => text.includes(task), onNone: () => Option.exists(want.give, (results) => text.includes(results) && !text.includes("given before")) })
            expect([said, prompted.length, prompted.every(right), yield* Ref.get(written)]).toEqual(expected)
          }
        }),
    ),
    hangGuard("in-memory"),
  )

  // The fact (a new box, the installed pair): a worker finished round 1, its parent gave it round 2, its turn was mid-run
  // on agy when the server restarted, and the resumed row settled done with round 1's report again: round 2 never ran.
  effectTest(
    "a restart mid-turn: the task with no reply after it runs on agy, with its own words, never answered with the reply before it",
    run([done("wrote round two", 10, 10)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.messages, new Map([["ses_kid", [
          { type: "user", text: "write round one's file" },
          { type: "assistant", text: "wrote round one", finish: "stop" },
          { type: "user", text: "write round two's file" },
          // The restart's cut step leaves its own assistant row with no words.
          { type: "assistant", text: "" },
          { type: "synthetic", text: SHELL_RESULT },
        ]]]))
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        // The host's prompt for that resumed period: the users after the last reply, else the latest user's words.
        const spent = yield* workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt: "write round two's file", text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
        expect([yield* Ref.get(written), yield* Ref.get(seen.prompts)]).toEqual([["wrote round two"], ["write round two's file"]])
        expect(spent).toMatchObject({ tokens: { input: 10, output: 10 } })
      }),
    ),
    hangGuard("in-memory"),
  )

  // The order a restart cuts after agy's first words (the launcher drive's store): the cut step's row keeps those words,
  // settled as interrupted (finish "error", error "aborted"). They are no answer: round two runs on agy again, and its
  // answer is what the turn writes.
  effectTest(
    "a restart after agy's first words: the cut reply is no answer, the task runs on agy again, and only its new answer is written",
    run([done("wrote round two", 10, 10)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.messages, new Map([["ses_kid", [
          { type: "user", text: "write round one's file" },
          { type: "assistant", text: "wrote round one", finish: "stop" },
          { type: "user", text: "write round two's file" },
          { type: "assistant", text: "wrote part a and", finish: "error" },
          { type: "synthetic", text: "The server restarted while you were working. Continue from where you left off.", notice: "restart" },
        ]]]))
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        yield* workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt: "write round two's file", text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
        expect([yield* Ref.get(written), yield* Ref.get(seen.prompts)]).toEqual([["wrote round two"], ["write round two's file"]])
      }),
    ),
    hangGuard("in-memory"),
  )

  // A child cancelled mid-turn (no restart) whose shell ends later: its step settled as interrupted, and no restart
  // notice follows. The cancel is the end its parent heard: the notice writes nothing (not this server's memory of the
  // worker either) and starts no agy.
  effectTest(
    "a cancelled turn, then its shell's notice: nothing is written and no agy starts, the worker's own memory of its end included",
    run([done("Wrote it.", 10, 10)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const written = yield* Ref.make<ReadonlyArray<string>>([])
        const turn = (prompt: string) => workers.turn({ model: Option.none(), sessionID: "ses_kid", prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void })
        yield* turn("write it")
        yield* Ref.set(written, [])
        yield* Ref.set(seen.messages, new Map([["ses_kid", [
          { type: "user", text: "write it" },
          { type: "assistant", text: "Wrote it.", finish: "stop" },
          { type: "user", text: "and the second part" },
          { type: "assistant", text: "started the second", finish: "error" },
          { type: "synthetic", text: SHELL_RESULT },
        ]]]))
        yield* turn("and the second part")
        expect([yield* Ref.get(written), yield* Ref.get(seen.prompts)]).toEqual([[], ["write it"]])
      }),
    ),
    hangGuard("in-memory"),
  )

  test("the harness's notices are no task: a notice beside a task, or words that only look like one, still runs agy", () => {
    expect(Model.noticesOnly(SHELL_RESULT)).toBe(true)
    expect(Model.noticesOnly(HANDLES_LETTER)).toBe(true)
    expect(Model.noticesOnly(`${SHELL_RESULT}\n\n${HANDLES_LETTER}`)).toBe(true)
    expect(Model.noticesOnly(`${SHELL_RESULT}\n\nfix the failing test`)).toBe(false)
    expect(Model.noticesOnly(`${HANDLES_LETTER}\n\nfix the failing test`)).toBe(false)
    expect(Model.noticesOnly("write it")).toBe(false)
    // A turn's batch letter, as the registry writes it (mods/wake/handle.ts `letterOf`): counts in its head, a call still running, the batch's others by id.
    const batch = [
      "3 handles settled: 1 succeeded, 1 failed, 1 stopped; 1 still running after 10 min. Read each with `await tools.handles.get(id)`.",
      '- h_1 call shell: failed at 1970-01-01T00:00:00Z: "exit 1"',
      '- h_2 call shell: still running after 10 min; read it with `await tools.handles.get("h_2")`, stop it with `await tools.handles.cancel("h_2")`',
      "- Told before: h_3.",
      "- Stopped: h_4.",
    ].join("\n")
    expect(Model.noticesOnly(batch)).toBe(true)
    expect(Model.noticesOnly(`${batch}\n\nfix the failing test`)).toBe(false)
  })

  effectTest(
    "the host's admit: a login runs as many children as the pool's width for it, the next is held on the width with a time to look again, and a release withdraws a held start that never ran",
    run([done("Done.", 1, 1)], (workers, seen) =>
      Effect.gen(function* () {
        yield* Ref.set(seen.widths, widths({ main: 20 }))
        const answers: Array<Option.Option<{ readonly reason: string; readonly until: number }>> = []
        // More than the sixteen the agent once capped them at: the pool's width is the only bound.
        for (let n = 1; n <= 21; n += 1) answers.push(yield* workers.admit(`ses_kid${n}`))
        expect(answers.slice(0, 20).every(Option.isNone)).toBe(true)
        const next = Option.getOrThrow(answers[20]!)
        expect(next.reason).toBe("agy: 20 running here, as many as the logins admit now (main 20); this one starts when one ends or a login widens.")
        expect(next.until).toBe(WEDNESDAY_NOON + WIDTH_RECHECK_MS)
        // Asked again (a follow-up, or the host asking twice), the held one does not count itself.
        expect(Option.isSome(yield* workers.admit("ses_kid21"))).toBe(true)
        // A stop of one admitted child that never ran frees its room: the held one is admitted now.
        yield* workers.release("ses_kid1")
        expect(yield* workers.admit("ses_kid21")).toEqual(Option.none())
        // The start asked the pool, and read no usage of its own.
        expect(yield* Ref.get(seen.reads)).toEqual([])
      }),
    ),
    hangGuard("in-memory"),
  )

  // q341 / E2: four run on a login of width four and the fifth is held; one of the four ends (each way) and the fifth
  // starts on that end, woken by it (the clock stands still: no recheck time passes), its hold marked over on its
  // session so its observation reads it running, and the next start is told the true count.
  const failed: TurnEnd = { stopReason: "error", text: "", usage: Option.none(), error: Option.some("agy: the model stream broke") }
  for (const [way, script] of [["finishes", [done("Done.", 1, 1)]], ["fails", [failed]], ["is stopped", [done("Done.", 1, 1)]]] as const)
    effectTest(
      `a held start starts on the end that frees its room, when a running worker ${way}, and its hold is marked over at once`,
      Effect.gen(function* () {
        yield* TestClock.setTime(WEDNESDAY_NOON)
        const seen = yield* makeSeen
        const releases = yield* Queue.unbounded<boolean>()
        const services = yield* Layer.build(Layer.provide(Model.layer(), doubles(seen, script, Effect.asVoid(Queue.take(releases)))))
        const workers = Context.get(services, Model.Workers)
        yield* Ref.set(seen.widths, widths({ main: 4 }))
        const four = yield* Effect.forEach([1, 2, 3, 4], (n) => child(workers, `ses_w${n}`))
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.length === 4))
        const fifth = yield* child(workers, "ses_kid", "fifth")
        yield* settle(Effect.map(Ref.get(fifth.held), (all) => all.length === 1))
        const kid = Effect.map(Ref.get(seen.holdEnds), (all) => all.filter(([sessionID]) => sessionID === "ses_kid"))
        // Each wake while it stays held ends one hold and begins the next (the host shows the new one): count from here.
        const before = (yield* kid).length
        if (way === "is stopped") yield* Fiber.interrupt(four[0]!.fiber)
        else yield* Queue.offer(releases, true)
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.includes("fifth")))
        expect(yield* Clock.currentTimeMillis).toBe(WEDNESDAY_NOON)
        // Its last hold ended on that end (two wakes: the turn's end, then its worker's), marked at once.
        const after = (yield* kid).slice(before)
        expect(after.length).toBeGreaterThan(0)
        expect(after.every(([, at]) => at === WEDNESDAY_NOON)).toBe(true)
        expect(yield* Ref.get(fifth.held)).toHaveLength((yield* kid).length)
        const sixth = Option.getOrThrow(yield* workers.admit("ses_six"))
        expect(sixth.reason).toStartWith("agy: 4 running here, as many as the logins admit now")
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      hangGuard("in-memory"),
    )

  effectTest(
    "an external turn the width holds goes through the host's hold before any text, then runs when a worker ends, never an error",
    run([done("Done.", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Ref.set(seen.widths, widths({ main: 2 }))
        for (let n = 1; n <= 2; n += 1) yield* child(workers, `ses_w${n}`)
        yield* settle(Effect.map(Ref.get(seen.prompts), (all) => all.length === 2))
        const third = yield* child(workers, "ses_kid", "third")
        yield* settle(Effect.map(Ref.get(third.held), (all) => all.length === 1))
        expect([(yield* Ref.get(third.held))[0], (yield* Ref.get(third.written)).length]).toEqual(["agy: 2 running here, as many as the logins admit now (main 2); this one starts when one ends or a login widens.", 0])
        yield* Deferred.succeed(gate, true)
        expect(yield* Fiber.join(third.fiber)).toMatchObject({ tokens: { input: 1, output: 1 } })
        expect(yield* Ref.get(third.written)).toEqual(["Done."])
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
    "a worker goes out on a login with room under the pool's width (a full one is passed over), in that login's home, and the turn is kept with that login",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.logins, ["narrow", "wide"])
        yield* Ref.set(seen.widths, widths({ narrow: 0, wide: 3 }))
        yield* Fiber.join((yield* child(workers, "ses_kid")).fiber)
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("wide")])
        expect((yield* Ref.get(seen.turns)).map((turn) => [turn.sessionID, turn.login])).toEqual([["ses_kid", "wide"]])
        expect((yield* workers.turns).map((turn) => turn.login)).toEqual(["wide"])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "where the pool tracks no agy login a worker runs unpaced and its session notes so; one the pool paces has no note",
    run([done("ok", 1, 1), done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        expect(yield* workers.admit("ses_dark")).toEqual(Option.none())
        const unpaced = "agy: the pool tracks no agy login here, so it started unpaced on login main"
        expect(yield* Ref.get(seen.notes)).toEqual(new Map([["ses_dark", unpaced]]))
        yield* Fiber.join((yield* child(workers, "ses_dark")).fiber)
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("main")])
        yield* Ref.set(seen.widths, widths({ main: 4 }))
        expect(yield* workers.admit("ses_paced")).toEqual(Option.none())
        expect((yield* Ref.get(seen.notes)).has("ses_paced")).toBe(false)
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a start reads no usage: while agy's usage read would hang, the admit answers at once on the pool's widths",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.usageTakes, new Map([["main", Duration.seconds(45)]]))
        yield* Ref.set(seen.widths, widths({ main: 1 }))
        expect(yield* workers.admit("ses_start")).toEqual(Option.none())
        yield* Fiber.join((yield* child(workers, "ses_start")).fiber)
        expect(yield* Ref.get(seen.reads)).toEqual([])
      }),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a login whose home agy finds signed out holds the turn (never an error); a sign-in made in another process takes it within one minute, with no word to the server and no usage read",
    run([done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        yield* Ref.set(seen.signedOut, ["main"])
        const one = yield* child(workers, "ses_kid")
        yield* settle(heldFor(one.held, "needs a sign-in"))
        // Two minutes on, still signed out: the turn stays held, agy tried once.
        yield* TestClock.adjust(Duration.minutes(2))
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("main")])
        // bun cmd/pool/signin.ts agy:main signs it in and leaves its mark; the server is told nothing.
        yield* Ref.set(seen.signedOut, [])
        yield* Ref.set(seen.signedInAt, new Map([["main", yield* Clock.currentTimeMillis]]))
        yield* TestClock.adjust(Duration.minutes(1))
        expect(yield* Fiber.join(one.fiber)).toMatchObject({ tokens: { input: 1, output: 1 } })
        expect(yield* Ref.get(seen.homes)).toEqual([homeOf("main"), homeOf("main")])
        expect(yield* Ref.get(seen.reads)).toEqual([])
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
    "the report's usage is read at most every five minutes, and at once after a turn used up the quota; a start reads none",
    run([exhausted("2026-12-02T18:00:00Z"), done("ok", 1, 1)], (workers, seen, gate) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate, true)
        const one = yield* child(workers, "ses_kid")
        yield* settle(heldFor(one.held, "quota"))
        expect(yield* Ref.get(seen.reads)).toEqual(["main"])
        yield* workers.lines
        yield* settle(Effect.succeed(true))
        expect(yield* Ref.get(seen.reads)).toEqual(["main"])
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
          models: () => Effect.succeed(ModelsRead.cases.Listed.make({ models: [] })),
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
