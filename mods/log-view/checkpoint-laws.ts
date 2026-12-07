// Checkpoint from the log (mods/log-view/SPEC.md, section "Checkpoint from the log"): a compaction's checkpoint is a
// view over the session's log, not a summary a model wrote and not a read of the stores.
//
// Declares, as types only, the entry point the unit adds, looked up by name on a module that exists today so the
// checkout typechecks before the product is written:
// - mods/log-view/fold.ts (which may re-export it from a file of its own):
//     checkpointOfLog(input: LogCheckpointInput): string
//   the checkpoint text, a pure function of its input: the session's turns up to the cut, the LogRecord v1 entries
//   its calls and its own metadata carry up to the cut (each with its turn), and the sections no fold exists for, each
//   as its store answered. No clock, no counter, no read of anything else.
// While it is absent, viewOf answers ABSENT, so each law reaches its assertion and fails there.
//
// Also here, each a generator or an ORACLE, never product: the text's grammar as the laws read it (the headings, the
// label of a section read from a store, the bounds), generated logs, and what a log holds open, taken from the folds
// that exist (foldLogRecords: questions, queue, subagents; foldStores: unit rows).
import { Array as Arr, Boolean as Bool, Option, Order, Predicate, Result, Schema } from "effect"
import { answerWords, BOUNDS, SECTIONS } from "./checkpoint-grammar.ts"
import * as Fold from "./fold.ts"
import { foldLogRecords, foldStores } from "./fold.ts"
import { decodeValidLogRecord } from "./lv2-laws.ts"
import { type Head, headOf, jobRecord, laneRecord, rowsRecord } from "./lv3-laws.ts"

// ── The expected entry point ──

/** One turn of a generated log: its id, its type, a user turn's text (a compaction's summary), the records it carries. */
export interface LogTurn {
  readonly id: string
  readonly type: string
  readonly text: string
  readonly records: ReadonlyArray<Schema.Json>
}

/** A row of a section no fold exists for, as its store answered it. */
export interface StoredRow {
  readonly id: string
  readonly words: string
}

/** A section no fold exists for: what it is called, the read the agent makes itself, and its rows or why they did not read. */
export interface StoredSection {
  readonly name: string
  readonly how: string
  readonly rows: Result.Result<ReadonlyArray<StoredRow>, string>
}

/** A turn as the host holds it: its id, its type, and a user turn's words (a compaction's summary; anything else: empty). */
export interface SeenTurn {
  readonly id: string
  readonly type: string
  readonly text: string
}

/** One LogRecord v1 entry of the session's log and the id of the turn it came in. */
export interface TurnRecord {
  readonly turn: string
  readonly record: Schema.Json
}

/**
 * Everything a checkpoint is made from. The turns and the records are read apart (the host's own messages; the full raw
 * read of the log), so one can fail while the other stands.
 */
export interface LogCheckpointInput {
  readonly session: string
  /**
   * The session's turns up to the cut, oldest first; or why they did not read. The view reads of them only the newest
   * compaction turn (the checkpoint before this one) and what follows it, so the turns before it may be left out.
   */
  readonly turns: Result.Result<ReadonlyArray<SeenTurn>, string>
  /** The records of the session's log up to the cut, whole, oldest first, each with its turn; or why they did not read. */
  readonly records: Result.Result<ReadonlyArray<TurnRecord>, string>
  /** The sections no fold exists for, in the order they are printed. */
  readonly stored: ReadonlyArray<StoredSection>
}

type CheckpointOfLog = (input: LogCheckpointInput) => string

const functionOf = <F>() => Schema.declare((candidate): candidate is F => Predicate.isFunction(candidate))
const decodeView = Schema.decodeUnknownOption(Schema.Struct({ checkpointOfLog: functionOf<CheckpointOfLog>() }))

/** What a law reads while the entry point is absent. */
export const ABSENT = "checkpointOfLog: mods/log-view/fold.ts does not export it yet"

/** Whether the product exports the entry point. */
export const hasView = (): boolean => Option.isSome(decodeView(Fold))

/** The checkpoint text of input by the product's checkpointOfLog; ABSENT while it is not exported. */
export const viewOf = (input: LogCheckpointInput): string => Option.match(decodeView(Fold), { onNone: () => ABSENT, onSome: (found) => found.checkpointOfLog(input) })

// ── The text's grammar, as the laws read it (checkpoint-grammar.ts) ──

export * from "./checkpoint-grammar.ts"

// ── ORACLE: what a log holds open, from the folds that exist ──

/** A line a section must hold: the row it is about, the words it carries uncut, and the turns it may cite (those whose records name the row). */
export interface Held {
  readonly row: string
  readonly words: ReadonlyArray<string>
  readonly cites: ReadonlyArray<string>
}

/**
 * One of his words since the checkpoint before, as its line in his-turns carries it after the citation: a turn of his
 * (its text), or his answer a question.answer or queue.answer record holds (answerWords), citing the turn it came in.
 */
export interface Word {
  readonly id: string
  readonly kind: "turn" | "answer"
  readonly text: string
}

/** What the checkpoint of a log must say, section by section. */
export interface Expected {
  /** The turn of the checkpoint before the cut; none when the log holds no compaction. */
  readonly previous: Option.Option<string>
  readonly sections: Readonly<Record<string, ReadonlyArray<Held>>>
  /**
   * His words since the checkpoint before (his turns and his answers, one sequence, oldest first): those carried (the
   * newest that fit BOUNDS.turns together), and those not.
   */
  readonly kept: ReadonlyArray<Word>
  readonly dropped: ReadonlyArray<Word>
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** The turns whose records name every one of needles (a row's id, its record's kind), as JSON strings. */
const naming = (turns: ReadonlyArray<LogTurn>, needles: ReadonlyArray<string>): ReadonlyArray<string> =>
  turns.flatMap((turn) => {
    if (!turn.records.some((record) => needles.every((needle) => encodeJson(record).includes('"' + needle + '"')))) return []
    return [turn.id]
  })

const byRow = Order.mapInput(Order.String, (held: Held) => held.row)

/** His words in a turn: the turn itself when it is his, else each answer its records hold. */
const wordsIn = (turn: LogTurn): ReadonlyArray<Word> => {
  if (turn.type === "user") return [{ id: turn.id, kind: "turn", text: turn.text }]
  return turn.records.flatMap((raw) =>
    Option.toArray(decodeValidLogRecord(raw)).flatMap((record): ReadonlyArray<Word> => {
      if (record.t === "question.answer") return Object.entries(record.answers).map(([id, words]) => ({ id: turn.id, kind: "answer", text: answerWords("question:" + id, words) }))
      if (record.t === "queue.answer") return [{ id: turn.id, kind: "answer", text: answerWords("queue:" + record.id, record.answer) }]
      return []
    }),
  )
}

/** The newest of his words that fit the bound together, and the older ones that do not. */
const fitting = (turns: ReadonlyArray<Word>, bound: number) => {
  const state = { used: 0, kept: 0 }
  for (const turn of [...turns].reverse()) {
    if (state.used + turn.text.length > bound) break
    state.used += turn.text.length
    state.kept += 1
  }
  return { kept: turns.slice(turns.length - state.kept), dropped: turns.slice(0, turns.length - state.kept) }
}

/** ORACLE: what the checkpoint of session's log must say. */
export const expectedOf = (session: string, turns: ReadonlyArray<LogTurn>): Expected => {
  const cut = turns.findLastIndex((turn) => turn.type === "compaction")
  const since = turns.slice(cut + 1)
  const records = turns.flatMap((turn) => turn.records)
  const projection = foldLogRecords(records)
  const stores = foldStores(records)
  const questions = Option.getOrElse(Option.map(Option.fromUndefinedOr(projection.questions[session]), (sheet) => sheet.open), () => [])
  const queue = Option.getOrElse(Option.map(Option.fromUndefinedOr(projection.queues[session]), (snapshot) => snapshot.items), () => [])
  const ended = since.flatMap((turn) => turn.records.flatMap((record) => Option.toArray(decodeValidLogRecord(record)).map((decoded) => ({ turn: turn.id, record: decoded }))))
  const sections = {
    [SECTIONS.questions]: questions.map((row): Held => ({ row: "question:" + row.id, words: [row.question], cites: naming(turns, [row.id, "question.ask"]) })),
    [SECTIONS.queue]: queue.flatMap((item): ReadonlyArray<Held> => {
      if (item.state === "done") return []
      return [{ row: "queue:" + item.id, words: [item.text, item.state], cites: naming(turns, [item.id, "queue.set"]) }]
    }),
    [SECTIONS.units]: Object.values(stores.units)
      .flat()
      .flatMap((unit): ReadonlyArray<Held> => {
        if (unit.status !== "open" && unit.status !== "accepted") return []
        return [{ row: "unit:" + unit.run + "/" + unit.id, words: [unit.status, unit.phase, "r" + unit.round], cites: naming(turns, [unit.id]) }]
      }),
    [SECTIONS.running]: Object.values(projection.subagents).flatMap((child): ReadonlyArray<Held> => {
      if (child.status !== "running") return []
      return [{ row: "subagent:" + child.childID, words: [], cites: naming(turns, [child.childID, "subagent.start"]) }]
    }),
    [SECTIONS.handed]: ended.flatMap((each): ReadonlyArray<Held> => {
      if (each.record.t !== "subagent.end") return []
      return [{ row: "subagent:" + each.record.childID, words: [each.record.agent, each.record.state], cites: [each.turn] }]
    }),
    [SECTIONS.jobs]: ended.flatMap((each): ReadonlyArray<Held> => {
      if (each.record.t !== "job.end") return []
      return [{ row: "job:" + each.record.jobID, words: [each.record.command, "exit " + each.record.exit], cites: [each.turn] }]
    }),
  }
  return {
    previous: Option.map(Arr.get(turns, cut), (turn) => turn.id),
    sections: Object.fromEntries(Object.entries(sections).map(([heading, held]) => [heading, Arr.sort(held, byRow)])),
    ...fitting(since.flatMap(wordsIn), BOUNDS.turns),
  }
}

// ── Generated logs ──

/** A seeded generator: next(bound) is an integer below bound. */
export const seededNext = (seed: number) => {
  const state = { value: (seed * 2_654_435_761 + 1) >>> 0 }
  return (bound: number): number => {
    state.value = (Math.imul(state.value, 1_664_525) + 1_013_904_223) >>> 0
    return (state.value >>> 8) % bound
  }
}

const VOCABULARY = ["dock", "ledger", "land", "ship", "the", "row", "after", "before", "keep", "gate", "pool", "wake", "verbatim", "unit", "lane", "today"]

/** count words, the seed's pick; never a line that reads as a heading or a row. */
export const wordsOf = (next: (bound: number) => number, count: number): string => Arr.makeBy(count, () => Option.getOrElse(Arr.get(VOCABULARY, next(VOCABULARY.length)), () => "word")).join(" ")

/** A session's log being written: turns in order, each record with the session's next seq and a time of its own. */
export const makeLog = (session: string) => {
  const turns: Array<LogTurn> = []
  const minted = { turn: 0, record: 0 }
  const head = (): Head => {
    minted.record += 1
    return headOf("rec-" + session + "-" + minted.record, minted.record, session, minted.record)
  }
  const add = (type: string, text: string, records: ReadonlyArray<Schema.Json>): string => {
    minted.turn += 1
    const id = "msg_" + String(minted.turn).padStart(6, "0")
    turns.push({ id, type, text, records })
    return id
  }
  return {
    session,
    turns: (): ReadonlyArray<LogTurn> => [...turns],
    /** His turn. */
    user: (text: string) => add("user", text, []),
    /** A turn of the model's with no record. */
    say: () => add("assistant", "Carrying on.", []),
    /** A compaction: one more turn, holding the checkpoint (or the summary) it left. */
    compaction: (summary: string) => add("compaction", summary, []),
    /** A call of the model's whose result carries the record. */
    call: (record: (head: Head) => Schema.Json) => add("assistant", "", [record(head())]),
    /** A message a plugin put in the log (an answer's letter, a subagent's or a job's end) carrying the record. */
    letter: (record: (head: Head) => Schema.Json) => add("synthetic", "", [record(head())]),
  }
}
export type Log = ReturnType<typeof makeLog>

/** A queue item as a queue.set record names it. */
export interface Item {
  readonly id: string
  readonly title: string
  readonly state: string
}

export const queueSet = (head: Head, rev: number, items: ReadonlyArray<Item>): Schema.Json => ({ ...head, t: "queue.set", rev, items: items.map((item) => ({ ...item })) })
export const questionAsk = (head: Head, id: string, question: string): Schema.Json => ({ ...head, t: "question.ask", asked: [{ id, question, assume: "go on as planned", askedAt: head.at }] })
export const questionAnswer = (head: Head, id: string, answer: string): Schema.Json => ({ ...head, t: "question.answer", answers: { [id]: answer }, via: "letter" })
export const queueAnswer = (head: Head, id: string, answer: string): Schema.Json => ({ ...head, t: "queue.answer", id, answer })
export const questionWithdraw = (head: Head, id: string): Schema.Json => ({ ...head, t: "question.withdraw", ids: [id] })
export const questionDismiss = (head: Head, id: string): Schema.Json => ({ ...head, t: "question.dismiss", ids: [id], dismissed: true, via: "tui" })
export const subagentStart = (head: Head, childID: string): Schema.Json => ({ ...head, t: "subagent.start", childID, agent: "explorer", description: "look at " + childID })
export const subagentEnd = (head: Head, childID: string, state: string): Schema.Json => ({ ...head, t: "subagent.end", childID, parentID: head.sessionID, agent: "explorer", state })

/** What a generated log holds, so a law can append what ends a row of it. */
export interface Generated {
  readonly log: Log
  readonly items: ReadonlyArray<Item>
  readonly revision: number
}

/** A generated log's sizes: how many steps, how long a row's words and his turns are, and whether it holds compactions. */
export interface Sizes {
  readonly steps: number
  /** The words of a row (a queue item's text, a question). */
  readonly rowWords: number
  /** The most words one of his turns holds. */
  readonly turnWords: number
  readonly compactions: boolean
}

export const SMALL: Sizes = { steps: 40, rowWords: 5, turnWords: 12, compactions: true }

/** What a generated log holds while it is written. */
interface Writing {
  items: ReadonlyArray<Item>
  revision: number
  minted: number
  questions: ReadonlyArray<string>
  units: ReadonlyArray<string>
  children: ReadonlyArray<string>
  round: number
}

/**
 * A generated log of one session: his turns, the model's, queue writes, questions asked, answered, withdrawn and
 * dismissed, units opened, moved and landed, subagents started and handed back, jobs ended, and compactions, in the
 * order the seed picks. Every id is its own (no two rows share one), and each of his turns holds a marker of its own.
 */
export const generatedLog = (seed: number, sizes: Sizes = SMALL, session = "ses_ckpt_" + seed): Generated => {
  const next = seededNext(seed)
  const log = makeLog(session)
  const state: Writing = { items: [], revision: 0, minted: 0, questions: [], units: [], children: [], round: 0 }
  const mint = (kind: string) => {
    state.minted += 1
    return kind + "-" + seed + "-" + state.minted
  }
  const pick = (from: ReadonlyArray<string>): Option.Option<string> => Arr.get(from, next(Math.max(1, from.length)))
  const without = (from: ReadonlyArray<string>, id: string) => from.filter((each) => each !== id)
  const setQueue = (items: ReadonlyArray<Item>) => {
    state.items = items
    state.revision += 1
    log.call((head) => queueSet(head, state.revision, items))
  }
  const steps: ReadonlyArray<() => void> = [
    () => void log.user(mint("turn") + " " + wordsOf(next, 1 + next(sizes.turnWords)) + "\n" + wordsOf(next, 1 + next(sizes.turnWords))),
    () => void log.user(mint("turn") + " " + wordsOf(next, 1 + next(sizes.turnWords))),
    () => void log.say(),
    () => setQueue([...state.items, { id: mint("item"), title: wordsOf(next, sizes.rowWords), state: Option.getOrElse(Arr.get(["running", "waiting", "needs-you"], next(3)), () => "running") }]),
    () => Option.match(pick(state.items.map((item) => item.id)), { onNone: () => void log.say(), onSome: (id) => setQueue(state.items.map((item) => Bool.match(item.id === id, { onTrue: () => ({ ...item, state: "done" }), onFalse: () => item }))) }),
    () => {
      const id = mint("q")
      state.questions = [...state.questions, id]
      log.call((head) => questionAsk(head, id, wordsOf(next, sizes.rowWords) + "?"))
    },
    () =>
      Option.match(pick(state.questions), {
        onNone: () => void log.say(),
        onSome: (id) => {
          state.questions = without(state.questions, id)
          const how = next(3)
          if (how === 0) log.letter((head) => questionAnswer(head, id, "yes, " + wordsOf(next, 3)))
          if (how === 1) log.call((head) => questionWithdraw(head, id))
          if (how === 2) log.letter((head) => questionDismiss(head, id))
        },
      }),
    () => {
      const unit = mint("unit")
      state.units = [...state.units, unit]
      log.call((head) => laneRecord(head, unit))
    },
    () =>
      Option.match(pick(state.units), {
        onNone: () => void log.say(),
        onSome: (unit) => {
          state.round += 1
          const landed = next(4) === 0
          if (landed) state.units = without(state.units, unit)
          log.call((head) => Bool.match(landed, { onTrue: () => rowsRecord(head, unit, "landed", "landed", state.round), onFalse: () => rowsRecord(head, unit, Option.getOrElse(Arr.get(["open", "accepted"], next(2)), () => "open"), "implement", state.round) }))
        },
      }),
    () => {
      const child = mint("child")
      state.children = [...state.children, child]
      log.call((head) => subagentStart(head, child))
    },
    () =>
      Option.match(pick(state.children), {
        onNone: () => void log.say(),
        onSome: (child) => {
          state.children = without(state.children, child)
          log.letter((head) => subagentEnd(head, child, Option.getOrElse(Arr.get(["completed", "failed"], next(2)), () => "completed")))
        },
      }),
    () => void log.letter((head) => jobRecord(head, mint("job"), next(2))),
  ]
  for (const step of Arr.makeBy(sizes.steps, (at) => at)) {
    if (sizes.compactions && step > 0 && step % 17 === 0) log.compaction("## Objective\n- an earlier checkpoint " + step)
    Option.map(Arr.get(steps, next(steps.length)), (run) => run())
  }
  return { log, items: state.items, revision: state.revision }
}

/** The input of a checkpoint over turns with nothing read from a store. */
/** The turns of a log as the host holds them: no record. */
export const seenOf = (turns: ReadonlyArray<LogTurn>): ReadonlyArray<SeenTurn> => turns.map((turn) => ({ id: turn.id, type: turn.type, text: turn.text }))

/** The records of a log, each with its turn. */
export const recordsOf = (turns: ReadonlyArray<LogTurn>): ReadonlyArray<TurnRecord> => turns.flatMap((turn) => turn.records.map((record) => ({ turn: turn.id, record })))

export const inputOf = (session: string, turns: ReadonlyArray<LogTurn>, stored: ReadonlyArray<StoredSection> = []): LogCheckpointInput => ({
  session,
  turns: Result.succeed(seenOf(turns)),
  records: Result.succeed(recordsOf(turns)),
  stored,
})

/** Generated stored sections: a few rows each, short words, one of them unread when the seed says so. */
export const generatedStored = (seed: number): ReadonlyArray<StoredSection> => {
  const next = seededNext(seed + 7)
  return ["commitments", "standing rules", "automations"].map((name, at): StoredSection => ({
    name,
    how: "read " + name,
    rows: Bool.match(next(4) === 0, {
      onTrue: () => Result.fail(name + " is down"),
      onFalse: () => Result.succeed(Arr.makeBy(next(4), (row) => ({ id: "stored-" + at + "-" + row, words: wordsOf(next, 4) }))),
    }),
  }))
}
