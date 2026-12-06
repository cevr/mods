// Receipts: what a check run leaves behind, so a land takes it instead of running the check again. A
// receipt names the checkout it ran in, the head and the tree it checked (the tracked files as they were
// on disk), the kind of run, each command with its exit and time, and when it ended. A Rift's round gate
// (scripts/gate.ts), or any proof of its round run or attested through scripts/receipt.ts (focused tests,
// mutants, a model run, real-host laws, a verifier's verdict), writes its `round` receipt into the host's
// ledger (`orchestrate run-receipt`); a land takes it while it names the Rift's head and tree now, and runs
// the Rift's focused gate (`rift.focus`) in the land when it does not. The land's merge check
// (`rift.mergeCheck`) and the background accept and deep runs write theirs too, for the next batch's
// verifier, while their raw logs stay files under the host's land logs folder.
import { Array as Arr, Data, Match, Option, Order, Schema } from "effect"

/** One command of a run: what ran, its exit code, and how long it took in seconds (and ms when recorded). */
export const ReceiptCheck = Schema.Struct({
  command: Schema.String,
  code: Schema.Number,
  seconds: Schema.Number,
  durationMs: Schema.optionalKey(Schema.Number),
})
export type ReceiptCheck = typeof ReceiptCheck.Type

/**
 * What kind of run wrote it: `round` (a Rift's round gate, or its focused gate a land ran), `merge` (a
 * land's merge check of the merged tree), `accept` (the batch's acceptance run), `deep` (the post-land deep run).
 */
export const ReceiptKind = Schema.Literals(["round", "merge", "accept", "deep"])
export type ReceiptKind = typeof ReceiptKind.Type

export const Receipt = Schema.Struct({
  /** The checkout the run ran in. */
  repo: Schema.String,
  head: Schema.String,
  /** The tree the run checked: the tracked files as they were on disk when it started. */
  tree: Schema.String,
  kind: ReceiptKind,
  checks: Schema.Array(ReceiptCheck),
  /** When it ended, ISO 8601. */
  at: Schema.String,
})
export type Receipt = typeof Receipt.Type

export const ReceiptJson = Schema.fromJsonString(Receipt)

/** Where a checkout stands: its head and the tree of its tracked files as they are on disk. */
export interface Snapshot {
  readonly head: string
  readonly tree: string
}

/** A run that ran at least one command, every one of them exiting 0. */
export const green = (receipt: Receipt): boolean => Arr.isReadonlyArrayNonEmpty(receipt.checks) && receipt.checks.every((check) => check.code === 0)

/** What a Rift's newest round receipt says of it now: it covers its head and tree, it names another, it is red, or there is none. */
export type Standing = Data.TaggedEnum<{
  Current: { readonly receipt: Receipt }
  Moved: { readonly receipt: Receipt }
  Red: { readonly receipt: Receipt }
  Missing: {}
}>
export const Standing = Data.taggedEnum<Standing>()

/** How the newest round receipt stands against the checkout's state now. */
export const standing = (newest: Option.Option<Receipt>, now: Snapshot): Standing =>
  Option.match(newest, {
    onNone: () => Standing.Missing(),
    onSome: (receipt) => {
      if (receipt.head !== now.head || receipt.tree !== now.tree) return Standing.Moved({ receipt })
      if (!green(receipt)) return Standing.Red({ receipt })
      return Standing.Current({ receipt })
    },
  })

/** One argument as `sh` reads it back: in single quotes, each quote of its own closed, escaped and reopened. */
const quoted = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`

/**
 * The focused gate a land runs in a Rift with no current receipt: `rift.focus` with `{paths}` the files the
 * Rift changed (absolute, quoted for `sh`) and `{threads}` its thread share. A repository that names none
 * has its Rifts bring their receipts; the land never runs the full gate for one.
 */
export const focusLine = (template: string, paths: ReadonlyArray<string>, threads: number): string =>
  template.replaceAll("{paths}", paths.map(quoted).join(" ")).replaceAll("{threads}", String(threads))

/** The thread share of a land's focused gate: a quarter of the host's cores, at least one. */
export const shareOf = (cores: number): number => Math.max(1, Math.floor(cores / 4))

/** How a landed Rift was covered: by the receipt it held, or by the focused gate the land ran for it, and why. */
export interface Covered {
  readonly branch: string
  readonly path: string
  readonly receipt: Receipt
  /** `held`: its receipt was current; else why the land ran its focused gate. */
  readonly by: "held" | "missing" | "moved" | "red"
}

/** What a land took and ran, kept in the host's receipts folder under the pushed head for the next batch's verifier. */
export const LandRecord = Schema.Struct({
  head: Schema.String,
  base: Schema.String,
  units: Schema.Array(
    Schema.Struct({ branch: Schema.String, path: Schema.String, receipt: Receipt, by: Schema.Literals(["held", "missing", "moved", "red"]) }),
  ),
  merge: Schema.OptionFromNullOr(Receipt),
  at: Schema.String,
})
export type LandRecord = typeof LandRecord.Type

export const LandRecordJson = Schema.fromJsonString(LandRecord)

// ── Ledger receipt protocol (orchestrate run-receipt, query, project-resolve) ──

/** The actor work's receipts name in the host's ledger. */
export const RECEIPT_ACTOR = "opencode-work"
/** The run name unit-less work receipts are stored under. */
export const RECEIPT_RUN = "work"
/** The ledger MCP tools work's receipt adapter requires. */
export const RECEIPT_TOOLS = ["run-receipt", "query", "project-resolve"] as const

/** The ledger command id (and receipt row id) for one check in a receipt batch. */
export const receiptCommandId = (head: string, kind: ReceiptKind, at: string, index: number): string => `work:${head}:${kind}:${at}:${index}`

/** The batch id shared by every check written in one receipt run. */
export const receiptBatchId = (head: string, kind: ReceiptKind, at: string): string => `work:${head}:${kind}:${at}`

/** Duration in milliseconds for a receipt check (non-negative integer). */
export const durationMsOf = (check: ReceiptCheck): number =>
  Math.max(0, Math.round(Option.getOrElse(Option.fromUndefinedOr(check.durationMs), () => check.seconds * 1000)))

/** MCP `run-receipt` arguments for one check of `receipt`. */
export const runReceiptArgs = (repoKey: string, receipt: Receipt, check: ReceiptCheck, index: number) => ({
  actor: RECEIPT_ACTOR,
  commandID: receiptCommandId(receipt.head, receipt.kind, receipt.at, index),
  repo: repoKey,
  run: RECEIPT_RUN,
  kind: receipt.kind,
  command: check.command,
  head: receipt.head,
  tree: receipt.tree,
  exitCode: check.code,
  exitLines: "",
  durationMs: durationMsOf(check),
})

const sqlQuoted = (value: string): string => `'${value.replaceAll("'", "''")}'`

/** Query for the newest round receipts of `repoKey` matching an exact head and tree. */
export const roundAtSql = (repoKey: string, now: Snapshot, limit = 50): string =>
  `SELECT id, head, tree, kind, command, exit_code, recorded_at, duration_ms FROM receipts WHERE repo = ${sqlQuoted(repoKey)} AND unit_id IS NULL AND kind = 'round' AND head = ${sqlQuoted(now.head)} AND tree = ${sqlQuoted(now.tree)} ORDER BY seq_order DESC LIMIT ${limit}`

/** Query for the newest round receipts of `repoKey` across heads and trees. */
export const roundRecentSql = (repoKey: string, limit = 50): string =>
  `SELECT id, head, tree, kind, command, exit_code, recorded_at, duration_ms FROM receipts WHERE repo = ${sqlQuoted(repoKey)} AND unit_id IS NULL AND kind = 'round' ORDER BY seq_order DESC LIMIT ${limit}`

export const CellNull = Schema.TaggedStruct("CellNull", {})
export const CellInt = Schema.TaggedStruct("CellInt", { value: Schema.Number })
export const CellReal = Schema.TaggedStruct("CellReal", { value: Schema.Number })
export const CellText = Schema.TaggedStruct("CellText", { value: Schema.String })
export const CellBlob = Schema.TaggedStruct("CellBlob", { hex: Schema.String })
const Cell = Schema.Union([CellNull, CellInt, CellReal, CellText, CellBlob])
type Cell = typeof Cell.Type

export const QueryAnswer = Schema.Struct({
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Cell)),
  truncated: Schema.Boolean,
})
export type QueryAnswer = typeof QueryAnswer.Type

export const ProjectKey = Schema.String.check(Schema.isNonEmpty())
const decodeKind = Schema.decodeUnknownOption(ReceiptKind)

const textIn = Match.type<Cell>().pipe(
  Match.tag("CellText", (cell) => Option.some(cell.value)),
  Match.orElse(() => Option.none<string>()),
)
const numberIn = Match.type<Cell>().pipe(
  Match.tag("CellInt", "CellReal", (cell) => Option.some(cell.value)),
  Match.orElse(() => Option.none<number>()),
)
const textAt = (row: ReadonlyArray<Cell>, at: number): Option.Option<string> => Option.flatMap(Arr.get(row, at), textIn)
const numberAt = (row: ReadonlyArray<Cell>, at: number): Option.Option<number> => Option.flatMap(Arr.get(row, at), numberIn)

/** One decoded row from `roundAtSql` / `roundRecentSql`. */
export interface ReceiptRow {
  readonly id: string
  readonly head: string
  readonly tree: Option.Option<string>
  readonly kind: ReceiptKind
  readonly command: string
  readonly exitCode: number
  readonly recordedAt: string
  readonly durationMs: Option.Option<number>
}

/** Decodes a `query` answer into receipt rows. */
export const receiptRowsOf = (parsed: QueryAnswer): ReadonlyArray<ReceiptRow> =>
  parsed.rows.flatMap((row) =>
    Option.toArray(
      Option.gen(function* () {
        const id = yield* textAt(row, 0)
        const head = yield* textAt(row, 1)
        const kindText = yield* textAt(row, 3)
        const kind = yield* decodeKind(kindText)
        const command = yield* textAt(row, 4)
        const exitCode = yield* numberAt(row, 5)
        const recordedAt = yield* textAt(row, 6)
        return {
          id,
          head,
          tree: textAt(row, 2),
          kind,
          command,
          exitCode,
          recordedAt,
          durationMs: numberAt(row, 7),
        } satisfies ReceiptRow
      }),
    ),
  )

const WORK_ID = /^work:.+:\d+$/

interface ParsedRowId {
  readonly batchKey: string
  readonly index: number
  readonly at: string
}

const parseRowId = (row: ReceiptRow): ParsedRowId => {
  if (!WORK_ID.test(row.id)) return { batchKey: row.id, index: 0, at: row.recordedAt }
  const lastColon = row.id.lastIndexOf(":")
  const batchKey = row.id.slice(0, lastColon)
  const index = Number(row.id.slice(lastColon + 1))
  const prefix = `work:${row.head}:${row.kind}:`
  const at = Option.getOrElse(Option.map(Option.liftPredicate(batchKey, (value) => value.startsWith(prefix)), (value) => value.slice(prefix.length)), () => row.recordedAt)
  return { batchKey, index, at }
}

interface GroupedRow {
  readonly row: ReceiptRow
  readonly index: number
  readonly at: string
}

/** Groups newest-first `ReceiptRow`s sharing a batch id into `Receipt`s in newest-first order. */
export const receiptBatches = (checkoutPath: string, rows: ReadonlyArray<ReceiptRow>): ReadonlyArray<Receipt> => {
  const order: Array<string> = []
  const groups = new Map<string, Array<GroupedRow>>()
  for (const row of rows) {
    const { batchKey, index, at } = parseRowId(row)
    Option.match(Option.fromUndefinedOr(groups.get(batchKey)), {
      onNone: () => {
        order.push(batchKey)
        groups.set(batchKey, [{ row, index, at }])
      },
      onSome: (found) => {
        found.push({ row, index, at })
      },
    })
  }
  return order.map((key) => {
    const entries = Arr.sort(groups.get(key)!, Order.mapInput(Order.Number, (entry: GroupedRow) => entry.index))
    const first = entries[0]!
    return {
      repo: checkoutPath,
      head: first.row.head,
      tree: Option.getOrElse(first.row.tree, () => ""),
      kind: first.row.kind,
      checks: entries.map(({ row }) => ({
        command: row.command,
        code: row.exitCode,
        seconds: Option.match(row.durationMs, { onNone: () => 0, onSome: (ms) => Math.round(ms / 1000) }),
        ...Option.match(row.durationMs, { onNone: () => ({}), onSome: (durationMs) => ({ durationMs }) }),
      })),
      at: first.at,
    } satisfies Receipt
  })
}

/**
 * Picks the newest round receipt for the checkout at `now`: exact `(head, tree)` first, else same
 * `head` (dirty tracked files), else newest ancestor `head`, else none.
 */
export const selectRoundReceipt = (
  now: Snapshot,
  batches: ReadonlyArray<Receipt>,
  isAncestor: (head: string) => boolean,
): Option.Option<Receipt> => {
  const exact = Arr.findFirst(batches, (receipt) => receipt.head === now.head && receipt.tree === now.tree)
  if (Option.isSome(exact)) return exact
  const sameHead = Arr.findFirst(batches, (receipt) => receipt.head === now.head)
  if (Option.isSome(sameHead)) return sameHead
  return Arr.findFirst(batches, (receipt) => isAncestor(receipt.head))
}
