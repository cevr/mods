// The teeth of the batch law's conformance (cmd/wake/automation-batch.sim.test.ts): a run as automation-laws.ts
// `batchTrace` turns it into a trace of mods/wake/Batch.tla conforms when rows due together share a message, also
// with a stop after the delivery or over the due times; a run that sends a message per row, names a row twice,
// leaves an owed row out of its batch or stops twice in a row is no behaviour of the spec.
// @reads mods/wake/Batch.tla mods/wake/Batch.cfg
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { conformTo } from "../../tests/spec-trace.ts"
import { type BatchEvent, batchTrace } from "./automation-laws.ts"

const status = (events: ReadonlyArray<BatchEvent>) => Effect.map(conformTo("mods/wake/Batch.tla", "mods/wake/Batch.cfg", batchTrace(events)), (found) => found.status)

describe("mods/wake/Batch.tla, as a batch law's run is read", () => {
  it.effect.layer(BunServices.layer)("a batched run conforms; a message per row, a row named twice, an owed row left out or a doubled stop does not", () =>
    Effect.gen(function* () {
      expect({
        batched: yield* status([{ type: "message", rows: ["a", "b"], ticks: 1 }, { type: "message", rows: ["c"], ticks: 2 }]),
        reloaded: yield* status([{ type: "message", rows: ["a", "b"], ticks: 1 }, { type: "stop" }, { type: "start" }, { type: "message", rows: ["c"], ticks: 2 }]),
        caughtUp: yield* status([{ type: "stop" }, { type: "start" }, { type: "message", rows: ["a", "b", "c"], ticks: 2 }]),
        perRow: yield* status([{ type: "message", rows: ["a"], ticks: 1 }, { type: "message", rows: ["b"], ticks: 1 }, { type: "message", rows: ["c"], ticks: 2 }]),
        twice: yield* status([{ type: "message", rows: ["a", "b"], ticks: 1 }, { type: "stop" }, { type: "start" }, { type: "message", rows: ["a", "b", "c"], ticks: 2 }]),
        leftOut: yield* status([{ type: "message", rows: ["a", "b"], ticks: 2 }, { type: "message", rows: ["c"], ticks: 2 }]),
        doubledStop: yield* status([{ type: "stop" }, { type: "stop" }]),
      }).toEqual({ batched: "conforms", reloaded: "conforms", caughtUp: "conforms", perRow: "mismatch", twice: "mismatch", leftOut: "mismatch", doubledStop: "mismatch" })
    }),
  )
})
