// The law of agy's restarts mid-task: over generated sequences of agy's runs for one task, each run
// dying before any progress, dying after a new cell, dying after running a cell again, or ending with
// its answer, agy is started at most AGY_RUNS_PER_TASK times, and the task ends with exactly one
// report (the answer, or the failure saying how many times agy was started and why it stopped), its
// row settled with the pool and no agy left. A run past the sequence's end repeats its last symbol, so
// a sequence that never ends is agy that keeps dying.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Fiber, Layer, Logger, Option, Ref } from "effect"
import { TestClock } from "effect/testing"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { effectTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { around, done, makeSeen } from "./memory/doubles.ts"
import * as Model from "./model.ts"
import { Said } from "./acp.ts"
import { AgentExited, Agents } from "./service.ts"

/** Wednesday 2 December 2026, noon in Knowlton: no Sabbath holds the worker. */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")

/** One run of agy: dies Before progress, dies After a new cell, dies after Repeating a cell, or Ends with its answer. */
type Run = "B" | "A" | "R" | "E"
const RUNS: ReadonlyArray<Run> = ["B", "A", "R", "E"]

/** Past this many starts a run is cut, so a worker that never ends shows as one, not a hung test. */
const STEP_LIMIT = 40

/** The run on agy's `started`-th start: the sequence's, its last one again past its end. */
const runAt = (sequence: ReadonlyArray<Run>, started: number): Run => sequence[Math.min(started - 1, sequence.length - 1)] ?? "E"

/** The cell a run calls: a new one for After, the last one run (else the first) again for Repeat. */
const cellOf = (run: Run, ran: ReadonlyArray<string>, started: number) => Option.getOrElse(Option.as(Option.liftPredicate(run, (one) => one === "A"), "cell-" + started), () => ran.at(-1) ?? "cell-0")

/** What the law expects of `sequence`: how many times agy starts, and the answer or the failure's reason. */
const expected = (sequence: ReadonlyArray<Run>) => {
  const ran: Array<string> = []
  let deaths = 0
  for (let started = 1; ; started += 1) {
    const run = runAt(sequence, started)
    if (run === "E") return { starts: started, report: "answer" }
    const code = cellOf(run, ran, started)
    const progressed = run !== "B" && !ran.includes(code)
    if (run !== "B") ran.push(code)
    deaths = Option.getOrElse(Option.as(Option.liftPredicate(progressed, Boolean), 1), () => deaths + 1)
    if (deaths > Model.RESTART_BACKOFF.length) return { starts: started, report: "it stopped " + deaths + " times in a row without progress" }
    if (started >= Model.AGY_RUNS_PER_TASK) return { starts: started, report: "a task runs on agy at most " + Model.AGY_RUNS_PER_TASK + " times" }
  }
}

/** One task's turn over agy runs as `sequence` says: what agy was started for, what reached the parent, and what was left. */
const play = (sequence: ReadonlyArray<Run>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(WEDNESDAY_NOON)
    const seen = yield* makeSeen
    const workers = yield* Ref.make(Option.none<typeof Model.Workers.Service>())
    const starts = yield* Ref.make(0)
    const ran = yield* Ref.make<ReadonlyArray<string>>([])
    const agents = Layer.succeed(
      Agents,
      Agents.of({
        open: () =>
          Effect.gen(function* () {
            yield* Ref.update(seen.open, (n) => n + 1)
            yield* Effect.addFinalizer(() => Ref.update(seen.open, (n) => n - 1))
            const started = yield* Ref.updateAndGet(starts, (n) => n + 1)
            return {
              conversationId: "conv-law",
              model: "gemini-4-neon-high",
              tier: Option.none(),
              models: [],
              resumed: started > 1,
              prompt: (_text: string, onSaid: (said: Said) => Effect.Effect<void> = () => Effect.void) =>
                Effect.gen(function* () {
                  if (started > STEP_LIMIT) return yield* Effect.die("agy was started more than " + STEP_LIMIT + " times")
                  const run = runAt(sequence, started)
                  if (run === "E") return yield* Effect.as(onSaid(Said.Text({ delta: "the answer" })), done("the answer", 10, 10))
                  if (run !== "B") {
                    const code = cellOf(run, yield* Ref.get(ran), started)
                    yield* Ref.update(ran, (all) => [...all, code])
                    const service = yield* Effect.map(Ref.get(workers), Option.getOrThrow)
                    yield* service.answer({ id: "call-" + started, conversationId: "conv-law", code })
                  }
                  return yield* new AgentExited({ message: "agy exited (exit code 1)" })
                }),
              cancel: Effect.void,
            }
          }),
      }),
    )
    const services = yield* Layer.build(Layer.provide(Model.layer({ place: KNOWLTON, restartBackoff: [0, 0, 0] }), Layer.merge(agents, around(seen))))
    const service = Context.get(services, Model.Workers)
    yield* Ref.set(workers, Option.some(service))
    const written = yield* Ref.make<ReadonlyArray<string>>([])
    const fiber = yield* Effect.forkChild(
      service.turn({ model: Option.none(), sessionID: "ses_law", prompt: "the task", text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void }),
    )
    const exit = yield* Fiber.await(fiber)
    const openAtEnd = yield* Ref.get(seen.open)
    yield* service.release("ses_law")
    return {
      exit,
      written: yield* Ref.get(written),
      starts: yield* Ref.get(starts),
      openAtEnd,
      ended: (yield* Ref.get(seen.pool)).filter((line) => line === "ended ses_law").length,
    }
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([])))

/**
 * The task's turn over agy runs as `sequence` says, then, after its answer, the turn its shell's result wakes: one
 * count of agy's starts runs over both, as AGY_RUNS_PER_TASK is per task, the runs that give it results included.
 */
const playWithResult = (sequence: ReadonlyArray<Run>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(WEDNESDAY_NOON)
    const seen = yield* makeSeen
    const workers = yield* Ref.make(Option.none<typeof Model.Workers.Service>())
    const starts = yield* Ref.make(0)
    const ran = yield* Ref.make<ReadonlyArray<string>>([])
    const agents = Layer.succeed(
      Agents,
      Agents.of({
        open: () =>
          Effect.gen(function* () {
            yield* Ref.update(seen.open, (n) => n + 1)
            yield* Effect.addFinalizer(() => Ref.update(seen.open, (n) => n - 1))
            return {
              conversationId: "conv-law",
              model: "gemini-4-neon-high",
              tier: Option.none(),
              models: [],
              resumed: true,
              prompt: (_text: string, onSaid: (said: Said) => Effect.Effect<void> = () => Effect.void) =>
                Effect.gen(function* () {
                  // A run is a prompt: the result's run goes on the task's kept conversation, opening none.
                  const started = yield* Ref.updateAndGet(starts, (n) => n + 1)
                  if (started > STEP_LIMIT) return yield* Effect.die("agy was started more than " + STEP_LIMIT + " times")
                  const run = runAt(sequence, started)
                  if (run === "E") return yield* Effect.as(onSaid(Said.Text({ delta: "the answer" })), done("the answer", 10, 10))
                  const code = cellOf(run, yield* Ref.get(ran), started)
                  yield* Ref.update(ran, (all) => [...all, code])
                  const service = yield* Effect.map(Ref.get(workers), Option.getOrThrow)
                  yield* service.answer({ id: "call-" + started, conversationId: "conv-law", code })
                  return yield* new AgentExited({ message: "agy exited (exit code 1)" })
                }),
              cancel: Effect.void,
            }
          }),
      }),
    )
    const services = yield* Layer.build(Layer.provide(Model.layer({ place: KNOWLTON, restartBackoff: [0, 0, 0] }), Layer.merge(agents, around(seen))))
    const service = Context.get(services, Model.Workers)
    yield* Ref.set(workers, Option.some(service))
    const turn = (history: ReadonlyArray<{ type: string; text?: string; finish?: string }>) =>
      Effect.andThen(Ref.set(seen.messages, new Map([["ses_law", history]])), Effect.exit(service.turn({ model: Option.none(), sessionID: "ses_law", prompt: "the task", text: () => Effect.void, hold: () => Effect.void })))
    const task = [{ type: "user", text: "the task" }]
    const first = yield* turn(task)
    const firstStarts = yield* Ref.get(starts)
    const second = yield* turn([...task, { type: "assistant", text: "the answer", finish: "stop" }, { type: "synthetic", text: '<background-result kind="shell" id="sh_1" state="completed">\nbuilt\n</background-result>' }])
    yield* service.release("ses_law")
    const failed = Exit.match(second, { onSuccess: () => "", onFailure: () => String(Option.getOrUndefined(Exit.findErrorOption(second))?.message ?? "a defect") })
    return { first: Exit.isSuccess(first), firstStarts, starts: yield* Ref.get(starts), failed }
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([])))

/** Every non-empty sequence of up to `length` runs. */
const sequences = (length: number): ReadonlyArray<ReadonlyArray<Run>> =>
  Array.from({ length }, (_, index) => index + 1).flatMap((size) =>
    Array.from({ length: RUNS.length ** size }, (_, code) => Array.from({ length: size }, (_, place) => RUNS[Math.floor(code / RUNS.length ** place) % RUNS.length] ?? "E")),
  )

/** Seeded longer sequences (6 to 12 runs), from a small linear congruential generator. */
const longer = (count: number): ReadonlyArray<ReadonlyArray<Run>> => {
  let state = 20261208
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state
  }
  return Array.from({ length: count }, () => Array.from({ length: 6 + (next() % 7) }, () => RUNS[next() % RUNS.length] ?? "E"))
}

/** The law's breaches for one sequence, as words; none when it holds. */
const breaches = (sequence: ReadonlyArray<Run>) =>
  Effect.map(play(sequence), (got) => {
    const want = expected(sequence)
    const name = sequence.join("")
    const wrong: Array<string> = []
    if (got.starts > Model.AGY_RUNS_PER_TASK) wrong.push(name + ": agy started " + got.starts + " times, over " + Model.AGY_RUNS_PER_TASK)
    if (got.starts !== want.starts) wrong.push(name + ": agy started " + got.starts + " times, not " + want.starts)
    if (got.ended !== 1) wrong.push(name + ": the row ended " + got.ended + " times")
    const failed = Exit.match(got.exit, { onSuccess: () => "", onFailure: () => String(Option.getOrUndefined(Exit.findErrorOption(got.exit))?.message ?? "a defect") })
    if (want.report === "answer") {
      if (failed !== "" || got.written.join("|") !== "the answer") wrong.push(name + ": no single answer: wrote " + got.written.join("|") + " " + failed)
    } else {
      const report = "the worker failed: agy was started " + want.starts + " times on this task and " + want.report
      if (!failed.includes(report)) wrong.push(name + ': no single failure "' + report + '": ' + Option.getOrElse(Option.liftPredicate(failed, (said) => said !== ""), () => "answered " + got.written.join("|")))
      if (got.written.length !== 0) wrong.push(name + ": wrote " + got.written.join("|") + " as well")
      if (got.openAtEnd !== 0) wrong.push(name + ": " + got.openAtEnd + " agy left")
    }
    return wrong
  })

describe("agy's restarts mid-task", () => {
  effectTest(
    "agy that dies after a new cell on every run is started at most AGY_RUNS_PER_TASK times, and the task fails once with no agy left",
    Effect.gen(function* () {
      expect(expected(["A"])).toEqual({ starts: Model.AGY_RUNS_PER_TASK, report: "a task runs on agy at most " + Model.AGY_RUNS_PER_TASK + " times" })
      expect(yield* breaches(["A"])).toEqual([])
    }),
    hangGuard("in-memory"),
  )

  effectTest(
    "agy that dies once or twice, after work or not, and then ends reports its answer once",
    Effect.gen(function* () {
      for (const sequence of [["A", "E"], ["B", "B", "E"], ["A", "R", "E"], ["A", "B", "A", "E"]] as const) expect(yield* breaches(sequence)).toEqual([])
    }),
    hangGuard("in-memory"),
  )

  effectTest(
    "the law: over every sequence of up to five runs and seeded longer ones, agy starts at most AGY_RUNS_PER_TASK times and the task ends with exactly one report, its row settled",
    Effect.gen(function* () {
      const wrong = yield* Effect.forEach([...sequences(5), ...longer(150)], breaches)
      expect(wrong.flat().slice(0, 10)).toEqual([])
    }),
    hangGuard("generated-schedule"),
  )

  effectTest(
    "the runs that give a task its background results count toward its AGY_RUNS_PER_TASK: a task that took four starts gets four more for its result, then fails once",
    Effect.gen(function* () {
      const got = yield* playWithResult(["A", "A", "A", "E", "A"])
      expect(got).toEqual({
        first: true,
        firstStarts: 4,
        starts: Model.AGY_RUNS_PER_TASK,
        failed: expect.stringContaining("the worker failed: agy was started " + Model.AGY_RUNS_PER_TASK + " times on this task and a task runs on agy at most " + Model.AGY_RUNS_PER_TASK + " times"),
      })
    }),
    hangGuard("in-memory"),
  )
})
