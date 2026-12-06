// The rows a derived checkpoint is built from (mods/orchestrate/checkpoint.ts), read from where each lives: the owner's
// commitments from the commitment record, his open asks from the questions plugin, the queue from the queue plugin,
// the open units, unrouted hand-backs and standing rules from the host's ledger, and his turns from the session store.
//
// Every source is read at once under ONE shared budget (BUDGET_MS from the first read's start): a source that fails or
// does not answer in time gives one UNREAD row in the section it would have filled, naming it and the read to make,
// never an empty section that reads as "nothing open", and never a wait past the budget. Nothing here reads a clock
// into a row: a time on a row is the row's own (when an ask was put), never the time now.
import { Cause, Duration, Effect, Option, Schema } from "effect"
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

/** Why a read failed, in one line. */
const whyOf = (cause: Cause.Cause<string>): string =>
  Option.getOrElse(Option.map(Cause.findErrorOption(cause), (why) => why.split("\n")[0] ?? why), () => "it failed")

/** A read under the budget: its value, or why it did not read (failed, died or did not answer in time). */
type Read<A> = { readonly read: true; readonly value: A } | { readonly read: false; readonly why: string }

const bounded = <A>(effect: Effect.Effect<A, string>, budgetMs: number): Effect.Effect<Read<A>> =>
  Effect.suspend(() => effect).pipe(
    Effect.timeoutOption(Duration.millis(budgetMs)),
    Effect.map(Option.match({ onNone: (): Read<A> => ({ read: false, why: `no answer in ${budgetMs / 1000} s` }), onSome: (value): Read<A> => ({ read: true, value }) })),
    Effect.catchCause((cause) => Effect.succeed<Read<A>>({ read: false, why: whyOf(cause) })),
  )

/**
 * Every source read at once, under one budget shared from the start: the rows read, and an UNREAD row for each source
 * that failed or did not answer in time. Never fails and never waits past the budget.
 */
export const gather = (sources: ReadonlyArray<Source>, budgetMs: number = BUDGET_MS): Effect.Effect<ReadonlyArray<Row>> =>
  Effect.forEach(sources, (source) => Effect.map(bounded(source.read, budgetMs), (read) => (read.read ? read.value : [unreadRow(source, read.why)])), { concurrency: "unbounded" }).pipe(
    Effect.map((each) => each.flat()),
  )

// ── The commitment record ──

const iso = (ms: number) => new Date(ms).toISOString()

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

const Question = Schema.Struct({ id: Schema.String, sessionID: Schema.String, question: Schema.String, askedAt: Schema.Number, to: Schema.optional(Schema.String) })
/** The questions' `open` answer; one with no `complete` is the plugin's answer when its store did not read. */
export const OpenAnswer = Schema.Struct({ questions: Schema.Array(Question), complete: Schema.optional(Schema.Literal(true)) })

/** An ask as a row names it: its id in the asking session, its asker's prefix taken off. */
export const askId = (ask: string, sessionID: string): string => ask.startsWith(`${sessionID}:`) ? ask.slice(sessionID.length + 1) : ask

/** The owner's open asks of `sessionID` (questions it asked and put to no session): when each was put, citing it. */
export const askRowsOf = (answer: unknown, sessionID: string): Effect.Effect<ReadonlyArray<Row>, string> =>
  Effect.flatMap(Schema.decodeUnknownEffect(OpenAnswer)(answer).pipe(Effect.mapError(() => "its answer did not read")), (open) =>
    open.complete === true
      ? Effect.succeed(
          open.questions
            .filter((question) => question.sessionID === sessionID && question.to === undefined)
            .map((question): Row => ({ id: question.id, kind: "ask", state: "open", words: question.question, refs: [`${sessionID}:${question.id}`], waitsOn: [], askedAt: Option.some(iso(question.askedAt)), replaces: [] })),
        )
      : Effect.fail("its store did not read"),
  )

// ── The queue plugin ──

const Item = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: Schema.String,
  detail: Schema.optional(Schema.String),
  ask: Schema.optional(Schema.String),
  after: Schema.optional(Schema.Array(Schema.String)),
})
export const QueueAnswer = Schema.Struct({ items: Schema.Array(Item) })

/** The queue's items not done, as work: each waits on the ask it names and the items it is after. */
export const queueRowsOf = (answer: unknown, sessionID: string): Effect.Effect<ReadonlyArray<Row>, string> =>
  Effect.map(Schema.decodeUnknownEffect(QueueAnswer)(answer).pipe(Effect.mapError(() => "its answer did not read")), (queue) =>
    queue.items
      .filter((item) => item.state !== "done")
      .map((item): Row => ({
        id: `queue:${item.id}`,
        kind: "work",
        state: "open",
        words: `[${item.state}] ${item.text}${item.detail === undefined ? "" : ` (${item.detail})`}`,
        refs: [],
        waitsOn: [...(item.ask === undefined || item.ask === "" ? [] : [askId(item.ask, sessionID)]), ...(item.after ?? []).map((id) => `queue:${id}`)],
        askedAt: Option.none(),
        replaces: [],
      })),
  )

// ── The ledger ──

/** The hand-backs of `repo` the orchestrator has not routed. */
export const handBacksSql = (repo: string) =>
  `SELECT run, unit_id, role, round, verdict, document FROM hand_backs WHERE repo = ${quoted(repo)} AND routing = 'unrouted' ORDER BY recorded_at, run, unit_id`
/** The owner's standing rules and rulings: open decisions of those categories. */
export const RULES_SQL = "SELECT id, body, refs_json FROM decisions WHERE status = 'open' AND category IN ('rule', 'ruling') ORDER BY created_at, id"
/** The ledger's position the rows were read at. */
export const SEQ_SQL = "SELECT MAX(seq) FROM events"

const answerOf = (raw: unknown) => Schema.decodeUnknownEffect(QueryAnswer)(raw).pipe(Effect.mapError(() => "the ledger's answer did not read"))
const text = (row: QueryAnswer["rows"][number], at: number) => Option.getOrElse(textAt(row, at), () => "")
const Refs = Schema.fromJsonString(Schema.Array(Schema.String))

/** The units still moving (open) or waiting on their land (accepted), as work. */
export const unitRowsOf = (units: ReadonlyArray<UnitRow>): ReadonlyArray<Row> =>
  units
    .filter((unit) => unit.status === "open" || unit.status === "accepted")
    .map((unit): Row => ({
      id: `unit:${unit.run}/${unit.id}`,
      kind: "work",
      state: "open",
      words: `${unit.status} ${unit.phase} r${unit.round}${Option.getOrElse(Option.map(unit.lane, (lane) => ` in ${lane}`), () => "")}`,
      refs: [],
      waitsOn: [],
      askedAt: Option.none(),
      replaces: [],
    }))

export const handBackRowsOf = (raw: unknown): Effect.Effect<ReadonlyArray<Row>, string> =>
  Effect.map(answerOf(raw), (answer) =>
    answer.rows.map((row): Row => ({
      id: `hand-back:${text(row, 0)}/${text(row, 1)} ${text(row, 2)} r${Option.getOrElse(numberAt(row, 3), () => 0)}`,
      kind: "work",
      state: "open",
      words: `unrouted ${text(row, 4)}: ${text(row, 5)}`,
      refs: [],
      waitsOn: [],
      askedAt: Option.none(),
      replaces: [],
    })),
  )

export const ruleRowsOf = (raw: unknown): Effect.Effect<ReadonlyArray<Row>, string> =>
  Effect.map(answerOf(raw), (answer) =>
    answer.rows.map((row): Row => ({
      id: text(row, 0),
      kind: "rule",
      state: "open",
      words: text(row, 1),
      refs: Option.getOrElse(Option.flatMap(textAt(row, 2), Schema.decodeUnknownOption(Refs)), () => []),
      waitsOn: [],
      askedAt: Option.none(),
      replaces: [],
    })),
  )

/** The newest event's seq, or 0 for a ledger with none. */
export const seqOf = (raw: unknown): Effect.Effect<number, string> =>
  Effect.map(answerOf(raw), (answer) => Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(answer.rows[0]), (row) => numberAt(row, 0)), () => 0))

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
export const rangeOf = (messages: ReadonlyArray<Seen>, sessionID: string, ledgerSeq: number): { readonly cursor: Cursor; readonly turns: ReadonlyArray<Turn> } => ({
  cursor: { session: sessionID, first: messages[0]?.id ?? "-", last: messages.at(-1)?.id ?? "-", count: messages.length, ledgerSeq },
  turns: messages.filter((message) => message.type === "user").map((message) => ({ ref: `${sessionID}/${message.id}`, text: message.text })),
})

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
    const since = Effect.map(messages, (read) => (read.read ? Option.map(Option.fromUndefinedOr(read.value[0]), (first) => iso(first.at)) : Option.none<string>()))
    const [rows, seen, seq] = yield* Effect.all([gather(reads.sources(since), budgetMs), messages, bounded(reads.seq, budgetMs)], { concurrency: "unbounded" })
    const range = rangeOf(seen.read ? seen.value : [], reads.sessionID, seq.read ? seq.value : 0)
    return checkpointOf({ rows: Option.some(rows), turns: seen.read ? range.turns : [unreadTurns(seen.why)], cursor: range.cursor }, textBudget)
  })
