// The host's ledger in memory, as the runs adapter (ledger/run-tables.ts) calls it: projects by checkout, and the rows
// of units, closes, verifier hand-backs and batch verifications it reads, answering `project-resolve` and the
// adapter's `query` reads by the table each names. A test or the sim world changes the rows, makes the store
// unreadable (`unreadable`, every call then fails with that reason), or takes a tool away (`missingTools`).
import { Array as Arr, DateTime, Effect, Layer, Option, Order, Schema } from "effect"
import { LedgerCalls, LedgerRefused } from "@dotfiles/opencode-orchestrate/ledger-calls"
import { PHASES, Refusal } from "@dotfiles/opencode-orchestrate/ledger-store"
import { LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"

// A cell as the binary's `query` answers it on the wire.
type Cell = Schema.Json
const decodeRefusal = Schema.decodeUnknownSync(Refusal)
const encodeUnits = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const tagEntry = (tag: string): readonly [string, string] => ["_tag", tag]

const textCell = (value: string): Cell => Object.fromEntries([tagEntry("CellText"), ["value", value]])
const intCell = (value: number): Cell => Object.fromEntries([tagEntry("CellInt"), ["value", value]])
const nullCell = (): Cell => Object.fromEntries([tagEntry("CellNull")])
const optionalTextCell = (value: Option.Option<string>): Cell => Option.match(value, { onNone: nullCell, onSome: textCell })

/** A unit row: its project (`repo`), run and id, its status and phase, round, heads and when it last moved. */
export interface Unit {
  readonly repo: string
  readonly run: string
  readonly id: string
  readonly status: string
  readonly phase: string
  readonly round: number
  readonly head: Option.Option<string>
  readonly landed: Option.Option<string>
  readonly updatedAt: string
}

/** A close row: the unit's `repo/run/id` key and how it closed. */
export interface Close {
  readonly repo: string
  readonly key: string
  readonly closeKind: string
}

/** A hand-back row. */
export interface HandBack {
  readonly repo: string
  readonly run: string
  readonly unitId: string
  readonly role: string
  readonly round: number
  readonly verdict: string
}

/** A batch verification row: the units it covered. */
export interface Verification {
  readonly repo: string
  readonly run: string
  readonly round: number
  readonly verdict: Option.Option<string>
  readonly units: ReadonlyArray<string>
  readonly updatedAt: string
}

/** The ledger's rows, changed in place. */
export interface MemoryRunLedger {
  readonly projects: Map<string, string>
  readonly units: Array<Unit>
  readonly closes: Array<Close>
  readonly handBacks: Array<HandBack>
  readonly verifications: Array<Verification>
  readonly missingTools: Array<string>
  unreadable: Option.Option<string>
}

export const empty = (): MemoryRunLedger => ({ projects: new Map(), units: [], closes: [], handBacks: [], verifications: [], missingTools: [], unreadable: Option.none() })

/** `at` as the binary writes `updated_at`: a UTC stamp to the second. */
export const stampOf = (at: DateTime.DateTime): string => DateTime.formatIso(at).replace(/\.\d+Z$/, "Z")

const decodePhase = Schema.decodeUnknownSync(Schema.Literals(PHASES))

/** An open unit row in `phase` at `round`, moved at `at`, as `unit-open` then `unit-plan` leave it; a phase the ledger has not (PHASES) throws, as the binary refuses it. */
export const planned = (key: { readonly repo: string; readonly run: string; readonly id: string }, phase: string, round: number, at: DateTime.DateTime): Unit => ({
  ...key,
  status: "open",
  phase: decodePhase(phase),
  round,
  head: Option.none(),
  landed: Option.none(),
  updatedAt: stampOf(at),
})

const quotedRepo = (sql: string): string =>
  Option.getOrElse(
    Option.flatMap(Option.fromNullishOr(/repo = '((?:[^']|'')*)'/.exec(sql)), (matched) => Option.fromUndefinedOr(matched[1])),
    () => "",
  ).replaceAll("''", "'")

const answer = (columns: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<Cell>>): Schema.Json => ({ columns: [...columns], rows: rows.map((row) => [...row]), truncated: false })

const byRunAndId = Order.combine(
  Order.mapInput(Order.String, (unit: Unit) => unit.run),
  Order.mapInput(Order.String, (unit: Unit) => unit.id),
)

const read = (ledger: MemoryRunLedger, sql: string): Schema.Json => {
  const repo = quotedRepo(sql)
  if (sql.includes("FROM units"))
    return answer(
      ["run", "id", "status", "phase", "round", "head", "landed", "updated_at"],
      Arr.sort(
        ledger.units.filter((unit) => unit.repo === repo),
        byRunAndId,
      ).map((unit) => [textCell(unit.run), textCell(unit.id), textCell(unit.status), textCell(unit.phase), intCell(unit.round), optionalTextCell(unit.head), optionalTextCell(unit.landed), textCell(unit.updatedAt)]),
    )
  if (sql.includes("FROM closes")) return answer(["key", "close_kind"], ledger.closes.filter((each) => each.repo === repo).map((each) => [textCell(each.key), textCell(each.closeKind)]))
  if (sql.includes("FROM hand_backs"))
    return answer(
      ["run", "unit_id", "round", "verdict"],
      ledger.handBacks
        .filter((each) => each.repo === repo && each.role === "verifier")
        .sort((left, right) => right.round - left.round)
        .map((each) => [textCell(each.run), textCell(each.unitId), intCell(each.round), textCell(each.verdict)]),
    )
  if (sql.includes("FROM verifications"))
    return answer(
      ["run", "round", "verdict", "units_json"],
      ledger.verifications
        .filter((each) => each.repo === repo && Option.isSome(each.verdict))
        .sort((left, right) => right.round - left.round)
        .map((each) => [textCell(each.run), intCell(each.round), textCell(Option.getOrElse(each.verdict, () => "")), textCell(encodeUnits(each.units))]),
    )
  return answer([], [])
}

/** The ledger called as the runs adapter calls it. */
export const calls = (ledger: MemoryRunLedger): LedgerCalls["Service"] =>
  LedgerCalls.of({
    needs: (tools) =>
      Effect.suspend(() => {
        if (Option.isSome(ledger.unreadable)) return Effect.fail(new LedgerUnavailable({ reason: ledger.unreadable.value }))
        const missing = tools.filter((tool) => ledger.missingTools.includes(tool))
        if (missing.length > 0) return Effect.fail(new LedgerUnavailable({ reason: `missing tools: ${missing.join(", ")}` }))
        return Effect.void
      }),
    call: (tool, args) =>
      Effect.suspend((): Effect.Effect<Schema.Json, LedgerRefused | LedgerUnavailable> => {
        if (Option.isSome(ledger.unreadable)) return Effect.fail(new LedgerUnavailable({ reason: ledger.unreadable.value }))
        if (tool === "project-resolve") {
          const repo = Option.flatMap(Schema.decodeUnknownOption(Schema.String)(args["cwd"]), (dir) => Option.fromUndefinedOr(ledger.projects.get(dir)))
          if (Option.isNone(repo)) return Effect.fail(new LedgerRefused({ refusal: decodeRefusal(Object.fromEntries([tagEntry("NoProject"), ["why", "it has no origin remote"]])) }))
          return Effect.succeed(repo.value)
        }
        if (tool === "query") return Effect.succeed((read(ledger, Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(args["sql"]), () => ""))))
        return Effect.fail(new LedgerUnavailable({ reason: `unknown tool: ${tool}` }))
      }),
  })

/** The ledger's calls as a Layer. */
export const layer = (ledger: MemoryRunLedger) => Layer.succeed(LedgerCalls, calls(ledger))