// `standing` over its whole domain: no receipt, or a receipt whose head is the checkout's or another,
// whose tree is the checkout's or another, and whose checks are none, all green or one red. Each case is
// held to the rule: Current only for the same head, the same tree and green checks; Moved whenever the
// head or the tree differs; Red for the same head and tree without green checks; Missing for none.
// Also covers the pure ledger-receipt helpers: command ids, run-receipt args, SQL queries, row decoding,
// batch grouping and round receipt selection.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option, Schema } from "effect"
import {
  CellInt,
  CellNull,
  CellText,
  durationMsOf,
  ProjectKey,
  QueryAnswer,
  type Receipt,
  type ReceiptCheck,
  receiptBatches,
  receiptBatchId,
  receiptCommandId,
  receiptRowsOf,
  roundAtSql,
  roundRecentSql,
  runReceiptArgs,
  selectRoundReceipt,
  type Standing,
  standing,
} from "./receipt.ts"

const NOW = { head: "head-now", tree: "tree-now" }
const CHECKS: ReadonlyArray<readonly [string, ReadonlyArray<ReceiptCheck>]> = [
  ["none", []],
  ["green", [{ command: "bun test a", code: 0, seconds: 1 }, { command: "bun test b", code: 0, seconds: 2 }]],
  ["red", [{ command: "bun test a", code: 0, seconds: 1 }, { command: "bun test b", code: 1, seconds: 2 }]],
]

const receiptOf = (head: string, tree: string, checks: ReadonlyArray<ReceiptCheck>, at = "2026-11-13T12:00:00.000Z"): Receipt => ({
  repo: "/code/.work/app/feat-x",
  head,
  tree,
  kind: "round",
  checks,
  at,
})

/** The rule, stated apart from the code. */
const oracle = (head: string, tree: string, checks: string): Standing["_tag"] => {
  if (head !== NOW.head || tree !== NOW.tree) return "Moved"
  if (checks !== "green") return "Red"
  return "Current"
}

describe("standing", () => {
  test("no receipt is Missing", () => {
    expect(standing(Option.none(), NOW)._tag).toBe("Missing")
  })

  const cases = Arr.flatMap([NOW.head, "head-other"], (head) =>
    Arr.flatMap([NOW.tree, "tree-other"], (tree) => CHECKS.map(([name, checks]) => ({ head, tree, name, checks }))),
  )
  test.each(cases)("receipt head $head, tree $tree, checks $name", ({ head, tree, name, checks }) => {
    const receipt = receiptOf(head, tree, checks)
    const now = standing(Option.some(receipt), NOW)
    expect(now._tag).toBe(oracle(head, tree, name))
    // Every standing but Missing carries the receipt it read.
    expect(now).toMatchObject({ receipt })
  })
})

describe("ledger receipt protocol", () => {
  test("command ids and run-receipt args carry kind, head, tree, durationMs and exitCode", () => {
    const receipt = receiptOf("h1", "t1", [{ command: "bun test", code: 0, seconds: 2, durationMs: 1750 }], "2026-12-05T01:02:03.456Z")
    expect(receiptBatchId("h1", "round", "2026-12-05T01:02:03.456Z")).toBe("work:h1:round:2026-12-05T01:02:03.456Z")
    expect(receiptCommandId("h1", "round", "2026-12-05T01:02:03.456Z", 0)).toBe("work:h1:round:2026-12-05T01:02:03.456Z:0")
    expect(durationMsOf({ command: "x", code: 0, seconds: 3 })).toBe(3000)
    expect(runReceiptArgs("app", receipt, receipt.checks[0]!, 0)).toEqual({
      actor: "opencode-work",
      commandID: "work:h1:round:2026-12-05T01:02:03.456Z:0",
      repo: "app",
      run: "work",
      kind: "round",
      command: "bun test",
      head: "h1",
      tree: "t1",
      exitCode: 0,
      exitLines: "",
      durationMs: 1750,
    })
  })

  test("SQL builders quote single quotes safely", () => {
    expect(roundAtSql("o'malley", { head: "h'1", tree: "t'1" })).toContain("repo = 'o''malley'")
    expect(roundAtSql("o'malley", { head: "h'1", tree: "t'1" })).toContain("head = 'h''1' AND tree = 't''1'")
    expect(roundRecentSql("o'malley")).toContain("unit_id IS NULL AND kind = 'round'")
  })

  test("decodes query rows, groups multi-check batches in run order, and selects by exact snapshot then head then ancestor", () => {
    const raw = {
      columns: ["id", "head", "tree", "kind", "command", "exit_code", "recorded_at", "duration_ms"],
      rows: [
        // Newest batch (two checks, stored newest seq_order first as returned by ORDER BY seq_order DESC)
        [
          CellText.make({ value: "work:h2:round:2026-12-05T02:00:00.000Z:1" }),
          CellText.make({ value: "h2" }),
          CellText.make({ value: "t2" }),
          CellText.make({ value: "round" }),
          CellText.make({ value: "exit 3" }),
          CellInt.make({ value: 3 }),
          CellText.make({ value: "2026-12-05T02:00:00Z" }),
          CellInt.make({ value: 450 }),
        ],
        [
          CellText.make({ value: "work:h2:round:2026-12-05T02:00:00.000Z:0" }),
          CellText.make({ value: "h2" }),
          CellText.make({ value: "t2" }),
          CellText.make({ value: "round" }),
          CellText.make({ value: "true" }),
          CellInt.make({ value: 0 }),
          CellText.make({ value: "2026-12-05T02:00:00Z" }),
          CellInt.make({ value: 120 }),
        ],
        // Older green batch at h1/t1
        [
          CellText.make({ value: "work:h1:round:2026-12-05T01:00:00.000Z:0" }),
          CellText.make({ value: "h1" }),
          CellText.make({ value: "t1" }),
          CellText.make({ value: "round" }),
          CellText.make({ value: "bun test" }),
          CellInt.make({ value: 0 }),
          CellText.make({ value: "2026-12-05T01:00:00Z" }),
          CellNull.make({}),
        ],
      ],
      truncated: false,
    }
    const parsed = Schema.decodeUnknownSync(QueryAnswer)(raw)
    const batches = receiptBatches("/code/x", receiptRowsOf(parsed))
    expect(batches).toHaveLength(2)
    expect(batches[0]).toEqual({
      repo: "/code/x",
      head: "h2",
      tree: "t2",
      kind: "round",
      checks: [
        { command: "true", code: 0, seconds: 0, durationMs: 120 },
        { command: "exit 3", code: 3, seconds: 0, durationMs: 450 },
      ],
      at: "2026-12-05T02:00:00.000Z",
    })
    expect(standing(selectRoundReceipt({ head: "h2", tree: "t2" }, batches, () => false), { head: "h2", tree: "t2" })._tag).toBe("Red")
    expect(standing(selectRoundReceipt({ head: "h2", tree: "t2-dirty" }, batches, () => false), { head: "h2", tree: "t2-dirty" })._tag).toBe("Moved")
    expect(standing(selectRoundReceipt({ head: "h3", tree: "t3" }, batches, (head) => head === "h1"), { head: "h3", tree: "t3" })._tag).toBe("Moved")
    expect(standing(selectRoundReceipt({ head: "h-other", tree: "t-other" }, batches, () => false), { head: "h-other", tree: "t-other" })._tag).toBe("Missing")
    expect(Schema.decodeUnknownOption(ProjectKey)("app")).toEqual(Option.some("app"))
    expect(Schema.decodeUnknownOption(ProjectKey)("")).toEqual(Option.none())
  })
})
