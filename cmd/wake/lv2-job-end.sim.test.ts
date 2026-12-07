// LV-2 (cmd/wake): a finished background job writes a `job.end` LogRecord v1 on
// its synthetic completion letter alongside OpenCodeStore, and `foldLogRecords`
// records the finished job.
import { test } from "bun:test"
import { Array as Arr, Effect, Option, Schema } from "effect"
import * as MemoryRunner from "@dotfiles/opencode-wake/memory/runner"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { foldObserved, makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { JobEndRecord } from "../../mods/log-view/record.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/wake/lv2-job-end.sim.test.ts")

const WORK = "/scratch/lv2-wake"
const CMD = "echo build-start; exit 4"
const decodeJobEnd = Schema.decodeUnknownOption(JobEndRecord)

seeded(
  "LV-2 (cmd/wake): a finished job attaches a job.end LogRecord v1 to its synthetic letter and folds into jobs state",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const collector = makeLogCollector()
      const runner = MemoryRunner.empty()
      const world = World.make({ seed, script: () => World.say("Woke on job end.") })
      yield* world.load(Plugins.wake(world, runner), { directory: WORK, options: { backstop: "off" } })
      yield* world.load(collector.plugin, { directory: WORK })

      const root = yield* world.session(WORK, { title: "Wake job root" })
      const idle = () => Option.exists(Option.fromUndefinedOr(world.sessions.get(root)), (s) => !s.running)

      // Refused job call (empty command) leaves no LogRecord.
      const badJob = yield* world.tool(root, "job", { command: "   ", note: "invalid" })
      expect(badJob.error).toBe(true)
      expect(collector.explicitRecordsIn(world)).toEqual([])

      const started = yield* world.tool(root, "job", { command: CMD, note: "check exit 4" })
      expect(started.error).toBe(false)

      const launched = Arr.findFirst([...runner.jobs.values()], (job) => job.spec.command === CMD)
      expect(Option.isSome(launched)).toBe(true)
      const jobID = Option.match(launched, { onNone: () => "", onSome: (j) => j.spec.id })

      MemoryRunner.running(runner, jobID, world.now())
      yield* world.advance(1_000)
      MemoryRunner.ended(runner, jobID, 4, world.now())
      yield* world.rpc(WAKES.id, "due", { id: jobID })
      yield* world.until(idle, 60_000)

      const jobEnds = collector
        .explicitRecordsIn(world)
        .flatMap((rec) => Option.toArray(decodeJobEnd(rec)))
      expect(jobEnds).toHaveLength(1)
      expect(jobEnds[0]).toMatchObject({
        v: 1,
        t: "job.end",
        jobID,
        command: CMD,
        exit: 4,
      })

      const folded = foldObserved(collector.recordsIn(world))
      expect(Option.fromUndefinedOr(folded.jobs[jobID])).toEqual(
        Option.some({
          jobID,
          command: CMD,
          exit: 4,
          status: Option.match(Arr.head(jobEnds), { onNone: () => "", onSome: (r) => r.status }),
        }),
      )
    }),
)

test.todo(
  "LV-2 open question (cmd/wake): should ephemeral wake / monitor / wake_cancel timer tool calls also emit wake.* LogRecord v1 variants, or does cmd/wake emit only job.end per plan.md §7.2?",
)
