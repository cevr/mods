// LV-2b (cmd/wake; mods/log-view/SPEC.md, section LV-2b): a job's end, folded from the records, is the end the runner read.
//
// Over generated endings, the fold of the records gives each finished job as the runner's own read says it ended: its
// id, its command, its exit code and how it ended.
// - Ended on an exit code (the command's own, or 127 for one that never started): a kept guard, green today.
// - Ended by a signal (its timeout, the owner's kill): the runner reads no exit code, and the fold must still give the
//   job's end (red while the letter of such an end carries no record).
// Whether the fold must give the WHOLE JobRecord is the plan's open question (the todo).
import { test } from "bun:test"
import { Array as Arr, Data, Effect, Option } from "effect"
import * as MemoryRunner from "@dotfiles/opencode-wake/memory/runner"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { jsonOf, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/wake/lv2b-job-end.sim.test.ts")

const WORK = "/scratch/lv2b-wake"

/** How a job ends. */
type Ending = Data.TaggedEnum<{
  Exited: { readonly code: number }
  TimedOut: {}
  Killed: {}
  NeverStarted: {}
}>
const Ending = Data.taggedEnum<Ending>()

/** ORACLE (a table): the exit code and the status each ending reads as; no code is -1. */
const outcomeOf = Ending.$match({
  Exited: ({ code }) => ({ exit: code, status: "exited" }),
  TimedOut: () => ({ exit: -1, status: "timed-out" }),
  Killed: () => ({ exit: -1, status: "killed" }),
  NeverStarted: () => ({ exit: 127, status: "exited" }),
})

type Kinds = Arr.NonEmptyReadonlyArray<(at: number, seed: number) => Ending>
const ON_A_CODE: Kinds = [(at, seed) => Ending.Exited({ code: (seed + at) % 5 }), () => Ending.NeverStarted(), (at, seed) => Ending.Exited({ code: seed * 7 + at })]
const BY_A_SIGNAL: Kinds = [() => Ending.TimedOut(), () => Ending.Killed(), (at, seed) => Ending.Exited({ code: (seed + at) % 3 })]

/** Four endings of `kinds`, in an order the seed picks. */
const endingsOf = (kinds: Kinds, seed: number): ReadonlyArray<Ending> =>
  Arr.makeBy(4, (at) => Option.getOrElse(Arr.get(kinds, (seed + at) % kinds.length), () => Arr.headNonEmpty(kinds))(at, seed))

type Expect = Parameters<Parameters<typeof seeded>[1]>[0]["expect"]

const law = (kinds: Kinds, seed: number, expect: Expect) =>
  Effect.gen(function* () {
    const collector = makeLogCollector()
    const runner = MemoryRunner.empty()
    const world = World.make({ seed, script: () => World.say("Woke on job end.") })
    yield* world.load(Plugins.wake(world, runner), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(collector.plugin, { directory: WORK })
    const root = yield* world.session(WORK, { title: "LV-2b jobs" })
    const idle = () => Option.exists(Option.fromUndefinedOr(world.sessions.get(root)), (session) => !session.running)
    const expected: Record<string, { readonly jobID: string; readonly command: string; readonly exit: number; readonly status: string }> = {}

    yield* Effect.forEach(
      endingsOf(kinds, seed),
      (ending, at) =>
        Effect.gen(function* () {
          const command = `echo job-${at}; run --seed ${seed}`
          expect((yield* world.tool(root, "job", { command, note: `ending ${ending._tag}` })).error).toBe(false)
          const launched = yield* Effect.orDie(Effect.fromOption(Arr.findFirst([...runner.jobs.values()], (job) => job.spec.command === command)))
          const jobID = launched.spec.id
          MemoryRunner.running(runner, jobID, world.now())
          yield* world.advance(1_000)
          yield* Ending.$match(ending, {
            Exited: ({ code }) => Effect.sync(() => MemoryRunner.ended(runner, jobID, code, world.now())),
            TimedOut: () => Effect.sync(() => MemoryRunner.timedOut(runner, jobID, world.now())),
            // The owner's kill from the UI: the memory runner ends the job as killed, at the clock's time.
            Killed: () => Effect.asVoid(world.rpc(WAKES.id, "kill", { sessionID: root, id: jobID })),
            NeverStarted: () => Effect.sync(() => MemoryRunner.spawnFailed(runner, jobID, world.now())),
          })
          yield* world.rpc(WAKES.id, "due", { id: jobID })
          yield* world.until(idle, 60_000)
          // The runner's own read: the job ended, on this command.
          expect([launched.run.state, launched.spec.command]).toEqual(["ended", command])
          expected[jobID] = { jobID, command, ...outcomeOf(ending) }
          expect(jsonOf(storesObserved(collector.recordsIn(world)).jobs)).toEqual(jsonOf(expected))
        }),
      { discard: true, concurrency: 1 },
    )
    expect(Object.keys(expected)).toHaveLength(4)
  })

seeded("LV-2b (job end, on an exit code): after every job's end, the fold of the records gives each finished job as the runner read its end (id, command, exit, status)", ({ seed, expect }) =>
  law(ON_A_CODE, seed, expect),
)

seeded("LV-2b (job end, by a signal): a job its timeout or the owner's kill ended folds from the records as the runner read its end, like one that exited", ({ seed, expect }) =>
  law(BY_A_SIGNAL, seed, expect),
)

test.todo(
  "LV-2b open question (job record): must the fold of the records give the runner's WHOLE JobRecord (spec, run with its start, end, signal and disposition, log, drip, unit, delivery slot), or only the job's end (id, command, exit, status) that plan 7.2 names?",
)
