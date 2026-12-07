// LV-2 T6 (pure fold law in mods/log-view): same-millisecond records within a
// session order deterministically by `seq` (no wall-clock tie hazard), and
// duplicate `callID` / `id` records fold idempotently once.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Option, type Random, Schema } from "effect"
import { below, generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import { decodeValidLogRecord, foldObserved } from "./lv2-laws.ts"

const SAME_MS = "2026-12-07T15:00:00.000Z"
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const shuffle = <A>(random: Random.Random, items: ReadonlyArray<A>): ReadonlyArray<A> => {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = below(random, i + 1)
    const picked = Option.all({ a: Arr.get(copy, i), b: Arr.get(copy, j) })
    if (Option.isSome(picked)) {
      copy[i] = picked.value.b
      copy[j] = picked.value.a
    }
  }
  return copy
}

describe("LV-2 T6 fold ordering & idempotence laws", () => {
  Seed.simulationTest(
    "T6a (pure fold): generated same-millisecond pairs and sequences in one session fold deterministically by seq regardless of input order",
    Effect.sync(() => {
      const random = generator("lv2-t6-same-ms")

      for (let trial = 0; trial < 20; trial += 1) {
        const sid = `ses_order_${trial}`
        const firstTitle = `First-${below(random, 1000)}`
        const secondTitle = `Second-${below(random, 1000) + 1000}`

        const qSet1: Schema.Json = {
          v: 1,
          t: "queue.set",
          id: `rec_${sid}_1`,
          callID: `call_${sid}_1`,
          sessionID: sid,
          seq: 1,
          rev: 1,
          items: [{ id: "slot", title: firstTitle, state: "next" }],
          at: SAME_MS,
        }
        const qSet2: Schema.Json = {
          v: 1,
          t: "queue.set",
          id: `rec_${sid}_2`,
          callID: `call_${sid}_2`,
          sessionID: sid,
          seq: 2,
          rev: 2,
          items: [{ id: "slot", title: secondTitle, state: "done" }],
          at: SAME_MS,
        }
        const askQ: Schema.Json = {
          v: 1,
          t: "question.ask",
          id: `rec_${sid}_3`,
          callID: `call_${sid}_3`,
          sessionID: sid,
          seq: 3,
          asked: [{ id: "q1", question: "Keep?", assume: "yes", askedAt: SAME_MS }],
          at: SAME_MS,
        }
        const withdrawQ: Schema.Json = {
          v: 1,
          t: "question.withdraw",
          id: `rec_${sid}_4`,
          callID: `call_${sid}_4`,
          sessionID: sid,
          seq: 4,
          ids: ["q1"],
          at: SAME_MS,
        }

        const ordered: ReadonlyArray<Schema.Json> = [qSet1, qSet2, askQ, withdrawQ]
        for (const rec of ordered) {
          expect(Option.isSome(decodeValidLogRecord(rec))).toBe(true)
        }

        const forward = foldObserved(ordered)
        const reversed = foldObserved([...ordered].toReversed())
        const permuted = foldObserved(shuffle(random, ordered))

        expect(Option.fromUndefinedOr(forward.queues[sid])).toEqual(
          Option.some({ revision: 2, items: [{ id: "slot", text: secondTitle, state: "done" }] }),
        )
        expect(Option.map(Option.fromUndefinedOr(forward.questions[sid]), (s) => ({ open: s.open, withdrawn: s.withdrawn }))).toEqual(
          Option.some({ open: [], withdrawn: ["q1"] }),
        )
        expect(encodeJson(reversed)).toBe(encodeJson(forward))
        expect(encodeJson(permuted)).toBe(encodeJson(forward))
      }
    }),
  )

  Seed.simulationTest(
    "T6b (pure fold): duplicate callID / id records from a retried call fold once without double-applying",
    Effect.sync(() => {
      const sid = "ses_idem_1"
      const askOnce: Schema.Json = {
        v: 1,
        t: "question.ask",
        id: "rec_retry_call_1",
        callID: "call_retry_1",
        sessionID: sid,
        seq: 1,
        asked: [{ id: "q1", question: "Proceed?", assume: "wait", askedAt: SAME_MS }],
        at: SAME_MS,
      }
      expect(Option.isSome(decodeValidLogRecord(askOnce))).toBe(true)

      const single = foldObserved([askOnce])
      const duplicated = foldObserved([askOnce, askOnce])
      expect(encodeJson(duplicated)).toBe(encodeJson(single))
      expect(Option.map(Option.fromUndefinedOr(duplicated.questions[sid]), (s) => s.open.map((q) => q.id))).toEqual(
        Option.some(["q1"]),
      )
    }),
  )
})
