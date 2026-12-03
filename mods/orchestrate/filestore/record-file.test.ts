// The retention index's rule (../retention-index.ts): an entry names the sessions whose lost answer holds a key and those
// whose answer did not read whole; it is fresh until its record is marked changed after it was written, by any
// writer's mark (filestore/record-file.ts), and a record never marked (in memory) leaves it fresh.
import { describe, expect, test } from "bun:test"
import { Effect, FileSystem, Option } from "effect"
import { hostServices } from "../../../sim/host-services.ts"
import { simulationTest } from "../../../sim/seed.ts"
import { type Entry, freshOf, indexOf } from "../retention-index.ts"
import * as RecordFile from "./record-file.ts"

const entry = (at: number): Entry => ({ location: "/work/a", sessions: [], unread: [], at })

describe("the retention index", () => {
  test("names the sessions whose answer holds a key, and those whose answer did not read whole, once each", () => {
    const answers = new Map([
      ["ses_a", { keys: ["commitment:c1"], complete: true }],
      ["ses_b", { keys: [], complete: true }],
      ["ses_c", { keys: [], complete: false }],
    ])
    expect(indexOf(["ses_a", "ses_b", "ses_c", "ses_a"], (id) => answers.get(id) ?? { keys: [], complete: false })).toEqual({ sessions: ["ses_a"], unread: ["ses_c"] })
  })

  test("an entry is fresh until its record is marked changed after it", () => {
    expect([freshOf(entry(100), Option.none()), freshOf(entry(100), Option.some(100)), freshOf(entry(100), Option.some(101))]).toEqual([true, true, false])
  })

})

simulationTest("a writer's mark is what a reader sees as the record's change", Effect.scoped(
      Effect.gen(function* () {
        const record = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "retention-index-" })}/record.db`
        const before = yield* RecordFile.changedAt(record)
        yield* RecordFile.touch(record)
        const after = yield* RecordFile.changedAt(record)
        expect([Option.isNone(before), Option.isSome(after)]).toEqual([true, true])
      }),
    ).pipe(Effect.provide(hostServices)))
