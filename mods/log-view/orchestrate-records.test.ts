// Every call of one kernel cell shares the cell's message and call id. The orchestrate records made inside one cell
// are each their own record (their ids carry what the write made), and the same write made again (a host's retry)
// keeps its id, so the fold reads it once.
import { describe, expect } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { foldLogRecords } from "./fold.ts"
import { buildSubagentStartRecord, buildUnitLaneRecord } from "./orchestrate-records.ts"

const CELL = "call_cell"
const idOf = (record: Schema.Json): string => Option.getOrElse(Option.map(Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))(record), (each) => each.id), () => "")
let seq = 0
const nextSeq = () => Effect.sync(() => ++seq)

const start = (childID: string) =>
  buildSubagentStartRecord({ sessionID: "ses_root", callID: CELL, childID, agent: Option.some("worker"), description: Option.none(), step: Option.none(), status: "running" }, nextSeq)
const lane = (unit: string) =>
  buildUnitLaneRecord({ sessionID: "ses_root", callID: CELL, run: "run-1", unit, branch: "unit/" + unit, path: "/scratch/" + unit, purpose: Option.none() }, nextSeq)

describe("the records of one kernel cell", () => {
  it.effect("two subagents started in one cell are both running; the same start again is read once", () =>
    Effect.gen(function* () {
      const records = [yield* start("child-a"), yield* start("child-b"), yield* start("child-a")]
      expect(Object.keys(foldLogRecords(records).subagents).sort()).toEqual(["child-a", "child-b"])
      expect(new Set(records.map(idOf)).size).toBe(2)
    }),
  )

  it.effect("two lanes opened in one cell are two records; the same lane again is the same record", () =>
    Effect.gen(function* () {
      const records = [yield* lane("a"), yield* lane("b"), yield* lane("a")]
      expect(new Set(records.map(idOf)).size).toBe(2)
    }),
  )
})
