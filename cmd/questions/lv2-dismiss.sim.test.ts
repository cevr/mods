// LV-2 T3: TUI question dismissal writes one silent `question.dismiss` LogRecord,
// wakes no idle session (0 assistant turns), and folds to closed-by-dismissal
// unless owed under `decider/owed.ts`.
import { test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { Closing, closes } from "../../decider/owed.ts"
import { foldObserved, makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { QuestionDismissRecord } from "../../mods/log-view/record.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/questions/lv2-dismiss.sim.test.ts")

const DIRECTORY = "/scratch/lv2-dismiss"
const OpenAnswer = Schema.Struct({
  questions: Schema.Array(Schema.Struct({ sessionID: Schema.String, id: Schema.String })),
})
const RpcReply = Schema.Struct({ ok: Schema.Boolean })
const decodeOpen = Schema.decodeUnknownSync(OpenAnswer)
const decodeReply = Schema.decodeUnknownSync(RpcReply)
const decodeDismissRecord = Schema.decodeUnknownOption(QuestionDismissRecord)

const openIdsIn = (world: World.World, sessionID: string) =>
  Effect.map(world.rpc(QUESTIONS.id, "open", { sessionIDs: [sessionID] }), (raw) =>
    decodeOpen(raw).questions.map((q) => q.id),
  )

const assistantTurnsIn = (world: World.World, sessionID: string): number =>
  world.messages(sessionID).filter((msg) => msg.type === "assistant").length

const dismissRecordsIn = (records: ReadonlyArray<Schema.Json>) =>
  records.flatMap((rec) => Option.toArray(decodeDismissRecord(rec)))

seeded(
  "T3a: TUI dismissal of an unowed question writes exactly one question.dismiss record, wakes no idle session, and folds to closed-by-dismissal",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const collector = makeLogCollector()
      const world = World.make({ seed, script: () => World.say("unexpected wake") })
      yield* world.load(Plugins.queue(), { directory: DIRECTORY })
      yield* world.load(Plugins.questions, { directory: DIRECTORY })
      yield* world.load(collector.plugin, { directory: DIRECTORY })

      const root = yield* world.session(DIRECTORY, { title: "Dismiss unowed" })
      const asked = yield* world.tool(root, "ask_user_async", {
        questions: [{ question: "Switch theme?", assume: "keep current" }],
      })
      expect(asked.error).toBe(false)
      expect(yield* openIdsIn(world, root)).toEqual(["q1"])
      expect(assistantTurnsIn(world, root)).toBe(0)

      const reply = decodeReply(yield* world.rpc(QUESTIONS.id, "dismiss", { sessionID: root, id: "q1" }))
      expect(reply.ok).toBe(true)
      expect(yield* openIdsIn(world, root)).toEqual([])

      // Idle session must NOT wake (0 assistant turns, not running).
      expect(assistantTurnsIn(world, root)).toBe(0)
      expect(Option.exists(Option.fromUndefinedOr(world.sessions.get(root)), (s) => !s.running)).toBe(true)

      const explicit = collector.explicitRecordsIn(world)
      const dismisses = dismissRecordsIn(explicit)
      expect(dismisses).toHaveLength(1)
      expect(dismisses[0]).toMatchObject({
        v: 1,
        t: "question.dismiss",
        sessionID: root,
        ids: ["q1"],
        dismissed: true,
      })

      const folded = foldObserved(collector.recordsIn(world))
      const sheet = Option.fromUndefinedOr(folded.questions[root])
      expect(Option.map(sheet, (s) => ({ open: s.open.map((q) => q.id), dismissed: s.dismissed }))).toEqual(
        Option.some({ open: [], dismissed: ["q1"] }),
      )
    }),
)

seeded(
  "T3b: TUI dismissal of an owed question (decider/owed.ts) writes one question.dismiss record, wakes no idle session, and folds to staying open",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      expect(
        closes(
          { id: "q1", prompt: "Ship now?", assume: "hold", refs: [], askedAt: 1_000, lastAskedAt: 1_000, asks: 1, blocks: ["item-1"] },
          Closing.cases.dismissed.make({}),
        ),
      ).toBe(false)

      const collector = makeLogCollector()
      const world = World.make({ seed, script: () => World.say("unexpected wake") })
      yield* world.load(Plugins.queue(), { directory: DIRECTORY })
      yield* world.load(Plugins.questions, { directory: DIRECTORY })
      yield* world.load(collector.plugin, { directory: DIRECTORY })

      const root = yield* world.session(DIRECTORY, { title: "Dismiss owed" })
      const asked = yield* world.tool(root, "ask_user_async", {
        questions: [{ question: "Ship now?", assume: "hold" }],
      })
      expect(asked.error).toBe(false)

      const queued = yield* world.tool(root, "queue", {
        set: [{ id: "item-1", text: "Wait on ship approval", state: "needs-you", ask: "q1" }],
      })
      expect(queued.error).toBe(false)
      expect(yield* openIdsIn(world, root)).toEqual(["q1"])
      expect(assistantTurnsIn(world, root)).toBe(0)

      const reply = decodeReply(yield* world.rpc(QUESTIONS.id, "dismiss", { sessionID: root, id: "q1" }))
      expect(reply.ok).toBe(false)
      expect(yield* openIdsIn(world, root)).toEqual(["q1"])
      expect(assistantTurnsIn(world, root)).toBe(0)

      const dismisses = dismissRecordsIn(collector.explicitRecordsIn(world))
      expect(dismisses).toHaveLength(1)
      expect(dismisses[0]).toMatchObject({
        v: 1,
        t: "question.dismiss",
        sessionID: root,
        ids: ["q1"],
        dismissed: false,
      })

      const folded = foldObserved(collector.recordsIn(world))
      const sheet = Option.fromUndefinedOr(folded.questions[root])
      expect(Option.map(sheet, (s) => ({ open: s.open.map((q) => q.id), dismissed: s.dismissed }))).toEqual(
        Option.some({ open: ["q1"], dismissed: [] }),
      )
    }),
)

test.todo(
  "LV-2 open question (cmd/questions): do plugin-originated RPC questions (QUESTIONS.askFor, QUESTIONS.withdrawFor, QUESTIONS.put) also emit question.ask / question.withdraw synthetic LogRecords, or only agent ask_user_async tool calls?",
)
