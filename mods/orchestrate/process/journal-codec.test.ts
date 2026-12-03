// The journal reads back every write it keeps: one codec for every kind the client sends (`LedgerWrite`, the union
// `callOf` turns into the binary's calls), proved by writes generated from that same union, every case among them,
// journaled and read back equal. A line that does not read is counted and kept aside in `<journal>.bad`; only a
// torn last line is skipped.
import { describe, expect } from "bun:test"
import { Arbitrary, Effect, FileSystem, Option, Schema } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { LedgerWrite } from "../ledger-store.ts"
import * as LedgerJournal from "./ledger-journal.ts"

describe("the journal's one codec", () => {
  platformTest(
    "every write kind the client can keep, generated from its union, is read back equal",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-journal-codec-" })
      const writes = yield* Arbitrary.sampleEffect(Arbitrary.schema(LedgerWrite), { count: 400, seed: 7 })
      const journal = yield* LedgerJournal.at(`${dir}/journal.jsonl`)
      const kept = writes.map((write, n): LedgerJournal.Kept => ({ k: "kept", id: `w${n}`, cwd: dir, write }))
      yield* journal.keep(kept)
      const loaded = yield* journal.load
      // Equal as the union's values: a number's sign of zero is no part of a write (JSON, the binary's wire, has none).
      const same = Schema.toEquivalence(LedgerJournal.Kept)
      const differ = kept.flatMap((each, n) =>
        Option.match(Option.filter(Option.fromUndefinedOr(loaded.pending.at(n)), (read) => same(each, read)), { onSome: () => [], onNone: () => [{ wrote: each, read: loaded.pending.at(n) }] }),
      )
      expect({
        kinds: [...new Set<string>(writes.map((write) => write._tag))].toSorted(),
        bad: loaded.bad,
        count: loaded.pending.length,
        differ: differ.slice(0, 3),
      }).toEqual({ kinds: Object.keys(LedgerWrite.cases).toSorted(), bad: 0, count: kept.length, differ: [] })
    }),
    hangGuard("short-fixture"),
  )

  platformTest(
    "a line that does not read is counted and kept aside in .bad; a torn last line is skipped",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-journal-bad-" })
      const file = `${dir}/journal.jsonl`
      const journal = yield* LedgerJournal.at(file)
      const write = (n: number): LedgerJournal.Kept => ({
        k: "kept",
        id: `w${n}`,
        cwd: dir,
        write: LedgerWrite.cases.SessionReport.make({ commandId: `w${n}`, session: `ses_${n}`, rev: 1, fields: {} }),
      })
      yield* journal.keep([write(1)])
      yield* fs.writeFileString(file, '{"k":"kept","id":"w2","cwd":"x","write":{"_tag":"Nothing"}}\n', { flag: "a" })
      yield* journal.keep([write(3)])
      yield* fs.writeFileString(file, '{"k":"kept","id":"w4","cw', { flag: "a" })
      const loaded = yield* journal.load
      expect({ ids: loaded.pending.map((kept) => kept.id), bad: loaded.bad, aside: yield* fs.readFileString(`${file}.bad`) }).toEqual({
        ids: ["w1", "w3"],
        bad: 1,
        aside: '{"k":"kept","id":"w2","cwd":"x","write":{"_tag":"Nothing"}}\n',
      })
    }),
    hangGuard("short-fixture"),
  )
})
