// A unit's moves, verdicts and lands as the ledger's writes, applied to the memory ledger as the binary applies them.
import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import * as MemoryLedgerStore from "./ledger-store.ts"
import { LedgerStore } from "../service.ts"
import { dockUnitOf, landedWrites, laneRun, laneWrites, lawOf, moveWrites, verdictWrites } from "../unit-moves.ts"

const WHERE = { repo: "dotfiles", host: "mac" }
const RUN = "run-a"
const LANE = "/w/.work/dotfiles/u"
const BATCH = "batch-u-1111111"
const batchText = (head: string) => `Base: ${"a".repeat(40)}\nHead: ${"b".repeat(40)}\n\n- u r2: head ${head}\n`

describe("a unit's moves on the ledger", () => {
  effectTest(
    "lawOf reads the spec's Acceptance law section; none when it has none",
    Effect.sync(() => {
      expect(lawOf("# u\n\n## Goal\nx\n\n## Acceptance law\n`bun test a` exits 0\nand prints ok\n\n## Affected checks\nnone")).toEqual(Option.some("`bun test a` exits 0 and prints ok"))
      expect(lawOf("## Goal\nx")).toEqual(Option.none())
      expect([laneRun(Option.none(), Option.none()), laneRun(Option.some(RUN), Option.some("other")), laneRun(Option.none(), Option.some("other"))]).toEqual(["repository", "run-a", "other"])
    }),
    hangGuard("in-memory"),
  )

  effectTest(
    "a lane opens the unit; its moves plan it; changes then accepted give two receipts and accept it at the head; a land lands it",
    Effect.gen(function* () {
      const store = yield* LedgerStore
      yield* store.write(laneWrites(WHERE, "run-a", "u", { path: LANE, branch: "run-a/u" }))
      yield* store.write(moveWrites(WHERE, RUN, { unit: "u", to: "implement", round: 1, note: "spec" }, Option.some("the law"), yield* store.plans({ repo: WHERE.repo, run: RUN, unit: "u" })))
      yield* store.write(moveWrites(WHERE, RUN, { unit: "u", to: "verify", round: 1, note: "ready" }, Option.none(), yield* store.plans({ repo: WHERE.repo, run: RUN, unit: "u" })))
      yield* store.write(verdictWrites(WHERE, RUN, BATCH, batchText("1111111"), "| u | r1 | changes |", "changes"))
      const after = yield* store.units("dotfiles")
      expect(after.map((unit) => [unit.run, unit.id, unit.status, unit.phase, unit.round, unit.lane])).toEqual([["run-a", "u", "open", "verify", 1, Option.some(LANE)]])
      yield* store.write(moveWrites(WHERE, RUN, { unit: "u", to: "implement", round: 2, note: "changes" }, Option.none(), yield* store.plans({ repo: WHERE.repo, run: RUN, unit: "u" })))
      yield* store.write(verdictWrites(WHERE, RUN, BATCH, batchText("2222222"), "| u | r2 | accepted |", "accepted"))
      yield* store.write(landedWrites(yield* store.units("dotfiles"), [{ path: LANE, head: "2222222" }], Option.some("ccccccc")))
      const landed = yield* store.units("dotfiles")
      expect(landed.map((unit) => [unit.status, unit.head, unit.landed])).toEqual([["landed", Option.some("2222222"), Option.some("ccccccc")]])
      expect(landed.map(dockUnitOf).map((unit) => [unit.unit, unit.lane, "landedAt" in unit])).toEqual([["u", LANE, true]])
    }).pipe(Effect.provide(MemoryLedgerStore.layer), Effect.orDie),
    hangGuard("in-memory"),
  )

  effectTest(
    "a land of a lane no unit was opened with lands the unit named as its folder; a lane of no unit lands nothing",
    Effect.gen(function* () {
      const store = yield* LedgerStore
      yield* store.write(moveWrites(WHERE, RUN, { unit: "u", to: "verify", round: 1, note: "ready" }, Option.none(), yield* store.plans({ repo: WHERE.repo, run: RUN, unit: "u" })))
      const units = yield* store.units("dotfiles")
      expect(landedWrites(units, [{ path: "/elsewhere/u", head: "1234567" }], Option.none()).length).toBe(1)
      expect(landedWrites(units, [{ path: "/elsewhere/v", head: "1234567" }], Option.none())).toEqual([])
    }).pipe(Effect.provide(MemoryLedgerStore.layer), Effect.orDie),
    hangGuard("in-memory"),
  )
})
