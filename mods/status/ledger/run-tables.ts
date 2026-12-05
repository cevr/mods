// The runs of a checkout's project as the host's ledger holds them:
// units, closes, verifier hand-backs and batch verifications, projected into
// the markdown table the status model parses (run-table.ts). A checkout outside
// any known project has no runs; a ledger that does not answer fails with
// RunsUnreadable and says why.
import { Array as Arr, Effect, Layer, Option, Order, Schema } from "effect"
import { LedgerCalls, type LedgerRefused } from "@dotfiles/opencode-orchestrate/ledger-calls"
import { numberAt, PAGE, paged, PAGES, QueryAnswer, quoted, type Refusal, refusalLine, textAt } from "@dotfiles/opencode-orchestrate/ledger-store"
import type { LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"
import type { RunTable } from "../run-table.ts"
import { type Listed, RunsUnreadable, RunTables } from "../service.ts"

/** The tools the ledger binary must offer for RunTables to read runs from it. */
export const NEEDED_TOOLS = ["project-resolve", "query"] as const

/** The subset of LedgerCalls this adapter uses, so tests can supply an in-memory double. */
export interface Calls {
  readonly call: (tool: string, args: Record<string, Schema.Json>) => Effect.Effect<unknown, LedgerRefused | LedgerUnavailable>
  readonly needs: (tools: ReadonlyArray<string>) => Effect.Effect<void, LedgerUnavailable>
}

interface UnitRecord {
  readonly run: string
  readonly id: string
  readonly status: string
  readonly phase: string
  readonly round: number
  readonly head: Option.Option<string>
  readonly landed: Option.Option<string>
  readonly updatedAt: string
}

interface VerdictRecord {
  readonly round: number
  readonly verdict: string
}

interface TableRow {
  readonly unit: string
  readonly state: string
  readonly round: string
  readonly since: string
  readonly verdict: Option.Option<string>
}

const decodeQuery = Schema.decodeUnknownOption(QueryAnswer)
const decodeProjectKey = Schema.decodeUnknownOption(Schema.String)
const decodeUnitsJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

const NO_RUNS: Listed = { runs: [], unreadable: [] }
const ACCEPTED_VERDICT = /^(?:accepted|pass)\b/i

/** Refusal detail from a LedgerRefused error. */
const refusalOf = (error: LedgerRefused): Refusal => error.refusal

/** A ledger outage mapped into RunsUnreadable. */
const unreadableLedger = (error: LedgerUnavailable): RunsUnreadable =>
  new RunsUnreadable({ message: `the ledger does not answer: ${error.reason}` })

/** The SQL query reading every unit of `repo`, ordered by run then id. */
export const unitsSql = (repo: string): string =>
  `SELECT run, id, status, phase, round, head, landed, updated_at FROM units WHERE repo = ${quoted(repo)} ORDER BY run, id`

/** The SQL query reading every closed unit's close kind for `repo`. */
export const closesSql = (repo: string): string =>
  `SELECT key, close_kind FROM closes WHERE kind = 'unit' AND repo = ${quoted(repo)} ORDER BY key`

/** The SQL query reading verifier hand-backs for `repo`, newest round first per unit. */
export const handBacksSql = (repo: string): string =>
  `SELECT run, unit_id, round, verdict FROM hand_backs WHERE repo = ${quoted(repo)} AND role = 'verifier' ORDER BY run, unit_id, round DESC`

/** The SQL query reading completed batch verifications for `repo`, newest first. */
export const verificationsSql = (repo: string): string =>
  `SELECT run, round, verdict, units_json FROM verifications WHERE repo = ${quoted(repo)} AND verdict IS NOT NULL ORDER BY run, round DESC, updated_at DESC`

const readPages = Effect.fn("LedgerRunTables.readPages")(function* (calls: Calls, sql: string) {
  const rows: Array<QueryAnswer["rows"][number]> = []
  for (let n = 0; n < PAGES; n++) {
    const raw = yield* calls.call("query", { sql: paged(sql, n), limit: PAGE }).pipe(
      Effect.catchTag("LedgerRefused", (refused) =>
        Effect.fail(new RunsUnreadable({ message: `the ledger refused a read: ${refusalLine(refusalOf(refused))}` })),
      ),
      Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.fail(unreadableLedger(unavailable))),
    )
    const answer = yield* Option.match(decodeQuery(raw), {
      onNone: () => Effect.fail(new RunsUnreadable({ message: "the ledger's query answer did not read" })),
      onSome: Effect.succeed,
    })
    rows.push(...answer.rows)
    if (answer.rows.length < PAGE) return rows
  }
  return rows
})

const resolveProject = Effect.fn("LedgerRunTables.resolveProject")(function* (calls: Calls, directory: string) {
  const resolved = yield* calls.call("project-resolve", { cwd: directory }).pipe(
    Effect.map(Option.some),
    Effect.catchTag("LedgerRefused", (refused) => {
      const detail = refusalOf(refused)
      if (detail._tag === "NoProject") return Effect.succeed(Option.none<unknown>())
      return Effect.fail(new RunsUnreadable({ message: `the ledger refused to resolve a project: ${refusalLine(detail)}` }))
    }),
    Effect.catchTag("LedgerUnavailable", (unavailable) => Effect.fail(unreadableLedger(unavailable))),
  )
  return yield* Option.match(resolved, {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: (raw) =>
      Option.match(decodeProjectKey(raw), {
        onNone: () => Effect.fail(new RunsUnreadable({ message: "the ledger's project answer did not read" })),
        onSome: (key) => Effect.succeed(Option.some(key)),
      }),
  })
})

const unitRecordsOf = (rows: ReadonlyArray<QueryAnswer["rows"][number]>): ReadonlyArray<UnitRecord> =>
  rows.flatMap((row) =>
    Option.toArray(
      Option.all({
        run: textAt(row, 0),
        id: textAt(row, 1),
        status: textAt(row, 2),
        phase: textAt(row, 3),
        updatedAt: textAt(row, 7),
      }).pipe(
        Option.map((known) => ({
          ...known,
          round: Option.getOrElse(numberAt(row, 4), () => 0),
          head: textAt(row, 5),
          landed: textAt(row, 6),
        })),
      ),
    ),
  )

const closeKindMap = (rows: ReadonlyArray<QueryAnswer["rows"][number]>): ReadonlyMap<string, string> => {
  const map = new Map<string, string>()
  for (const row of rows) {
    const entry = Option.all({ key: textAt(row, 0), kind: textAt(row, 1) })
    if (Option.isSome(entry)) map.set(entry.value.key, entry.value.kind)
  }
  return map
}

const verdictKey = (run: string, unitId: string): string => `${run}\u0000${unitId}`

const verdictMapOf = (
  handBackRows: ReadonlyArray<QueryAnswer["rows"][number]>,
  verificationRows: ReadonlyArray<QueryAnswer["rows"][number]>,
): ReadonlyMap<string, VerdictRecord> => {
  const map = new Map<string, VerdictRecord>()
  for (const row of handBackRows) {
    const entry = Option.all({ run: textAt(row, 0), unitId: textAt(row, 1), round: numberAt(row, 2), verdict: textAt(row, 3) })
    if (Option.isNone(entry)) continue
    const key = verdictKey(entry.value.run, entry.value.unitId)
    if (!map.has(key)) map.set(key, { round: entry.value.round, verdict: entry.value.verdict })
  }
  for (const row of verificationRows) {
    const entry = Option.all({ run: textAt(row, 0), round: numberAt(row, 1), verdict: textAt(row, 2), unitsJson: textAt(row, 3) })
    if (Option.isNone(entry)) continue
    const units = decodeUnitsJson(entry.value.unitsJson)
    if (Option.isNone(units)) continue
    for (const unitId of units.value) {
      const key = verdictKey(entry.value.run, unitId)
      const current = Option.fromUndefinedOr(map.get(key))
      if (Option.isNone(current) || entry.value.round > current.value.round) {
        map.set(key, { round: entry.value.round, verdict: entry.value.verdict })
      }
    }
  }
  return map
}

/** The status-table state string for a unit row. */
export const unitStateOf = (unit: UnitRecord, closeKind: Option.Option<string>): string => {
  if (unit.status === "landed") {
    const sha = Option.getOrElse(Option.orElse(unit.landed, () => unit.head), () => "").slice(0, 7)
    if (sha === "") return "merged"
    return `merged ${sha}`
  }
  if (unit.status === "closed") {
    if (Option.contains(closeKind, "done")) return "merged"
    return "dropped"
  }
  if (unit.status === "accepted") return "verify"
  return unit.phase
}

const unitVerdictOf = (unit: UnitRecord, recorded: Option.Option<VerdictRecord>): Option.Option<string> => {
  if (unit.status === "accepted") {
    const accepted = Option.filter(recorded, (each) => ACCEPTED_VERDICT.test(each.verdict.trim()))
    if (Option.isSome(accepted)) return Option.some(`${accepted.value.verdict} r${accepted.value.round}`)
    if (unit.round > 0) return Option.some(`accepted r${unit.round}`)
    return Option.some("accepted")
  }
  return Option.map(recorded, (each) => `${each.verdict} r${each.round}`)
}

/** One run's unit rows formatted as a markdown table parseable by `unitsOf`. */
export const formatTable = (rows: ReadonlyArray<TableRow>): string => {
  const hasVerdict = rows.some((row) => Option.isSome(row.verdict))
  let header = "| Unit | State | Round | Since |"
  let rule = "| --- | --- | --- | --- |"
  if (hasVerdict) {
    header = "| Unit | State | Round | Since | Verdict |"
    rule = "| --- | --- | --- | --- | --- |"
  }
  const lines = rows.map((row) => {
    if (hasVerdict) {
      return `| ${row.unit} | ${row.state} | ${row.round} | ${row.since} | ${Option.getOrElse(row.verdict, () => "")} |`
    }
    return `| ${row.unit} | ${row.state} | ${row.round} | ${row.since} |`
  })
  return `${[header, rule, ...lines].join("\n")}\n`
}

/** Project query rows for `repo` into sorted `RunTable` entries. */
export const tablesFromRows = (
  repo: string,
  unitRows: ReadonlyArray<QueryAnswer["rows"][number]>,
  closeRows: ReadonlyArray<QueryAnswer["rows"][number]>,
  handBackRows: ReadonlyArray<QueryAnswer["rows"][number]>,
  verificationRows: ReadonlyArray<QueryAnswer["rows"][number]>,
): ReadonlyArray<RunTable> => {
  const units = unitRecordsOf(unitRows)
  if (units.length === 0) return []
  const closes = closeKindMap(closeRows)
  const verdicts = verdictMapOf(handBackRows, verificationRows)
  const grouped = new Map<string, Array<TableRow>>()
  for (const unit of units) {
    const row: TableRow = {
      unit: unit.id,
      state: unitStateOf(unit, Option.fromUndefinedOr(closes.get(`${repo}/${unit.run}/${unit.id}`))),
      round: String(unit.round),
      since: unit.updatedAt,
      verdict: unitVerdictOf(unit, Option.fromUndefinedOr(verdicts.get(verdictKey(unit.run, unit.id)))),
    }
    const existing = Option.fromUndefinedOr(grouped.get(unit.run))
    if (Option.isNone(existing)) grouped.set(unit.run, [row])
    else existing.value.push(row)
  }
  const byUnit = Order.mapInput(Order.String, (row: TableRow) => row.unit)
  return [...grouped.entries()]
    .sort(([left], [right]) => Order.String(left, right))
    .map(([name, rows]) => ({ name, table: formatTable(Arr.sort(rows, byUnit)) }))
}

/** Build a `RunTables` implementation over `calls`. */
export const fromCalls = (calls: Calls): RunTables["Service"] =>
  RunTables.of({
    list: Effect.fn("LedgerRunTables.list")(function* (directory: string) {
      yield* calls.needs(NEEDED_TOOLS).pipe(Effect.mapError(unreadableLedger))
      const project = yield* resolveProject(calls, directory)
      if (Option.isNone(project)) return NO_RUNS
      const repo = project.value
      const unitRows = yield* readPages(calls, unitsSql(repo))
      if (unitRows.length === 0) return NO_RUNS
      const [closeRows, handBackRows, verificationRows] = yield* Effect.all(
        [readPages(calls, closesSql(repo)), readPages(calls, handBacksSql(repo)), readPages(calls, verificationsSql(repo))],
        { concurrency: 3 },
      )
      return { runs: tablesFromRows(repo, unitRows, closeRows, handBackRows, verificationRows), unreadable: [] }
    }),
  })

/** The runs of a repository's project, read from the host's ledger. */
export const layer = Layer.effect(RunTables, Effect.map(LedgerCalls, fromCalls))
