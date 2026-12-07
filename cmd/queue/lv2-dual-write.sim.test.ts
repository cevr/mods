// LV-2 (cmd/queue): queue edits (`set`, `upsert`, `remove`) and form answers
// dual-write `queue.set` and `queue.answer` LogRecord v1 entries alongside the
// queue store, refused calls emit 0 records, and `foldLogRecords` matches
// `QUEUE.get` after every step.
import { Effect, Option, Schema } from "effect"
import { formOf } from "@dotfiles/opencode-queue/answer"
import { QUEUE, Snapshot } from "@dotfiles/opencode-queue/queue"
import { foldObserved, type Lv2QueueItem, type Lv2QueueSnapshot, makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { decodeValidLogRecord } from "../../mods/log-view/lv2-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/queue/lv2-dual-write.sim.test.ts")

const WORK = "/scratch/lv2-queue"
const decodeSnapshot = Schema.decodeUnknownSync(Snapshot)

const storeProjection = (snap: Snapshot): Lv2QueueSnapshot => ({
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
  "LV-2 (cmd/queue): valid queue edits and owner form answers dual-write LogRecords matching QUEUE.get after every step; refused edits emit 0 records",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const collector = makeLogCollector()
      const world = World.make({ seed, script: () => World.say("ok") })
      yield* world.load(Plugins.queue(), { directory: WORK })
      yield* world.load(Plugins.questions, { directory: WORK })
      yield* world.load(collector.plugin, { directory: WORK })

      const root = yield* world.session(WORK, { title: "Queue dual-write" })
      const idle = () => Option.exists(Option.fromUndefinedOr(world.sessions.get(root)), (s) => !s.running)
      const readLive = Effect.map(world.rpc(QUEUE.id, "get", { sessionID: root }), (raw) =>
        storeProjection(decodeSnapshot(raw)),
      )

      // Open q1 so an ask-carrying queue item is valid.
      expect(
        (yield* world.tool(root, "ask_user_async", {
          questions: [{ question: "Approve rollout?", assume: "wait" }],
        })).error,
      ).toBe(false)

      const countAfterAsk = collector.explicitRecordsIn(world).length

      // Refused call (unknown ask q99) must emit 0 new LogRecords and leave revision 0.
      const refusedUnknownAsk = yield* world.tool(root, "queue", {
        set: [{ id: "bad", text: "Bad ask", state: "needs-you", ask: "q99" }],
      })
      expect(refusedUnknownAsk.output).toContain("q99")
      expect((yield* readLive).revision).toBe(0)
      expect(collector.explicitRecordsIn(world).length).toBe(countAfterAsk)

      // Step 1: set two items (one plain, one ask-carrying).
      const setRes = yield* world.tool(root, "queue", {
        set: [
          { id: "build", text: "Compile bundle", state: "running" },
          { id: "gate", text: "Approve rollout", state: "needs-you", ask: "q1" },
        ],
      })
      expect(setRes.error).toBe(false)
      const live1 = yield* readLive
      expect(live1.revision).toBe(1)

      const explicit1 = collector.explicitRecordsIn(world)
      expect(explicit1.length).toBeGreaterThan(countAfterAsk)
      for (const rec of explicit1) {
        expect(Option.isSome(decodeValidLogRecord(rec))).toBe(true)
      }
      expect(Option.fromUndefinedOr(foldObserved(collector.recordsIn(world)).queues[root])).toEqual(Option.some(live1))

      // Step 2: owner answers item "build" via the host form -> emits queue.answer.
      const form = formOf(root, { id: "build", text: "Compile bundle" })
      const formID = yield* world.form.create(root, form)
      yield* world.form.reply(formID, { [`queue:${root}:build`]: "Done / no longer needed" })
      yield* world.until(idle, 60_000)

      const live2 = yield* readLive
      expect(Option.fromUndefinedOr(foldObserved(collector.recordsIn(world)).queues[root])).toEqual(Option.some(live2))

      // Step 3: upsert + remove -> revision advances, fold still matches QUEUE.get.
      const patchRes = yield* world.tool(root, "queue", {
        upsert: [{ id: "gate", state: "done" }],
        remove: ["build"],
      })
      expect(patchRes.error).toBe(false)
      const live3 = yield* readLive
      expect(Option.fromUndefinedOr(foldObserved(collector.recordsIn(world)).queues[root])).toEqual(Option.some(live3))
    }),
)
