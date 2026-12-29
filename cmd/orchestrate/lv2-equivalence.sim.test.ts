// LV-2 T1 (Equivalence, the heart of row LV-2): over generated sequences of
// valid and refused tool calls in a simulated session (`orchestrate`, `subagent`
// start & background hand-back, `job.end`, `queue`, `ask_user_async` + answer &
// dismissal, `commitments`), the state folded from the log (`mods/log-view/fold.ts`
// `foldLogRecords`) equals the state read from the four existing stores (queue
// store, question sheet, commitments record, status table) after EVERY step.
//
// Stated refused-call rule: a refused tool call leaves NO LogRecord (0 records
// emitted) and leaves the folded state unchanged.
import { Array as Arr, Effect, Layer, Match, Option, Ref, Schema } from "effect"
import * as RecordFileLive from "@dotfiles/opencode-orchestrate/filestore/record-file"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import * as Reasons from "@dotfiles/opencode-orchestrate/reasons"
import { requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { QUESTIONS, Question } from "@dotfiles/opencode-questions/question"
import { QUEUE, Snapshot as QueueSnapshot } from "@dotfiles/opencode-queue/queue"
import { STATUS, Snapshot as StatusSnapshot } from "@dotfiles/opencode-status/status"
import * as MemoryRunner from "@dotfiles/opencode-wake/memory/runner"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import {
  decodeValidLogRecord,
  foldObserved,
  type Lv2JobEntry,
  type Lv2QueueItem,
  type Lv2QueueSnapshot,
  type Lv2QuestionRow,
  makeLogCollector,
} from "../../mods/log-view/lv2-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import { below, generator } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import {
  batchIn,
  boot,
  HAND_BACK,
  ORCHESTRATE,
  putDoc,
  recorded,
  requestHeadFor,
  stampOf,
  suffixOf,
  lawFor,
  WORK,
} from "./orch-tools-world.ts"
import type { RecordLayer } from "./server.ts"

const { seeded } = simulationRunner("cmd/orchestrate/lv2-equivalence.sim.test.ts")

const OpenQuestions = Schema.Struct({ questions: Schema.Array(Question) })
const decodeOpen = Schema.decodeUnknownSync(OpenQuestions)
const decodeQueue = Schema.decodeUnknownSync(QueueSnapshot)
const decodeStatus = Schema.decodeUnknownSync(StatusSnapshot)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface ComparableSlice {
  readonly queue: Lv2QueueSnapshot
  readonly openQuestions: ReadonlyArray<Lv2QuestionRow>
  readonly commitments: ReadonlyArray<{ readonly id: string; readonly title: string; readonly state: string }>
  readonly statusUnits: ReadonlyArray<{ readonly run: string; readonly unit: string; readonly state: string; readonly round: string }>
  readonly jobs: ReadonlyArray<Lv2JobEntry>
}

interface StepCheckpoint {
  readonly step: string
  readonly explicitCount: number
  readonly live: ComparableSlice
  readonly folded: ComparableSlice
}

const projectLiveQueue = (snap: QueueSnapshot): Lv2QueueSnapshot => ({
  revision: snap.revision,
  items: snap.items.map((item): Lv2QueueItem => ({
    id: item.id,
    text: item.text,
    state: item.state,
    ...Option.match(Option.fromUndefinedOr(item.ask), { onNone: () => ({}), onSome: (ask) => ({ ask }) }),
    ...Option.match(Option.fromUndefinedOr(item.answered), {
      onNone: () => ({}),
      onSome: (ans) => ({ answer: ans.answer }),
    }),
  })),
})

seeded(
  "T1: generated sequences of valid and refused tool calls fold step-by-step equal to all four existing stores; refused calls emit 0 records",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const collector = makeLogCollector()
      const recordRef = yield* MemoryRecord.empty
      const sharedRecord: RecordLayer = () =>
        Layer.mergeAll(MemoryRecord.layerOn(recordRef), Reasons.noEvidence, RecordFileLive.layer(Option.none()))
      const runner = MemoryRunner.empty()
      const expectedJobs: Array<Lv2JobEntry> = []
      const checkpoints: Array<StepCheckpoint> = []

      const run = yield* boot(seed, true, { unitsAnswer: true }, sharedRecord)
      yield* run.world.load(Plugins.queue(), { directory: WORK })
      yield* run.world.load(Plugins.questions, { directory: WORK })
      yield* run.world.load(Plugins.wake(run.world, runner), { directory: WORK, options: { backstop: "off" } })
      yield* run.world.load(collector.plugin, { directory: WORK })

      const root = yield* run.world.session(WORK, { title: "T1 Equivalence Root" })
      const random = generator(`lv2-t1-${seed}`)

      const captureCheckpoint = (step: string) =>
        Effect.gen(function* () {
          const explicit = collector.explicitRecordsIn(run.world)
          for (const rec of explicit) {
            expect(Option.isSome(decodeValidLogRecord(rec))).toBe(true)
          }
          const foldedState = foldObserved(collector.recordsIn(run.world))

          const liveQueue = projectLiveQueue(
            decodeQueue(yield* run.world.rpc(QUEUE.id, "get", { sessionID: root })),
          )
          const foldedQueue = Option.getOrElse(
            Option.fromUndefinedOr(foldedState.queues[root]),
            (): Lv2QueueSnapshot => ({ revision: 0, items: [] }),
          )

          const liveOpen: ReadonlyArray<Lv2QuestionRow> = decodeOpen(
            yield* run.world.rpc(QUESTIONS.id, "open", { sessionIDs: [root] }),
          ).questions.map((q) => ({ id: q.id, question: q.question, assume: q.assume }))
          const foldedOpen = Option.match(Option.fromUndefinedOr(foldedState.questions[root]), {
            onNone: (): ReadonlyArray<Lv2QuestionRow> => [],
            onSome: (sheet) => sheet.open,
          })

          const liveCommitSnap = (yield* Ref.get(recordRef)).snapshot
          const liveCommits = [...liveCommitSnap.commitments.values()].map((c) => ({
            id: c.id,
            title: c.title,
            state: c.state,
          }))
          const foldedCommits = Option.match(Option.fromUndefinedOr(foldedState.commitments[WORK]), {
            onNone: (): ReadonlyArray<{ readonly id: string; readonly title: string; readonly state: string }> => [],
            onSome: (s) => [...s.commitments.values()].map((c) => ({ id: c.id, title: c.title, state: c.state })),
          })

          const liveStatus = decodeStatus(yield* run.world.rpc(STATUS.id, "status", {}, WORK))
          const liveUnits = liveStatus.runs.flatMap((r) =>
            r.units.map((u) => ({ run: r.name, unit: u.unit, state: u.state, round: u.round })),
          )
          const foldedUnits = foldedState.statusTables.flatMap((rt) =>
            rt.table
              .split("\n")
              .slice(2)
              .filter((line) => line.trim() !== "")
              .map((line) => {
                const cells = line.split("|").map((c) => c.trim())
                return {
                  run: rt.name,
                  unit: Option.getOrElse(Arr.get(cells, 1), () => ""),
                  state: Option.getOrElse(Arr.get(cells, 2), () => ""),
                  round: Option.getOrElse(Arr.get(cells, 3), () => ""),
                }
              }),
          )

          checkpoints.push({
            step,
            explicitCount: explicit.length,
            live: {
              queue: liveQueue,
              openQuestions: liveOpen,
              commitments: liveCommits,
              statusUnits: liveUnits,
              jobs: [...expectedJobs],
            },
            folded: {
              queue: foldedQueue,
              openQuestions: foldedOpen,
              commitments: foldedCommits,
              statusUnits: foldedUnits,
              jobs: Object.values(foldedState.jobs),
            },
          })
        })

      const assertRefusedEmitsNothing = <A, E>(call: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const beforeCount = collector.explicitRecordsIn(run.world).length
          const beforeFold = encodeJson(foldObserved(collector.recordsIn(run.world)))
          const res = yield* call
          expect(collector.explicitRecordsIn(run.world).length).toBe(beforeCount)
          expect(encodeJson(foldObserved(collector.recordsIn(run.world)))).toBe(beforeFold)
          return res
        })

      // Step 1: ask two owner questions via ask_user_async + refused empty ask.
      const refusedAsk = yield* assertRefusedEmitsNothing(
        run.world.tool(root, "ask_user_async", { questions: [] }),
      )
      expect(refusedAsk.error).toBe(true)

      // The drop ask of c-alpha (added below), naming it as its field: his approving pick closes it.
      const title = `Dual-write batch-${below(random, 100)}`
      const qPrompt = `May I drop c-alpha: ${title}?`
      const asked = yield* run.world.tool(root, "ask_user_async", {
        questions: [
          { question: qPrompt, commitment: "c-alpha", options: [{ label: "Yes, drop c-alpha", closes: true }, { label: "No, keep c-alpha" }], assume: "No, keep c-alpha" },
          { question: "Keep telemetry?", assume: "yes" },
        ],
      })
      expect(asked.error).toBe(false)
      yield* captureCheckpoint("1_after_ask_user_async")

      // Step 2: queue valid set + refused unknown ask.
      const refusedQueue = yield* assertRefusedEmitsNothing(
        run.world.tool(root, "queue", {
          upsert: [{ id: "bad", text: "Invalid ask", state: "needs-you", ask: "q999" }],
        }),
      )
      expect(refusedQueue.output).toContain("q999")

      const qSet = yield* run.world.tool(root, "queue", {
        set: [
          { id: "task-1", text: `Build-${below(random, 50)}`, state: "running" },
          { id: "task-2", text: "Wait for owner", state: "needs-you", ask: "q1" },
        ],
      })
      expect(qSet.error).toBe(false)
      yield* captureCheckpoint("2_after_queue_set")

      // Step 3: commitments add + assign + refused release of nonexistent id.
      const cAdd = yield* run.world.tool(root, "commitments", {
        action: "add",
        source_kind: "plan-part",
        source_ref: "plan.md:7",
        parts: [{ id: "c-alpha", title }],
      })
      expect(cAdd.error).toBe(false)
      yield* captureCheckpoint("3a_after_commitments_add")

      const refusedCommit = yield* assertRefusedEmitsNothing(
        run.world.tool(root, "commitments", { action: "release", id: "c-nonexistent" }),
      )
      expect(refusedCommit.error).toBe(true)

      const cAssign = yield* run.world.tool(root, "commitments", {
        action: "assign",
        id: "c-alpha",
        owner_lane: "root",
      })
      expect(cAssign.error).toBe(false)
      yield* captureCheckpoint("3b_after_commitments_assign")

      // Step 4: answer q1, dismiss q2, decide commitment c-alpha on answered q1, mark queue done.
      yield* run.world.rpc(QUESTIONS.id, "answer", {
        sessionID: root,
        answers: [{ id: "q1", answer: "Yes, drop c-alpha", picked: 0 }],
      })
      yield* run.world.until(run.settled, 60_000)
      yield* run.world.rpc(QUESTIONS.id, "dismiss", { sessionID: root, id: "q2" })
      yield* captureCheckpoint("4a_after_question_answer_and_dismiss")

      const cDecide = yield* run.world.tool(root, "commitments", {
        action: "decide",
        id: "c-alpha",
        why: "the owner approved it",
        reason_class: "guarantee",
        referent: { kind: "owner-question", id: "q1" },
      })
      expect(cDecide.error).toBe(false)

      const qDone = yield* run.world.tool(root, "queue", {
        upsert: [{ id: "task-2", state: "done" }],
        remove: ["task-1"],
      })
      expect(qDone.error).toBe(false)
      yield* captureCheckpoint("4b_after_commitments_decide_and_queue_done")

      // Step 5: orchestrate lane -> subagent start & hand-back -> refused land (its request names no law) -> queued -> landed by the batch's run.
      const unitName = Match.value(below(random, 2)).pipe(
        Match.when(0, () => "unit-eq-a"),
        Match.orElse(() => "unit-eq-b"),
      )
      const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: unitName })
      expect(laned.error).toBe(false)
      yield* captureCheckpoint("5a_after_lane")

      const lanePath = suffixOf(laned.text)
      const h1 = requestHeadFor(unitName, 1)
      putDoc(run, unitName, requestName(1), `Head: ${h1}\n`, stampOf(run))
      const subStarted = yield* run.probe(root, "subagent", {
        agent: "implementor",
        step: { run: "repository", unit: unitName, round: 1 }, description: laneNote(lanePath),
        prompt: `${HAND_BACK} implementor ${unitName} r1: ready ${requestName(1)}`,
        background: true,
      })
      expect(subStarted.error).toBe(false)
      yield* run.world.until(run.settled, 60_000)
      yield* captureCheckpoint("5b_after_implementor_handback")

      const refusedLand = yield* assertRefusedEmitsNothing(
        run.probe(root, ORCHESTRATE, { action: "land", units: [unitName] }),
      )
      expect(refusedLand.error).toBe(true)

      putDoc(run, unitName, requestName(1), `Head: ${h1}\nLaw: ${lawFor(unitName)}\n`, stampOf(run))
      const queued = yield* run.probe(root, ORCHESTRATE, { action: "land", units: [unitName] })
      expect(queued.error).toBe(false)
      expect(run.logs.get(unitName)?.state).toBe("verify")
      yield* captureCheckpoint("5c_after_queued")

      yield* recorded(run, batchIn(queued.text))
      expect(run.logs.get(unitName)?.state).toBe("merged")
      // The run's records ride on the root's next call.
      expect((yield* run.probe(root, ORCHESTRATE, { action: "status" })).error).toBe(false)
      yield* captureCheckpoint("5d_after_landed")

      // Step 6: background job end via cmd/wake.
      const jobCmd = "echo ok; exit 0"
      const jobStarted = yield* run.world.tool(root, "job", { command: jobCmd, note: "eq job" })
      expect(jobStarted.error).toBe(false)
      const jobEntry = Arr.head([...runner.jobs.values()])
      if (Option.isSome(jobEntry)) {
        const jid = jobEntry.value.spec.id
        MemoryRunner.running(runner, jid, run.world.now())
        yield* run.world.advance(500)
        MemoryRunner.ended(runner, jid, 0, run.world.now())
        yield* run.world.rpc(WAKES.id, "due", { id: jid })
        yield* run.world.until(run.settled, 60_000)
        expectedJobs.push({ jobID: jid, command: jobCmd, exit: 0, status: "exited" })
      }
      yield* captureCheckpoint("6_after_job_end")

      // Assert dual-write emitted records and every step's folded state equals all four live stores.
      expect(checkpoints).toHaveLength(11)
      for (const cp of checkpoints) {
        expect([cp.step, cp.folded]).toEqual([cp.step, cp.live])
      }
    }),
)
