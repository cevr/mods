// Law 2a (LedgerRunDocs seam): verdictAt(unit, head) must not scan all historical verification batches
// or fetch doc-get for unrelated units' batches as past batches grow from N to 10N.
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Boolean as Bool, Context, Effect, Layer, Option, Predicate, Schema } from "effect"
import { it } from "effect-bun-test"
import { LedgerCalls } from "../ledger-calls.ts"
import { LedgerRefused } from "../ledger-store.ts"
import { LedgerPlace, RunDocs } from "../service.ts"
import * as LedgerRunDocs from "./run-docs.ts"

const REPO = "fixture-repo"
const encodeStringArray = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const Cell = Schema.TaggedUnion({
  CellNull: {},
  CellInt: { value: Schema.Number },
  CellReal: { value: Schema.Number },
  CellText: { value: Schema.String },
})
const NotFoundRefusal = Schema.TaggedStruct("NotFound", { why: Schema.String })

const cellOf = (val: SQLQueryBindings): Schema.Json => {
  if (Option.isNone(Option.fromNullishOr(val))) return Cell.cases.CellNull.make({})
  if (Predicate.isNumber(val)) {
    return Bool.match(Number.isInteger(val), {
      onTrue: () => Cell.cases.CellInt.make({ value: val }),
      onFalse: () => Cell.cases.CellReal.make({ value: val }),
    })
  }
  return Cell.cases.CellText.make({ value: String(val) })
}

const makeCountingLedger = (pastBatches: number, targetHead: string) => {
  const db = new Database(":memory:")
  db.run(`
    CREATE TABLE verifications (
      repo TEXT NOT NULL,
      run TEXT NOT NULL,
      id TEXT NOT NULL,
      heads_json TEXT NOT NULL,
      units_json TEXT NOT NULL,
      round INTEGER NOT NULL,
      verdict TEXT,
      findings_md TEXT,
      owner TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repo, run, id)
    )
  `)
  const docs = new Map<string, { readonly body: string; readonly at: string }>()
  const docKey = (run: string, unit: Option.Option<string>, name: string) => `${run}\u0000${Option.getOrElse(unit, () => "")}\u0000${name}`

  const insertV = db.query(
    "INSERT INTO verifications (repo, run, id, heads_json, units_json, round, verdict, findings_md, owner, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )

  for (let i = 0; i < pastBatches; i += 1) {
    const run = `past-run-${i}`
    const unit = `other-unit-${i}`
    const batchId = `batch-${i}`
    const head = i.toString(16).padStart(40, "c")
    const at = `2026-10-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`
    insertV.run(REPO, run, batchId, encodeStringArray([`${unit}=${head}`]), encodeStringArray([unit]), 1, "accepted", `findings-${batchId}`, "opencode-orchestrate", at, at)
    docs.set(docKey(run, Option.none(), batchId), { body: `# ${batchId}\nBase: ${"0".repeat(40)}\nHead: ${head}\n`, at })
    docs.set(docKey(run, Option.none(), `findings-${batchId}`), { body: `verifier ${batchId} r1: accepted\n`, at })
  }

  // One decided batch for "target" at targetHead.
  const targetAt = "2026-11-01T12:00:00.000Z"
  insertV.run(REPO, "active-run", "batch-target", encodeStringArray([`target=${targetHead}`]), encodeStringArray(["target"]), 1, "accepted", "findings-batch-target", "opencode-orchestrate", targetAt, targetAt)
  docs.set(docKey("active-run", Option.none(), "batch-target"), { body: `# batch-target\nBase: ${"1".repeat(40)}\nHead: ${targetHead}\n`, at: targetAt })
  docs.set(docKey("active-run", Option.none(), "findings-batch-target"), { body: "verifier batch-target r1: accepted\n", at: targetAt })

  const counts = { queries: 0, queryRows: 0, docGets: 0, docLists: 0 }
  const reset = () => {
    counts.queries = 0
    counts.queryRows = 0
    counts.docGets = 0
    counts.docLists = 0
  }

  const callsLayer = Layer.succeed(
    LedgerCalls,
    LedgerCalls.of({
      needs: () => Effect.void,
      call: (tool, args) => {
        if (tool === "query") {
          const sql = String(Option.getOrElse(Option.fromNullishOr(args["sql"]), () => ""))
          counts.queries += 1
          const stmt = db.query(sql)
          const rawRows = stmt.values()
          counts.queryRows += rawRows.length
          const rows = rawRows.map((row) => row.map(cellOf))
          return Effect.succeed({ columns: stmt.columnNames, rows, truncated: false } satisfies Schema.Json)
        }
        if (tool === "doc-get") {
          counts.docGets += 1
          const run = String(Option.getOrElse(Option.fromNullishOr(args["run"]), () => ""))
          const unit = Option.filter(Option.fromNullishOr(args["unit"]), Predicate.isString)
          const name = String(Option.getOrElse(Option.fromNullishOr(args["name"]), () => ""))
          const found = Option.fromUndefinedOr(docs.get(docKey(run, unit, name)))
          return Option.match(found, {
            onNone: () => Effect.fail(new LedgerRefused({ refusal: NotFoundRefusal.make({ why: "missing" }) })),
            onSome: (each) => Effect.succeed({ body: each.body, revision: { at: each.at } } satisfies Schema.Json),
          })
        }
        if (tool === "doc-list") {
          counts.docLists += 1
          return Effect.succeed([] satisfies Schema.Json)
        }
        return Effect.succeed(false)
      },
    }),
  )

  const layer = LedgerRunDocs.layer.pipe(
    Layer.provide(Layer.merge(callsLayer, Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: REPO, host: "test" })))),
  )

  return { layer, counts, reset, close: () => db.close() }
}

describe("LedgerRunDocs bounded verdictAt (Law 2a)", () => {
  it.scopedLive("verdictAt reads O(1) verification rows and doc-get calls regardless of N vs 10N past batches", () =>
    Effect.gen(function* () {
      const targetHead = "d".repeat(40)
      const measure = (pastBatches: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* Effect.acquireRelease(
              Effect.sync(() => makeCountingLedger(pastBatches, targetHead)),
              (each) => Effect.sync(() => each.close()),
            )
            const built = yield* Layer.build(fixture.layer)
            const docs = Context.get(built, RunDocs)

            fixture.reset()
            const hit = yield* docs.verdictAt("target", targetHead)
            expect(Option.isSome(hit)).toBe(true)
            const hitCounts = { ...fixture.counts }

            fixture.reset()
            const miss = yield* docs.verdictAt("unverified-unit", "e".repeat(40))
            expect(Option.isNone(miss)).toBe(true)
            const missCounts = { ...fixture.counts }

            return { hitCounts, missCounts }
          }),
        )

      const small = yield* measure(10)
      const large = yield* measure(100)

      // Neither doc-get calls nor verification rows fetched grow with 10x past batches of other units.
      expect(large.hitCounts.docGets).toBe(small.hitCounts.docGets)
      expect(large.hitCounts.queryRows).toBe(small.hitCounts.queryRows)
      expect(large.hitCounts.docGets).toBeLessThanOrEqual(4)
      expect(large.missCounts.docGets).toBe(0)
      expect(large.missCounts.queryRows).toBe(0)
    }),
  )
})
