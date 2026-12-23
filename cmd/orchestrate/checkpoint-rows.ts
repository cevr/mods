// What a compaction's checkpoint is read from (the view itself: mods/log-view/checkpoint.ts checkpointOfLog): the
// session's turns from the session store, its log by the memory plugin's raw read (mods/log-view/session-log.ts), and the sections no fold of the
// log exists for yet, each from its own store and labelled so in the text: the owner's commitments from the commitment
// record, the standing rules and the unrouted hand-backs from the host's ledger, and the alarms, monitors and latches
// from the wakes.
//
// Every read starts at once under ONE shared budget (BUDGET_MS from the first read's start): one that fails or does not
// answer in time stands UNREAD in its own section, naming why and the read to make, never as an empty section that
// reads as "nothing open", and never a wait past the budget. Nothing here reads a clock into a row: a time on a row is
// the row's own (when an alarm is due), never the time now.
import { Array as Arr, Boolean as Bool, Cause, Clock, DateTime, Duration, Effect, Fiber, Option, Result, Schema } from "effect"
import { flow } from "effect/Function"
import { checkpointOfLog, previousOf, type SeenTurn, type StoredRow, type StoredSection, type TurnRecord, unvouchedOf, type Vouched } from "../../mods/log-view/checkpoint.ts"
import { BOUNDS, refOf } from "../../mods/log-view/checkpoint-grammar.ts"
import { OWNER_KINDS, type Snapshot } from "@dotfiles/opencode-orchestrate/record"
import { numberAt, QueryAnswer, quoted, textAt } from "@dotfiles/opencode-orchestrate/ledger-store"

/** The one budget every read of a checkpoint shares, from the first read's start. */
export const BUDGET_MS = 5_000

// How an agent compacts, decided in one place for the compaction hook and the plugin's rpc alike.
export { checkpointWay, type Way } from "@dotfiles/opencode-orchestrate/checkpoint-way"

/** A section no fold of the log exists for: its name, the read the agent makes itself, and the read of its store. */
export interface StoredSource {
  readonly name: string
  /** What the agent runs to read it itself. */
  readonly how: string
  readonly read: Effect.Effect<ReadonlyArray<StoredRow>, string>
}

/** Why a read failed, in one line. */
const whyOf = (cause: Cause.Cause<string>): string =>
  Option.getOrElse(Option.map(Cause.findErrorOption(cause), (why) => why.split("\n")[0] ?? why), () => "it failed")

/** A read under the budget: its value, or why it did not read (failed, died or did not answer in time). */
const bounded = <A>(effect: Effect.Effect<A, string>, budgetMs: number): Effect.Effect<Result.Result<A, string>> =>
  Effect.suspend(() => effect).pipe(
    Effect.timeoutOption(Duration.millis(budgetMs)),
    Effect.map((read) => Result.fromOption(read, () => `no answer in ${budgetMs / 1000} s`)),
    Effect.catchCause((cause) => Effect.succeed(Result.fail(whyOf(cause)))),
  )

/** Every stored section read at once under one budget: its rows, or why they did not read. Never fails, never waits past the budget. */
export const gatherStored = (sources: ReadonlyArray<StoredSource>, budgetMs: number = BUDGET_MS): Effect.Effect<ReadonlyArray<StoredSection>> =>
  Effect.forEach(sources, (source) => Effect.map(bounded(source.read, budgetMs), (rows): StoredSection => ({ name: source.name, how: source.how, rows })), { concurrency: Math.max(1, sources.length) })

/** What a checkpoint reads, each once and all at once. */
export interface LogReads {
  readonly sessionID: string
  /** The session's turns as the host holds them. */
  readonly turns: Effect.Effect<ReadonlyArray<SeenTurn>, string>
  /** The session's log, each record with its turn: whole, or what the checkpoint before carried and every record since. */
  readonly records: Effect.Effect<ReadonlyArray<TurnRecord>, string>
  /**
   * The session's log after the checkpoint before (none: whole), read apart: what ended since is named from it, so a
   * session too long to read from its first turn still names it. Absent, it is taken from `records`.
   */
  readonly since?: (previous: Option.Option<string>) => Effect.Effect<ReadonlyArray<TurnRecord>, string>
  readonly stored: ReadonlyArray<StoredSource>
  /**
   * The questions' and the queue's own stores, read only for a section the log cannot vouch for (a log the pair before
   * this one wrote it in, with no record of this pair's since: mods/log-view/checkpoint.ts unvouchedOf).
   */
  readonly fromStore: Readonly<Record<Vouched, Effect.Effect<ReadonlyArray<StoredRow>, string>>>
}

/**
 * The checkpoint of `reads.sessionID`: its turns, its log and every stored section read at once under one budget; then,
 * in what is left of it, the store of each section the log cannot vouch for; then the view over what came back. Never
 * fails and never waits past the budget.
 */
export const logCheckpoint = (reads: LogReads, budgetMs: number = BUDGET_MS): Effect.Effect<string> =>
  Effect.gen(function* () {
    const began = yield* Clock.currentTimeMillis
    // The turns are read once, for their own sections and for where the checkpoint before stands.
    const reading = yield* Effect.forkScoped(Effect.suspend(() => reads.turns))
    const sinceRead = Option.map(Option.fromUndefinedOr(reads.since), (since) => Effect.flatMap(Fiber.join(reading), (seen) => since(previousOf(seen))))
    const [turns, records, since, stored] = yield* Effect.all(
      [bounded(Fiber.join(reading), budgetMs), bounded(reads.records, budgetMs), Effect.transposeOption(Option.map(sinceRead, (read) => bounded(read, budgetMs))), gatherStored(reads.stored, budgetMs)],
      { concurrency: "unbounded" },
    )
    const left = Math.max(0, budgetMs - ((yield* Clock.currentTimeMillis) - began))
    const unvouched = Result.match(records, { onFailure: (): ReadonlyArray<Vouched> => [], onSuccess: unvouchedOf })
    const fromStore = yield* Effect.forEach(unvouched, (section) => Effect.map(bounded(reads.fromStore[section], left), (rows) => ({ section, rows })), { concurrency: 2 })
    return checkpointOfLog({ session: reads.sessionID, turns, records, ...Option.match(since, { onNone: () => ({}), onSome: (read) => ({ since: read }) }), stored, fromStore })
  }).pipe(Effect.scoped)

// ── The questions' and the queue's stores, for a log that cannot vouch for them ──

const QueueAnswer = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String, state: Schema.String, ask: Schema.optional(Schema.String) })),
  complete: Schema.optional(Schema.Literal(true)),
})
/** The queue's `get` answer, read. */
export const decodeQueueAnswer = flow(Schema.decodeUnknownEffect(QueueAnswer), Effect.mapError(() => "its answer did not read"))

/** The session's queue items not done, as the checkpoint's queue section words them. */
export const queueRowsOf = (answer: typeof QueueAnswer.Type): Effect.Effect<ReadonlyArray<StoredRow>, string> =>
  Effect.as(
    Effect.fromOption(Option.fromUndefinedOr(answer.complete)).pipe(Effect.mapError(() => "its store did not read")),
    answer.items
      .filter((item) => item.state !== "done")
      .map((item) => ({
        id: "queue:" + item.id,
        words: "[" + item.state + "] " + item.text + Option.getOrElse(Option.map(Option.filter(Option.fromUndefinedOr(item.ask), (ask) => ask.length > 0), (ask) => " (waits on his answer to " + ask + ")"), () => ""),
      })),
  )

const OpenAnswer = Schema.Struct({
  questions: Schema.Array(Schema.Struct({ id: Schema.String, sessionID: Schema.String, question: Schema.String, assume: Schema.String, askedAt: Schema.Number })),
  complete: Schema.optional(Schema.Literal(true)),
})
/** The questions' `open` answer, read; one without `complete` is the plugin's answer when its store did not read. */
export const decodeOpenAnswer = flow(Schema.decodeUnknownEffect(OpenAnswer), Effect.mapError(() => "its answer did not read"))

/** The session's open questions, as the checkpoint's questions section words them. */
export const questionRowsOf =
  (sessionID: string) =>
  (answer: typeof OpenAnswer.Type): Effect.Effect<ReadonlyArray<StoredRow>, string> =>
    Effect.as(
      Effect.fromOption(Option.fromUndefinedOr(answer.complete)).pipe(Effect.mapError(() => "its store did not read")),
      answer.questions
        .filter((question) => question.sessionID === sessionID)
        .map((question) => ({ id: "question:" + question.id, words: question.question + " (asked " + iso(question.askedAt) + "; assumed meanwhile: " + question.assume + ")" })),
    )

// ── What a subagent was given to do ──

/** How many characters of a subagent's task its section carries: the rest is one read away, within the section's bound. */
const TASK_SHOWN = 1_500

const FirstTurns = Schema.Struct({ messages: Schema.Array(Schema.Struct({ messageID: Schema.String, type: Schema.String, text: Schema.optionalKey(Schema.String) })) })
/** A raw read of a session's first turns, read. */
export const decodeFirstTurns = flow(Schema.decodeUnknownEffect(FirstTurns), Effect.mapError(() => "the read of its first turns answered in another form"))

/** The first message a session was given, cut to `TASK_SHOWN`, cited by its turn; how much is cut is said on its line. */
export const taskRowsOf =
  (sessionID: string) =>
  (first: typeof FirstTurns.Type): Effect.Effect<ReadonlyArray<StoredRow>, string> =>
    Effect.fromOption(
      Option.flatMap(Arr.findFirst(first.messages, (turn) => turn.type === "user"), (turn) =>
        Option.map(Option.fromUndefinedOr(turn.text), (text): ReadonlyArray<StoredRow> => {
          const cut = Math.max(0, text.length - TASK_SHOWN)
          const rest = Bool.match(cut > 0, { onTrue: () => " … (" + cut + " more characters: read it whole before going on)", onFalse: () => "" })
          return [{ id: "[" + refOf(sessionID, turn.messageID) + "]", words: text.slice(0, TASK_SHOWN) + rest }]
        }),
      ),
    ).pipe(Effect.mapError(() => "its first turns hold no message"))

/** Whether the turns section of a checkpoint made of `turns` leaves out the first message: a checkpoint stands before it, or its words pass the bound. */
export const leavesTask = (turns: ReadonlyArray<SeenTurn>): boolean =>
  turns.some((turn) => turn.type === "compaction") || Arr.reduce(turns.filter((turn) => turn.type === "user"), 0, (sum, turn) => sum + turn.text.length) > BOUNDS.turns

// ── The commitment record ──

const iso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

/** The open commitments: the owner's as his directives, citing the turn he gave each in with his words; every other as work, by its lane. */
export const commitmentRowsOf = (snapshot: Pick<Snapshot, "commitments">): ReadonlyArray<StoredRow> =>
  [...snapshot.commitments.values()].flatMap((row): ReadonlyArray<StoredRow> => {
    if (row.state !== "open") return []
    const waits = row.after.filter((each) => each.kind === "commitment-closed").map((each) => each.ref)
    const waiting = Bool.match(waits.length === 0, { onTrue: () => "", onFalse: () => ` (waits on ${waits.join(", ")})` })
    if (!OWNER_KINDS.includes(row.sourceKind)) return [{ id: row.id, words: `work [${Option.getOrElse(row.ownerLane, () => "unowned")}] ${row.title}${waiting}` }]
    return [{ id: row.id, words: `[${row.sourceRef}]: ${Option.getOrElse(row.quote, () => row.title)}${waiting}` }]
  })

// ── The ledger ──

/** The hand-backs of `repo` the orchestrator has not routed. */
export const handBacksSql = (repo: string) =>
  `SELECT run, unit_id, role, round, verdict, document FROM hand_backs WHERE repo = ${quoted(repo)} AND routing = 'unrouted' ORDER BY recorded_at, run, unit_id`
/** The owner's standing rules and rulings: open decisions of those categories. */
export const RULES_SQL = "SELECT id, body, refs_json FROM decisions WHERE status = 'open' AND category IN ('rule', 'ruling') ORDER BY created_at, id"

/** A ledger query's answer, read. */
export const decodeQuery = flow(Schema.decodeUnknownEffect(QueryAnswer), Effect.mapError(() => "the ledger's answer did not read"))
const text = (row: QueryAnswer["rows"][number], at: number) => Option.getOrElse(textAt(row, at), () => "")
const Refs = Schema.fromJsonString(Schema.Array(Schema.String))

/** Each unrouted hand-back, however old: its unit, role and round, its verdict and its document. */
export const handBackRowsOf = (answer: QueryAnswer): ReadonlyArray<StoredRow> =>
  answer.rows.map((row) => ({
    id: `hand-back:${text(row, 0)}/${text(row, 1)}`,
    words: `${text(row, 2)} r${Option.getOrElse(numberAt(row, 3), () => 0)} unrouted ${text(row, 4)}: ${text(row, 5)}`,
  }))

/** Each open rule or ruling, in his words, with the turns it cites. */
export const ruleRowsOf = (answer: QueryAnswer): ReadonlyArray<StoredRow> =>
  answer.rows.map((row) => {
    const refs = Option.getOrElse(Option.flatMap(textAt(row, 2), Schema.decodeUnknownOption(Refs)), () => [])
    return { id: text(row, 0), words: [text(row, 1), ...refs.map((ref) => `[${ref}]`)].join(" ") }
  })

// ── The wakes ──

const Pending = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, sessionID: Schema.String, note: Schema.String, dueAt: Schema.Number })),
  complete: Schema.optional(Schema.Literal(true)),
})
/** The wakes' `pending` answer, read; one without `complete` is the plugin's answer when its store did not read. */
export const decodePending = flow(Schema.decodeUnknownEffect(Pending), Effect.mapError(() => "its answer did not read"))

/** The session's alarms, monitors and latches: what each is, its note, and when it is due. */
export const wakeRowsOf =
  (sessionID: string) =>
  (pending: typeof Pending.Type): Effect.Effect<ReadonlyArray<StoredRow>, string> =>
    Effect.as(
      Effect.fromOption(Option.fromUndefinedOr(pending.complete)).pipe(Effect.mapError(() => "its store did not read")),
      pending.entries.filter((entry) => entry.sessionID === sessionID).map((entry) => ({ id: entry.id, words: `${entry.kind} due ${iso(entry.dueAt)}: ${entry.note}` })),
    )
