// The rows a derived checkpoint is built from (mods/orchestrate/checkpoint.ts), read from where each lives: the owner's
// commitments from the commitment record, his open asks from the questions plugin, the queue from the queue plugin,
// the open units, unrouted hand-backs and standing rules from the host's ledger, and his turns from the session store.
//
// Every source is read at once under ONE shared budget (BUDGET_MS from the first read's start): a source that fails or
// does not answer in time gives one UNREAD row in the section it would have filled, naming it and the read to make,
// never an empty section that reads as "nothing open", and never a wait past the budget. Nothing here reads a clock
// into a row: a time on a row is the row's own (when an ask was put), never the time now.
import { Array as Arr, Cause, DateTime, Duration, Effect, Option, Result, Schema } from "effect"
import { flow } from "effect/Function"
import { checkpointOf, type Cursor, type Row, type Turn } from "@dotfiles/opencode-orchestrate/checkpoint"
import { OWNER_KINDS, type Commitment, type Snapshot } from "@dotfiles/opencode-orchestrate/record"
import { numberAt, QueryAnswer, quoted, textAt, type UnitRow } from "@dotfiles/opencode-orchestrate/ledger-store"

/** The one budget every source of a checkpoint shares, from the first read's start. */
export const BUDGET_MS = 5_000

/** The checkpoint's size budget, in characters (checkpointOf cuts words past it, never an id or a reference). */
export const TEXT_BUDGET = 40_000

/** One place rows come from: what it is called, the section its rows fill, the read that stands in when it is unread. */
export interface Source {
  readonly name: string
  readonly kind: Row["kind"]
  /** What the agent runs to read it itself. */
  readonly how: string
  readonly read: Effect.Effect<ReadonlyArray<Row>, string>
}

/** The row that stands for a source not read: in its own section, saying so and how to read it. */
export const unreadRow = (source: Pick<Source, "name" | "kind" | "how">, why: string): Row => ({
  id: `UNREAD-${source.name}`,
  kind: source.kind,
  state: "open",
  words: `UNREAD: ${source.name} not read (${why}), so this section does not say what is open; read it before acting: ${source.how}`,
  refs: [],
  waitsOn: [],
  askedAt: Option.none(),
  replaces: [],
})

/** `items` that `keep` holds, each made into its row, in one pass. */
const kept = <A, B>(items: ReadonlyArray<A>, keep: (item: A) => boolean, make: (item: A) => B): ReadonlyArray<B> =>
  items.flatMap((item) => Option.toArray(Option.map(Option.liftPredicate(item, keep), make)))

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

/**
 * Every source read at once, under one budget shared from the start: the rows read, and an UNREAD row for each source
 * that failed or did not answer in time. Never fails and never waits past the budget.
 */
export const gather = (sources: ReadonlyArray<Source>, budgetMs: number = BUDGET_MS): Effect.Effect<ReadonlyArray<Row>> =>
  Effect.forEach(sources, (source) => Effect.map(bounded(source.read, budgetMs), Result.getOrElse((why) => [unreadRow(source, why)])), { concurrency: sources.length }).pipe(
    Effect.map((each) => each.flat()),
  )

// ── The commitment record ──

const iso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

/**
 * The owner's commitments as directives: an open one is open, a landed one done, a decided one withdrawn. An ended one is
 * listed only when it ended at or after `since` (the previous checkpoint), so "ended" means ended since then. Every other
 * open commitment is work.
 */
export const commitmentRowsOf = (snapshot: Pick<Snapshot, "commitments">, since: Option.Option<string>): ReadonlyArray<Row> =>
  [...snapshot.commitments.values()].flatMap((row): ReadonlyArray<Row> => {
    const owners = OWNER_KINDS.includes(row.sourceKind)
    const waits = row.after.filter((each) => each.kind === "commitment-closed").map((each) => each.ref)
    if (!owners) {
      if (row.state !== "open") return []
      const owner = Option.getOrElse(row.ownerLane, () => "unowned")
      return [{ id: row.id, kind: "work", state: "open", words: `commitment [${owner}] ${row.title}`, refs: [], waitsOn: waits, askedAt: Option.none(), replaces: [] }]
    }
    if (row.state !== "open" && !Option.exists(since, (from) => row.updatedAt >= from)) return []
    return [{ id: row.id, kind: "directive", state: stateOf(row), words: Option.getOrElse(row.quote, () => row.title), refs: [row.sourceRef], waitsOn: waits, askedAt: Option.none(), replaces: [] }]
  })

const stateOf = (row: Commitment): Row["state"] => {
  if (row.state === "landed") return "done"
  if (row.state === "decided") return "withdrawn"
  return "open"
}

// ── The questions plugin ──

const Question = Schema.Struct({ id: Schema.String, sessionID: Schema.String, question: Schema.String, askedAt: Schema.Number, to: Schema.OptionFromOptional(Schema.String) })
/** The questions' `open` answer; one with no `complete` is the plugin's answer when its store did not read. */
export const OpenAnswer = Schema.Struct({ questions: Schema.Array(Question), complete: Schema.OptionFromOptional(Schema.Literal(true)) })
/** The questions plugin's `open` answer, read. */
export const decodeOpen = flow(Schema.decodeUnknownEffect(OpenAnswer), Effect.mapError(() => "its answer did not read"))

/** An ask as a row names it: its id in the asking session, its asker's prefix taken off. */
export const askId = (ask: string, sessionID: string): string => Option.getOrElse(Option.map(Option.liftPredicate(ask, (each) => each.startsWith(`${sessionID}:`)), (each) => each.slice(sessionID.length + 1)), () => ask)

/** The owner's open asks of `sessionID` (questions it asked and put to no session): when each was put, citing it. */
export const askRowsOf =
  (sessionID: string) =>
  (open: typeof OpenAnswer.Type): Effect.Effect<ReadonlyArray<Row>, string> =>
    Effect.as(
      Effect.fromOption(open.complete).pipe(Effect.mapError(() => "its store did not read")),
      kept(
        open.questions,
        (question) => question.sessionID === sessionID && Option.isNone(question.to),
        (question): Row => ({ id: question.id, kind: "ask", state: "open", words: question.question, refs: [`${sessionID}:${question.id}`], waitsOn: [], askedAt: Option.some(iso(question.askedAt)), replaces: [] }),
      ),
    )

// ── The queue plugin ──

const Item = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: Schema.String,
  detail: Schema.OptionFromOptional(Schema.String),
  ask: Schema.OptionFromOptional(Schema.String),
  after: Schema.OptionFromOptional(Schema.Array(Schema.String)),
})
export const QueueAnswer = Schema.Struct({ items: Schema.Array(Item) })
/** The queue plugin's `get` answer, read. */
export const decodeQueue = flow(Schema.decodeUnknownEffect(QueueAnswer), Effect.mapError(() => "its answer did not read"))

/** The queue's items not done, as work: each waits on the ask it names and the items it is after. */
export const queueRowsOf =
  (sessionID: string) =>
  (queue: typeof QueueAnswer.Type): ReadonlyArray<Row> =>
    kept(
      queue.items,
      (item) => item.state !== "done",
      (item): Row => ({
        id: `queue:${item.id}`,
        kind: "work",
        state: "open",
        words: `[${item.state}] ${item.text}${Option.getOrElse(Option.map(item.detail, (detail) => ` (${detail})`), () => "")}`,
        refs: [],
        waitsOn: [
          ...Option.toArray(Option.map(Option.filter(item.ask, (ask) => ask !== ""), (ask) => askId(ask, sessionID))),
          ...Option.getOrElse(item.after, () => []).map((id) => `queue:${id}`),
        ],
        askedAt: Option.none(),
        replaces: [],
      }),
    )

// ── The ledger ──

/** The hand-backs of `repo` the orchestrator has not routed. */
export const handBacksSql = (repo: string) =>
  `SELECT run, unit_id, role, round, verdict, document FROM hand_backs WHERE repo = ${quoted(repo)} AND routing = 'unrouted' ORDER BY recorded_at, run, unit_id`
/** The owner's standing rules and rulings: open decisions of those categories. */
export const RULES_SQL = "SELECT id, body, refs_json FROM decisions WHERE status = 'open' AND category IN ('rule', 'ruling') ORDER BY created_at, id"
/** The ledger's position the rows were read at. */
export const SEQ_SQL = "SELECT MAX(seq) FROM events"

/** A ledger query's answer, read. */
export const decodeQuery = flow(Schema.decodeUnknownEffect(QueryAnswer), Effect.mapError(() => "the ledger's answer did not read"))
const text = (row: QueryAnswer["rows"][number], at: number) => Option.getOrElse(textAt(row, at), () => "")
const Refs = Schema.fromJsonString(Schema.Array(Schema.String))

/** The units still moving (open) or waiting on their land (accepted), as work. */
export const unitRowsOf = (units: ReadonlyArray<UnitRow>): ReadonlyArray<Row> =>
  kept(
    units,
    (unit) => unit.status === "open" || unit.status === "accepted",
    (unit): Row => ({
      id: `unit:${unit.run}/${unit.id}`,
      kind: "work",
      state: "open",
      words: `${unit.status} ${unit.phase} r${unit.round}${Option.getOrElse(Option.map(unit.lane, (lane) => ` in ${lane}`), () => "")}`,
      refs: [],
      waitsOn: [],
      askedAt: Option.none(),
      replaces: [],
    }),
  )

export const handBackRowsOf = (answer: QueryAnswer): ReadonlyArray<Row> =>
    answer.rows.map((row): Row => ({
      id: `hand-back:${text(row, 0)}/${text(row, 1)} ${text(row, 2)} r${Option.getOrElse(numberAt(row, 3), () => 0)}`,
      kind: "work",
      state: "open",
      words: `unrouted ${text(row, 4)}: ${text(row, 5)}`,
      refs: [],
      waitsOn: [],
      askedAt: Option.none(),
      replaces: [],
    }))

export const ruleRowsOf = (answer: QueryAnswer): ReadonlyArray<Row> =>
    answer.rows.map((row): Row => ({
      id: text(row, 0),
      kind: "rule",
      state: "open",
      words: text(row, 1),
      refs: Option.getOrElse(Option.flatMap(textAt(row, 2), Schema.decodeUnknownOption(Refs)), () => []),
      waitsOn: [],
      askedAt: Option.none(),
      replaces: [],
    }))

/** The newest event's seq, or 0 for a ledger with none. */
export const seqOf = (answer: QueryAnswer): number => Option.getOrElse(Option.flatMap(Arr.head(answer.rows), (row) => numberAt(row, 0)), () => 0)

// ── The session's turns ──

/** A message of the session's context, as the host's store gives it. */
export interface Seen {
  readonly id: string
  readonly type: string
  readonly text: string
  /** When it was made, epoch ms. */
  readonly at: number
}

/**
 * The range a compaction replaces (the session's context: from its newest checkpoint on) and the owner's turns in it,
 * by the same reference a commitment cites (`<session>/<message>`). Only a `user` message is his: a synthetic one
 * (a harness note, a wake, a subagent's result) never is.
 */
export interface Range {
  readonly cursor: Cursor
  readonly turns: ReadonlyArray<Turn>
}

export const rangeOf = (messages: ReadonlyArray<Seen>, sessionID: string, ledgerSeq: number): Range => {
  const idOf = (message: Option.Option<Seen>) => Option.getOrElse(Option.map(message, (each) => each.id), () => "-")
  return {
    cursor: { session: sessionID, first: idOf(Arr.head(messages)), last: idOf(Arr.last(messages)), count: messages.length, ledgerSeq },
    turns: kept(messages, (message) => message.type === "user", (message): Turn => ({ ref: `${sessionID}/${message.id}`, text: message.text })),
  }
}

// ── The checkpoint ──

/** What a derived checkpoint reads, each read once and all at once. */
export interface Reads {
  readonly sessionID: string
  /** The session's context: the range the compaction replaces. */
  readonly messages: Effect.Effect<ReadonlyArray<Seen>, string>
  /** The ledger's newest event's seq. */
  readonly seq: Effect.Effect<number, string>
  /** The row sources; `since` is when the replaced range began (its first message), none when it did not read. */
  readonly sources: (since: Effect.Effect<Option.Option<string>>) => ReadonlyArray<Source>
}

/** His turns, when they did not read: one line in their own section, naming the read that stands in. */
export const unreadTurns = (why: string): Turn => ({
  ref: "UNREAD-turns",
  text: `UNREAD: his turns were not read (${why}), so this section does not hold them; read them before acting: sessions_read() with no arguments`,
})

/**
 * The derived checkpoint of `reads.sessionID`: every source, the session's turns and the ledger's seq read at once under
 * one budget, then checkpointOf over what came back. Never fails and never waits past the budget: what did not read
 * stands as a named UNREAD line in its own section.
 */
export const derive = (reads: Reads, budgetMs: number = BUDGET_MS, textBudget: number = TEXT_BUDGET): Effect.Effect<string> =>
  Effect.gen(function* () {
    const messages = yield* Effect.cached(bounded(reads.messages, budgetMs))
    const since = Effect.map(messages, (read) => Option.map(Option.flatMap(Result.getSuccess(read), Arr.head), (first) => iso(first.at)))
    const [rows, seen, seq] = yield* Effect.all([gather(reads.sources(since), budgetMs), messages, bounded(reads.seq, budgetMs)], { concurrency: 3 })
    const range = rangeOf(Result.getOrElse(seen, () => []), reads.sessionID, Result.getOrElse(seq, () => 0))
    const turns = Result.match(seen, { onSuccess: () => range.turns, onFailure: (why) => [unreadTurns(why)] })
    return checkpointOf({ rows: Option.some(rows), turns, cursor: range.cursor }, textBudget)
  })
