// The host's ledger as the plugin keeps it: Ergo's `orchestrate` binary (schema 8), one SQLite file per host at the
// binary's default path. What the plugin writes there and reads back, as data: the writes (each one command of the
// binary's, with the command id that makes a retry a no-op), the rows it reads, and the binary's answers decoded.
// The service that applies them is service.ts `LedgerStore`; process/ledger-store.ts runs the binary, and
// memory/ledger-store.ts is the double the laws hold to the same contract (laws.ts `ledgerStoreLaws`).
//
// The plugin's sessions are `opencode-subagent` sessions (the harness values schema 8 takes: opencode-subagent,
// agy-pane, agy-subagent, acp, shell). A report's rev is the time it observed (epoch ms), so a later report wins each
// field it carries, as the binary merges them.
import { Array as Arr, Match, Option, Order, Schema } from "effect"

/** The harness the plugin's subagent sessions run on, as schema 8 names it. */
export const HARNESS = "opencode-subagent"
/** Who the plugin's writes name as their actor. */
export const ACTOR = "opencode-orchestrate"
/** The receipt kind a unit requires before it is accepted: a verifier's verdict at its head. */
export const VERIFY = "verify"
/** The phases a unit's plan takes (schema 8). */
export const PHASES = ["new", "implement", "verify", "waiting", "stuck"] as const
export type Phase = (typeof PHASES)[number]
/** The tools a binary must offer for the plugin to use it: schema 11's (`project-resolve` is new there). */
export const NEEDED_TOOLS = ["session-report", "event-record", "unit-open", "unit-plan", "receipt-record", "unit-accept", "unit-landed-observed", "query", "project-resolve"] as const
/** The schema the plugin reads and writes. */
export const SCHEMA = 11
/**
 * The newest schema the plugin takes: Ergo's schema changes are additive, so a store one schema on still holds every
 * row and command the plugin uses, and a host whose binary moved first keeps its ledger until its plugins follow.
 */
export const SCHEMA_NEWEST = SCHEMA + 1

/**
 * Whether the plugin takes a store at `version`: none when it does, else why not, naming the store's schema and the
 * range taken. An older store (a host not yet upgraded) or one further on is unavailable, never guessed at.
 */
export const schemaTaken = (version: number): Option.Option<string> => {
  const why = (side: string) => Option.some(`the ledger's store is at schema ${version}, ${side} than this client takes (${SCHEMA} to ${SCHEMA_NEWEST})`)
  return Match.value(version).pipe(
    Match.when((at) => at < SCHEMA, () => why("older")),
    Match.when((at) => at > SCHEMA_NEWEST, () => why("newer")),
    Match.orElse(() => Option.none<string>()),
  )
}

/** What a session report says; an absent field says nothing of it. */
export const SessionFields = Schema.Struct({
  repo: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  round: Schema.optionalKey(Schema.Number),
  parent: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  host: Schema.optionalKey(Schema.String),
  started: Schema.optionalKey(Schema.String),
  ended: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
  verdict: Schema.optionalKey(Schema.String),
  file: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  harness: Schema.optionalKey(Schema.String),
})
export type SessionFields = typeof SessionFields.Type

const UnitKey = { repo: Schema.String, run: Schema.String, unit: Schema.String }

/** One write, one command of the binary's. */
export const LedgerWrite = Schema.TaggedUnion({
  SessionReport: { commandId: Schema.String, session: Schema.String, rev: Schema.Number, fields: SessionFields, byId: Schema.optionalKey(Schema.Boolean) },
  EventRecord: { commandId: Schema.String, repo: Schema.String, run: Schema.String, kind: Schema.String, unit: Schema.Option(Schema.String), summary: Schema.String, sourceKey: Schema.String },
  UnitOpen: { commandId: Schema.String, ...UnitKey, title: Schema.String, lane: Schema.Option(Schema.String), branch: Schema.Option(Schema.String), requires: Schema.Array(Schema.String) },
  UnitPlan: { commandId: Schema.String, ...UnitKey, phase: Schema.Option(Schema.Literals(PHASES)), round: Schema.Option(Schema.Number), law: Schema.Option(Schema.String) },
  ReceiptRecord: { commandId: Schema.String, ...UnitKey, kind: Schema.String, command: Schema.String, head: Schema.String, exitCode: Schema.Number, exitLines: Schema.String },
  UnitAccept: { commandId: Schema.String, ...UnitKey, head: Schema.String },
  UnitLandedObserved: { commandId: Schema.String, ...UnitKey, head: Schema.String, commit: Schema.Option(Schema.String) },
  /**
   * Any other command of the binary's, made as the checkout that wrote it (its `cwd`): `id` its command id, `args`
   * the tool's arguments but the actor and the command id. Made in whatever project the binary resolves, or none.
   */
  Call: { id: Schema.String, tool: Schema.String, args: Schema.Record(Schema.String, Schema.Json) },
})
export type LedgerWrite = typeof LedgerWrite.Type

// ── The writes, each with the command id a retry repeats ──

/** A session report: its command id names the session, the rev and what observed it, so the same report again is one. */
export const sessionReport = (session: string, rev: number, what: string, fields: SessionFields): LedgerWrite =>
  LedgerWrite.cases.SessionReport.make({ commandId: `session:${session}:${rev}:${what}`, session, rev, fields: { harness: HARNESS, ...fields } })

/** A session's end by its id alone, whatever its project: the host-wide reconcile's, made from any checkout. */
export const sessionEnd = (session: string, rev: number, what: string, fields: SessionFields): LedgerWrite =>
  LedgerWrite.cases.SessionReport.make({ commandId: `session:${session}:${rev}:${what}`, session, rev, fields: { harness: HARNESS, ...fields }, byId: true })

/** Whether a write is a session's end by its id: made with no project, so the row keeps its own. */
export const isById = (write: LedgerWrite): boolean => write._tag === "SessionReport" && write.byId === true

/** An event row, once per source key. */
export const eventRecord = (input: { readonly repo: string; readonly run: string; readonly kind: string; readonly unit: Option.Option<string>; readonly summary: string; readonly sourceKey: string }): LedgerWrite =>
  LedgerWrite.cases.EventRecord.make({ commandId: `event:${input.sourceKey}`, ...input })

const keyText = (key: { readonly repo: string; readonly run: string; readonly unit: string }) => `${key.repo}/${key.run}/${key.unit}`

/** A unit opened, once: it requires a verify receipt at its head before it is accepted. */
export const unitOpen = (key: { readonly repo: string; readonly run: string; readonly unit: string }, lane: Option.Option<string>, branch: Option.Option<string>): LedgerWrite =>
  LedgerWrite.cases.UnitOpen.make({ commandId: `open:${keyText(key)}`, ...key, title: key.unit, lane, branch, requires: [VERIFY] })

/**
 * A unit's phase and round, with its acceptance law when its spec states one. `step` is how many plans the unit had
 * recorded when the move was decided (unit-moves.ts `planWrites`): it makes a move back into a phase and round the unit
 * already had a command of its own. Without one the id is the form every plan had before steps: phase and round alone.
 */
export const unitPlan = (key: { readonly repo: string; readonly run: string; readonly unit: string }, phase: Phase, round: number, law: Option.Option<string> = Option.none(), step: Option.Option<number> = Option.none()): LedgerWrite =>
  LedgerWrite.cases.UnitPlan.make({
    commandId: `plan:${keyText(key)}:${phase}:${round}${Option.match(step, { onNone: () => "", onSome: (n) => `:${n}` })}`,
    ...key,
    phase: Option.some(phase),
    round: Option.some(round),
    law,
  })

/** One plan a unit has recorded, in the order the ledger accepted them: its command, and the phase and round it set. */
export interface PlanStep {
  readonly commandId: string
  readonly phase: Option.Option<Phase>
  readonly round: Option.Option<number>
}

/** A verifier's verdict on a unit at a head, as a verify receipt (its id the command's): exit 0 when accepted. */
export const verifyReceipt = (key: { readonly repo: string; readonly run: string; readonly unit: string }, input: { readonly batch: string; readonly round: number; readonly head: string; readonly verdict: string }): LedgerWrite => {
  return LedgerWrite.cases.ReceiptRecord.make({
    commandId: `receipt:verify:${keyText(key)}:${input.batch}:${input.head}:${input.verdict}`,
    ...key,
    kind: VERIFY,
    command: `verifier ${input.batch} r${input.round}`,
    head: input.head,
    exitCode: Number(input.verdict !== "accepted"),
    exitLines: input.verdict,
  })
}

/** A unit accepted at a head. */
export const unitAccept = (key: { readonly repo: string; readonly run: string; readonly unit: string }, head: string): LedgerWrite =>
  LedgerWrite.cases.UnitAccept.make({ commandId: `accept:${keyText(key)}@${head}`, ...key, head })

/** A unit's lane seen landed: its head, and the commit the land pushed. */
export const unitLanded = (key: { readonly repo: string; readonly run: string; readonly unit: string }, head: string, commit: Option.Option<string>): LedgerWrite =>
  LedgerWrite.cases.UnitLandedObserved.make({ commandId: `landed:${keyText(key)}@${head}`, ...key, head, commit })

/** One call of the binary's: its tool and its arguments. */
export interface ToolCall {
  readonly tool: string
  readonly args: Readonly<Record<string, Schema.Json>>
}

const some = <A extends Schema.Json>(name: string, value: Option.Option<A>): Readonly<Record<string, Schema.Json>> => Option.match(value, { onNone: () => ({}), onSome: (each) => ({ [name]: each }) })
/** A write's command id: the same id again is the same write. */
export const commandOf: (write: LedgerWrite) => string = Match.type<LedgerWrite>().pipe(
  Match.tag("Call", (write) => write.id),
  Match.orElse((write) => write.commandId),
)

/** A generic command of the binary's (`Call`), its id the command id: `args` the tool's own arguments. */
export const call = (id: string, tool: string, args: Readonly<Record<string, Schema.Json>>): LedgerWrite => LedgerWrite.cases.Call.make({ id, tool, args: { ...args } })

const base = (write: LedgerWrite) => ({ actor: ACTOR, commandID: commandOf(write) })
const unitArgs = (write: { readonly repo: string; readonly run: string; readonly unit: string }) => ({ repo: write.repo, run: write.run, id: write.unit })

/** The binary's tool for a write, and its arguments. */
export const callOf: (write: LedgerWrite) => ToolCall = Match.type<LedgerWrite>().pipe(
  Match.tagsExhaustive({
    SessionReport: (write): ToolCall => ({ tool: "session-report", args: { ...base(write), session: write.session, rev: write.rev, ...write.fields } }),
    EventRecord: (write): ToolCall => ({ tool: "event-record", args: { ...base(write), repo: write.repo, run: write.run, kind: write.kind, summary: write.summary, sourceKey: write.sourceKey, ...some("unitID", write.unit) } }),
    UnitOpen: (write): ToolCall => ({ tool: "unit-open", args: { ...base(write), ...unitArgs(write), title: write.title, requires: [...write.requires], ...some("lane", write.lane), ...some("branch", write.branch) } }),
    UnitPlan: (write): ToolCall => ({ tool: "unit-plan", args: { ...base(write), ...unitArgs(write), ...some("phase", write.phase), ...some("round", write.round), ...some("law", write.law) } }),
    ReceiptRecord: (write): ToolCall => ({ tool: "receipt-record", args: { ...base(write), ...unitArgs(write), kind: write.kind, command: write.command, head: write.head, exitCode: write.exitCode, exitLines: write.exitLines } }),
    UnitAccept: (write): ToolCall => ({ tool: "unit-accept", args: { ...base(write), ...unitArgs(write), head: write.head } }),
    UnitLandedObserved: (write): ToolCall => ({ tool: "unit-landed-observed", args: { ...base(write), ...unitArgs(write), head: write.head, ...some("commit", write.commit) } }),
    Call: (write): ToolCall => ({ tool: write.tool, args: { ...write.args, ...base(write) } }),
  }),
)

// ── What a write may be refused for ──

/** A refusal the binary answers a command with (its JSON on a failed call). */
export const Refusal = Schema.Struct({
  _tag: Schema.String,
  why: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
})
export type Refusal = typeof Refusal.Type

/**
 * What the client does with each refusal the binary can answer (schema 11's `orchestrateapi.Failure`, every kind):
 * `retry`, a fault of the store or the host, not of the command: the write is kept and tried again as one made while the
 * binary was missing, and the ledger is unavailable for that reason meanwhile; `drop`, a refusal of the command itself,
 * which no retry changes: logged and dropped (`AlreadyExists` and `CommandReused` silently: the write is already in).
 */
export const REFUSALS = {
  StoreFailed: "retry",
  Unavailable: "retry",
  Malformed: "retry",
  GitFailed: "retry",
  LandingBusy: "retry",
  NotFound: "drop",
  AlreadyExists: "drop",
  InvalidTransition: "drop",
  CommandReused: "drop",
  InvalidInput: "drop",
  Unverified: "drop",
  NotAcceptedHead: "drop",
  LaneHeld: "drop",
  NotOwner: "drop",
  StaleHead: "drop",
  NoLease: "drop",
  NoProject: "drop",
  QueryUnsupported: "drop",
} as const satisfies Record<string, "retry" | "drop">

/** Whether a refusal is a fault of the store or the host (`REFUSALS`): a kind the table does not name is the command's. */
export const isFault = (refusal: Refusal): boolean => Object.entries(REFUSALS).some(([kind, does]) => kind === refusal._tag && does === "retry")

/** A command the binary refused (its `refusal._tag` the kind): no retry changes it. */
export class LedgerRefused extends Schema.TaggedError<LedgerRefused>()("LedgerRefused", { refusal: Refusal }) {}

/** Refusals that say the write is already in: the same command or the same row again. */
export const ALREADY = ["AlreadyExists", "CommandReused"]

/** A refusal as one line, for the log. */
export const refusalLine = (refusal: Refusal): string =>
  [refusal._tag, ...[refusal.field, refusal.kind, refusal.id, refusal.why, refusal.reason].flatMap((part) => Option.toArray(Option.fromUndefinedOr(part)))].join(" ")

// ── What the plugin reads ──

/** A session as the ledger holds it. */
export const SessionRow = Schema.Struct({
  id: Schema.String,
  repo: Schema.Option(Schema.String),
  run: Schema.Option(Schema.String),
  unit: Schema.Option(Schema.String),
  role: Schema.Option(Schema.String),
  round: Schema.Option(Schema.Number),
  parent: Schema.Option(Schema.String),
  agent: Schema.Option(Schema.String),
  model: Schema.Option(Schema.String),
  started: Schema.Option(Schema.String),
  ended: Schema.Option(Schema.String),
  firstStart: Schema.Option(Schema.String),
  outcome: Schema.Option(Schema.String),
  verdict: Schema.Option(Schema.String),
  host: Schema.Option(Schema.String),
})
export type SessionRow = typeof SessionRow.Type

/**
 * Which sessions a read wants: each field given narrows it; `since` is the earliest first start (ISO 8601), `open`
 * a session that started and has no end, `id` the one session, `liveOr` a session that has not ended, or started again
 * since its end, and those it names whatever their state.
 */
export interface SessionFilter {
  readonly parent: Option.Option<string>
  readonly agents: Option.Option<ReadonlyArray<string>>
  readonly since: Option.Option<string>
  readonly repo: Option.Option<string>
  readonly host: Option.Option<string>
  readonly open: boolean
  readonly id: Option.Option<string>
  readonly liveOr: Option.Option<ReadonlyArray<string>>
}

/** The sessions a read wants, from the fields given. */
export const sessionsWhere = (given: {
  readonly parent?: string
  readonly agents?: ReadonlyArray<string>
  readonly since?: string
  readonly repo?: string
  readonly host?: string
  readonly open?: boolean
  readonly id?: string
  readonly liveOr?: ReadonlyArray<string>
}): SessionFilter => ({
  parent: Option.fromUndefinedOr(given.parent),
  agents: Option.fromUndefinedOr(given.agents),
  since: Option.fromUndefinedOr(given.since),
  repo: Option.fromUndefinedOr(given.repo),
  host: Option.fromUndefinedOr(given.host),
  open: given.open === true,
  id: Option.fromUndefinedOr(given.id),
  liveOr: Option.fromUndefinedOr(given.liveOr),
})

/** A unit as the ledger holds it. */
export const UnitRow = Schema.Struct({
  repo: Schema.String,
  run: Schema.String,
  id: Schema.String,
  status: Schema.String,
  phase: Schema.String,
  round: Schema.Number,
  head: Schema.Option(Schema.String),
  landed: Schema.Option(Schema.String),
  lane: Schema.Option(Schema.String),
  branch: Schema.Option(Schema.String),
  updatedAt: Schema.String,
})
export type UnitRow = typeof UnitRow.Type

/** Whether a session row passes a filter (the double's reading of the SQL below). */
export const passes = (filter: SessionFilter, row: SessionRow): boolean => {
  const holds = <A>(wanted: Option.Option<A>, test: (want: A) => boolean) => Option.match(wanted, { onNone: () => true, onSome: test })
  return (
    holds(filter.parent, (parent) => Option.contains(row.parent, parent)) &&
    holds(filter.agents, (agents) => Option.exists(row.agent, (agent) => agents.includes(agent))) &&
    holds(filter.repo, (repo) => Option.contains(row.repo, repo)) &&
    holds(filter.host, (host) => Option.contains(row.host, host)) &&
    holds(filter.id, (id) => row.id === id) &&
    (!filter.open || (Option.isSome(row.started) && Option.isNone(row.ended))) &&
    holds(filter.liveOr, (ids) => Option.isNone(row.ended) || Option.exists(Option.all([row.started, row.ended]), ([started, ended]) => started > ended) || ids.includes(row.id)) &&
    holds(filter.since, (since) => Option.exists(Option.orElse(row.firstStart, () => row.started), (start) => start >= since))
  )
}

/** Text as an SQL string literal. */
export const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`

/** The most rows one page of a read takes (the binary's `query` takes at most 500), and the most pages one read takes. */
export const PAGE = 500
export const PAGES = 20

/** One page of a read's query: its rows from `page * PAGE` on. */
export const paged = (sql: string, page: number): string => `${sql} LIMIT ${PAGE} OFFSET ${page * PAGE}`

const SESSION_COLUMNS = "id, repo, run, unit_id, role, round, parent, agent, model, started, ended, first_start, outcome, verdict, host"

/** The query that reads the sessions a filter wants, oldest first start first. */
export const sessionsSql = (filter: SessionFilter): string => {
  const where = [
    `harness = ${quoted(HARNESS)}`,
    ...Option.toArray(Option.map(filter.parent, (parent) => `parent = ${quoted(parent)}`)),
    ...Option.toArray(Option.map(filter.agents, (agents) => `agent IN (${[...agents, ""].map(quoted).join(", ")})`)),
    ...Option.toArray(Option.map(filter.repo, (repo) => `repo = ${quoted(repo)}`)),
    ...Option.toArray(Option.map(filter.host, (host) => `host = ${quoted(host)}`)),
    ...Option.toArray(Option.map(filter.id, (id) => `id = ${quoted(id)}`)),
    ...Arr.filter(["started IS NOT NULL AND ended IS NULL"], () => filter.open),
    ...Option.toArray(Option.map(filter.liveOr, (ids) => `(ended IS NULL OR started > ended OR id IN (${[...ids, ""].map(quoted).join(", ")}))`)),
    ...Option.toArray(Option.map(filter.since, (since) => `COALESCE(first_start, started) >= ${quoted(since)}`)),
  ]
  return `SELECT ${SESSION_COLUMNS} FROM sessions WHERE ${where.join(" AND ")} ORDER BY COALESCE(first_start, started), id`
}

/**
 * The query that reads every root that started a step, host-wide (every project): the parent of each child row that
 * names a unit, with the newest start of its children (`COALESCE(started, first_start)`, ISO 8601), once each.
 */
export const stepRootsSql = (): string =>
  `SELECT parent, MAX(COALESCE(started, first_start)) FROM sessions WHERE harness = ${quoted(HARNESS)} AND unit_id IS NOT NULL AND parent IS NOT NULL GROUP BY parent ORDER BY parent`

/** A root that started a step, and when it last did, epoch ms. */
export interface StepRoot {
  readonly sessionID: string
  readonly at: number
}

/** The step roots of a `stepRootsSql` answer; a start that does not read as a time is the epoch's end (never older than an entry). */
export const stepRootsOf = (answer: QueryAnswer): ReadonlyArray<StepRoot> =>
  answer.rows.flatMap((row) =>
    Option.toArray(Option.map(textAt(row, 0), (sessionID) => ({ sessionID, at: Option.getOrElse(Option.filter(Option.map(textAt(row, 1), Date.parse), Number.isFinite), () => Number.MAX_SAFE_INTEGER) }))),
  )

/** A start as epoch ms; one that does not read as a time is the epoch's end (never older than an entry). */
const startOf = (started: Option.Option<string>) => Option.getOrElse(Option.filter(Option.map(started, Date.parse), Number.isFinite), () => Number.MAX_SAFE_INTEGER)

/** `roots` once each, with its newest start, by session id. */
export const newestRoots = (roots: ReadonlyArray<StepRoot>): ReadonlyArray<StepRoot> => {
  const newest = new Map<string, number>()
  for (const root of roots) newest.set(root.sessionID, Math.max(root.at, Option.getOrElse(Option.fromUndefinedOr(newest.get(root.sessionID)), () => 0)))
  return Arr.sort(
    [...newest].map(([sessionID, at]) => ({ sessionID, at })),
    Order.mapInput(Order.String, (root: StepRoot) => root.sessionID),
  )
}

/** The step roots of `rows` (the double's reading of `stepRootsSql`). */
export const stepRootsIn = (rows: ReadonlyArray<SessionRow>): ReadonlyArray<StepRoot> =>
  newestRoots(rows.flatMap((row) => Option.toArray(Option.map(Option.filter(row.parent, () => Option.isSome(row.unit)), (sessionID) => ({ sessionID, at: startOf(Option.orElse(row.started, () => row.firstStart)) })))))

/**
 * The step root a write records, if it is a step's start: a child's report naming its parent and its unit. Retention
 * reads it as its root's protection, so a kept write of one is never dropped past the journal's cap, and a read of the
 * step roots takes the journaled ones too.
 */
export const stepStartOf = (write: LedgerWrite): Option.Option<StepRoot> =>
  Option.flatMap(
    Option.liftPredicate(write, (each): each is Extract<LedgerWrite, { readonly _tag: "SessionReport" }> => each._tag === "SessionReport"),
    (report) =>
      Option.map(
        Option.filter(Option.fromUndefinedOr(report.fields.parent), () => Option.isSome(Option.fromUndefinedOr(report.fields.unit))),
        (sessionID) => ({ sessionID, at: startOf(Option.fromUndefinedOr(report.fields.started)) }),
      ),
  )

/** The query that reads a repository's units, oldest first. */
export const unitsSql = (repo: string): string =>
  `SELECT repo, run, id, status, phase, round, head, landed, lane, branch, updated_at FROM units WHERE repo = ${quoted(repo)} ORDER BY created_at, run, id`

// ── The binary's query answer ──

const Cell = Schema.Union([
  Schema.TaggedStruct("CellNull", {}),
  Schema.TaggedStruct("CellInt", { value: Schema.Number }),
  Schema.TaggedStruct("CellReal", { value: Schema.Number }),
  Schema.TaggedStruct("CellText", { value: Schema.String }),
  Schema.TaggedStruct("CellBlob", { hex: Schema.String }),
])
type Cell = typeof Cell.Type

/** A `query` answer: its columns and rows of cells. */
export const QueryAnswer = Schema.Struct({ columns: Schema.Array(Schema.String), rows: Schema.Array(Schema.Array(Cell)), truncated: Schema.Boolean })
export type QueryAnswer = typeof QueryAnswer.Type

const textIn = Match.type<Cell>().pipe(
  Match.tag("CellText", (cell) => Option.some(cell.value)),
  Match.orElse(() => Option.none<string>()),
)
const numberIn = Match.type<Cell>().pipe(
  Match.tag("CellInt", "CellReal", (cell) => Option.some(cell.value)),
  Match.orElse(() => Option.none<number>()),
)
/** The text in a row's cell `at`; none for another kind of cell, or none there. */
export const textAt = (row: ReadonlyArray<Cell>, at: number): Option.Option<string> => Option.flatMap(Arr.get(row, at), textIn)
/** The number in a row's cell `at`. */
export const numberAt = (row: ReadonlyArray<Cell>, at: number): Option.Option<number> => Option.flatMap(Arr.get(row, at), numberIn)

/** The session rows of a `sessionsSql` answer. */
export const sessionRowsOf = (answer: QueryAnswer): ReadonlyArray<SessionRow> =>
  answer.rows.flatMap((row) =>
    Option.toArray(
      Option.map(textAt(row, 0), (id) => ({
        id,
        repo: textAt(row, 1),
        run: textAt(row, 2),
        unit: textAt(row, 3),
        role: textAt(row, 4),
        round: numberAt(row, 5),
        parent: textAt(row, 6),
        agent: textAt(row, 7),
        model: textAt(row, 8),
        started: textAt(row, 9),
        ended: textAt(row, 10),
        firstStart: textAt(row, 11),
        outcome: textAt(row, 12),
        verdict: textAt(row, 13),
        host: textAt(row, 14),
      })),
    ),
  )

/**
 * The query that reads a unit's recorded plans, in the order the ledger accepted them: every plan command of the unit,
 * whatever form its id has (the steps' and the one before them), read from the command's payload.
 */
export const plansSql = (key: { readonly repo: string; readonly run: string; readonly unit: string }): string =>
  `SELECT command_id, json_extract(payload_json, '$.phase.value._tag'), json_extract(payload_json, '$.round.value') FROM commands WHERE json_extract(payload_json, '$._tag') = 'PlanUnit' AND json_extract(payload_json, '$.unit.repo') = ${quoted(key.repo)} AND json_extract(payload_json, '$.unit.run') = ${quoted(key.run)} AND json_extract(payload_json, '$.unit.id') = ${quoted(key.unit)} ORDER BY rowid`

/** The binary's phase tag (`PhaseImplement`) as a phase. */
const phaseOfTag = (tag: string): Option.Option<Phase> => Option.fromUndefinedOr(PHASES.find((phase) => `Phase${phase.charAt(0).toUpperCase()}${phase.slice(1)}` === tag))

/** The plans of a `plansSql` answer. */
export const planStepsOf = (answer: QueryAnswer): ReadonlyArray<PlanStep> =>
  answer.rows.flatMap((row) => Option.toArray(Option.map(textAt(row, 0), (commandId) => ({ commandId, phase: Option.flatMap(textAt(row, 1), phaseOfTag), round: numberAt(row, 2) }))))

/** The unit rows of a `unitsSql` answer. */
export const unitRowsOf = (answer: QueryAnswer): ReadonlyArray<UnitRow> =>
  answer.rows.flatMap((row) =>
    Option.toArray(
      Option.all({ repo: textAt(row, 0), run: textAt(row, 1), id: textAt(row, 2), status: textAt(row, 3), phase: textAt(row, 4), updatedAt: textAt(row, 10) }).pipe(
        Option.map((known) => ({
          ...known,
          round: Option.getOrElse(numberAt(row, 5), () => 0),
          head: textAt(row, 6),
          landed: textAt(row, 7),
          lane: textAt(row, 8),
          branch: textAt(row, 9),
        })),
      ),
    ),
  )

// ── Down ──

/** Why the ledger is not used now, as the orchestrate status says it once: `no project: <why>` for a checkout in none. */
export const unavailableLine = (unavailable: { readonly reason: string; readonly noProject?: boolean }): string => {
  if (unavailable.noProject === true) return `no project: ${unavailable.reason}`
  return `ledger unavailable: ${unavailable.reason}`
}
