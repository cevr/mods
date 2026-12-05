// Run ledger-one, row L0: which ledger schemas this client takes. The binary opens only a store at its own schema
// (probe, 2026-12-05: the schema 11 binary on a scratch store marked 12 answers "incompatible schema_version 12 != 11"),
// and Ergo's changes are additive (its pinned surface keeps every line). So the build that is installed BEFORE a
// schema 12 binary must already take 12: a host whose binary moved first has no ledger until its plugins follow, and a
// roll-back to a build that takes only 11 has none at all. `schemaTaken` is the one place that says so.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import * as Ledger from "./ledger-store.ts"

describe("the ledger schemas this client takes", () => {
  test("it takes the schema it was written for and the next additive one", () => {
    expect([Ledger.schemaTaken(11), Ledger.schemaTaken(12)]).toEqual([Option.none(), Option.none()])
  })

  test("an older store, and one two schemas on, is refused with a reason that names both ends", () => {
    for (const version of [10, 13]) {
      const why = Option.getOrThrow(Ledger.schemaTaken(version))
      expect(why).toContain(String(version))
      expect(why).toContain("11")
    }
  })
})
