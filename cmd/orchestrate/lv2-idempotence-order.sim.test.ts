// LV-2 T6 (live plugin emission on World): a retried tool call with the same
// `callID` (`world.toolAgain`) yields one record, and consecutive calls at the
// same millisecond carry strictly increasing `seq` numbers so `foldLogRecords`
// orders them deterministically without wall-clock ties.
import { Array as Arr, Effect, Option, Schema } from "effect"
import {
  decodeOrderedEnvelope,
  foldObserved,
  makeLogCollector,
} from "../../mods/log-view/lv2-laws.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { boot, ORCHESTRATE, WORK } from "./orch-tools-world.ts"
import * as Plugins from "../../sim/plugins.ts"

const { seeded } = simulationRunner("cmd/orchestrate/lv2-idempotence-order.sim.test.ts")
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

seeded(
  "T6: retried tool calls (same callID) emit one LogRecord, and same-millisecond calls carry monotonic seq that folds deterministically",
  ({ seed, expect }) =>
    Effect.gen(function* () {
      const collector = makeLogCollector()
      const run = yield* boot(seed, true, { unitsAnswer: true })
      yield* run.world.load(Plugins.queue(), { directory: WORK })
      yield* run.world.load(Plugins.questions, { directory: WORK })
      yield* run.world.load(collector.plugin, { directory: WORK })

      const root = yield* run.world.session(WORK, { title: "T6 root" })

      // 1. Retried tool call with the exact same (messageID, callID): yields 1 record, not 2.
      const retrySpec = { messageID: "msg_retry_q", callID: "call_retry_q" }
      const firstTry = yield* run.world.toolAgain(root, retrySpec, "queue", {
        set: [{ id: "r1", text: "Retryable step", state: "running" }],
      })
      const secondTry = yield* run.world.toolAgain(root, retrySpec, "queue", {
        set: [{ id: "r1", text: "Retryable step", state: "running" }],
      })
      expect(firstTry.error).toBe(false)
      expect(secondTry.error).toBe(false)

      const afterRetryRecords = collector.explicitRecordsIn(run.world)
      expect(afterRetryRecords).toHaveLength(1)

      // 2. Two non-commuting calls in the same session at the exact same virtual millisecond (world.now() unchanged).
      const msBefore = run.world.now()
      const callA = yield* run.world.tool(root, ORCHESTRATE, { action: "lane", unit: "u-same-ms" })
      const callB = yield* run.world.tool(root, "queue", {
        set: [{ id: "r1", text: "Updated at same ms", state: "done" }],
      })
      const msAfter = run.world.now()
      expect(callA.error).toBe(false)
      expect(callB.error).toBe(false)
      expect(msAfter).toBe(msBefore)

      const allRecords = collector.explicitRecordsIn(run.world)
      expect(allRecords.length).toBeGreaterThanOrEqual(3)

      const envelopes = allRecords.flatMap((rec) => Option.toArray(decodeOrderedEnvelope(rec)))
      expect(envelopes).toHaveLength(allRecords.length)

      // Strictly increasing per-session seq breaks the identical wall-clock timestamp tie.
      for (let i = 1; i < envelopes.length; i += 1) {
        const pair = Option.all({ prev: Arr.get(envelopes, i - 1), curr: Arr.get(envelopes, i) })
        if (Option.isSome(pair)) {
          expect(pair.value.curr.seq).toBeGreaterThan(pair.value.prev.seq)
        }
      }

      const forward = foldObserved(allRecords)
      const reversed = foldObserved([...allRecords].toReversed())
      expect(encodeJson(reversed)).toBe(encodeJson(forward))
      expect(Option.fromUndefinedOr(forward.queues[root])).toEqual(
        Option.some({ revision: 2, items: [{ id: "r1", text: "Updated at same ms", state: "done" }] }),
      )
    }),
)
