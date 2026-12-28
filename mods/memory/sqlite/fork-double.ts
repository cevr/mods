// A stand-in for the host's session search and read, for tests: a real FTS5 index over everything its sessions hold,
// withheld output included, answering as each fork's session/search.ts does. "any" is the fork that ranks and matches
// any word or an FTS5 expression; "every" the one that matches every word and orders newest first when asked. The two
// expression builders are the forks' own code, kept apart from match.ts, which the tests hold against them.
import { Database } from "bun:sqlite"
import { Array as Arr, Boolean as Bool, DateTime, Match, Option, Order, Predicate, Result, Schema } from "effect"
import type { Matching } from "../recall.ts"

/** A part of an assistant's turn: a text, or a call with its output. */
export type DoublePart = string | DoubleCall
interface DoubleCall {
  readonly name: string
  readonly input: string
  readonly output: string
}

export type DoubleTurn = { readonly messageID: string; readonly at: number } & (
  | { readonly type: "user" | "compaction"; readonly text: string }
  | { readonly type: "shell"; readonly command: string; readonly output: string }
  | { readonly type: "assistant"; readonly parts: ReadonlyArray<DoublePart> }
)

export interface DoubleSession {
  readonly sessionID: string
  readonly title: string
  readonly at: number
  readonly turns: ReadonlyArray<DoubleTurn>
}

export interface DoubleQuery {
  readonly query: string
  readonly sessionID?: string
  readonly sort?: string
  readonly limit?: number
  readonly offset?: number
}

const LETTERS = /[\p{L}\p{N}]/u
const holdsWord = (text: string): boolean => LETTERS.test(text)
const FOLDS: ReadonlyArray<readonly [string, string]> = [["ß", "ss"], ["ø", "o"], ["æ", "ae"], ["ł", "l"]]
const fold = (text: string): string => FOLDS.reduce((each, [from, to]) => each.replaceAll(from, to), text)

/** The merged fork's `matchQuery`. */
const everyWord = (folded: string): string =>
  Array.from(folded.matchAll(/"([^"]*)"?(\**)|([^\s"]+)/g))
    .flatMap((match) => {
      const raw = String(match[3])
      const [text, starred] = Option.match(Option.fromUndefinedOr(match[1]), {
        onSome: (quoted) => [quoted.trim(), Boolean(match[2])] as const,
        onNone: () => [raw.replace(/\*+$/g, "").replaceAll("*", " ").trim(), raw.endsWith("*")] as const,
      })
      const star = Bool.match(starred && /[\p{L}\p{N}]$/u.test(text), { onTrue: () => "*", onFalse: () => "" })
      return Arr.filter([`"${text}"${star}`], () => holdsWord(text))
    })
    .join(" AND ")

/** The installed fork's `plainOrQuery`. */
const plainOrQuery = (folded: string): string =>
  folded
    .split(/\s+/)
    .map((raw) => raw.replaceAll('"', ""))
    .filter(holdsWord)
    .map((word) => `"${word}"`)
    .join(" OR ")
const hasFtsSyntax = (query: string): boolean => /["*]|\b(?:AND|OR|NOT)\b/.test(query)

const timeOf = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms)).slice(0, 16).replace("T", " ")
const readable = (text: string, limit: number): string => {
  const head = text.slice(0, limit)
  return Bool.match(head.length >= 200 && !/[ \n]/.test(head.slice(0, 200)), { onTrue: () => "", onFalse: () => head })
}

const callOr = <A>(part: DoublePart, onText: (text: string) => A, onCall: (call: DoubleCall) => A): A => Match.value(part).pipe(Match.when(Predicate.isString, onText), Match.orElse(onCall))
const indexed = (part: DoublePart): string => callOr(part, (text) => text, (call) => [call.name, readable(call.input, 8192), readable(call.output, 4096)].join("\n"))

/** A turn's index row: summary, user text, assistant text. */
const columnsOf = (turn: DoubleTurn): readonly [string, string, string] =>
  Match.value(turn).pipe(
    Match.discriminatorsExhaustive("type")({
      user: ({ text }) => ["", text, ""] as const,
      compaction: ({ text }) => [text, "", ""] as const,
      shell: ({ command, output }) => ["", "", `${command.slice(0, 8192)}\n${readable(output, 4096)}`] as const,
      assistant: ({ parts }) => ["", "", parts.map(indexed).filter((text) => text.trim() !== "").join("\n\n").slice(0, 65_536)] as const,
    }),
  )

const Hits = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ rowid: Schema.Int, score: Schema.Number })))

interface Row {
  readonly session: DoubleSession
  readonly turn: Option.Option<DoubleTurn>
  readonly at: number
}
interface Hit extends Row {
  readonly score: number
  readonly doc: number
}

type Group = Arr.NonEmptyReadonlyArray<Hit>

const summaryOf = (session: DoubleSession) => ({ sessionID: session.sessionID, title: session.title || "(untitled)", directory: "/w", created: timeOf(session.at), updated: timeOf(session.at) })

/** A read's summary of a call: 120 characters of its input. */
const summarised = (part: DoubleCall): string => {
  if (part.input.length <= 120) return `${part.name}(${part.input})`
  const cut = part.input.slice(0, 120).replace(/\S*$/, "").trimEnd()
  return `${part.name}(${cut}… [${part.input.length - cut.length} more chars])`
}

/** A turn as the fork's read gives it, in full or summarised. */
const messageOf = (turn: DoubleTurn, full: boolean) => {
  const base = { messageID: turn.messageID, type: turn.type, time: timeOf(turn.at) }
  const callOf = (call: DoubleCall) => Bool.match(full, { onTrue: () => ({ name: call.name, status: "completed", input: call.input, output: call.output }), onFalse: () => summarised(call) })
  return Match.value(turn).pipe(
    Match.discriminatorsExhaustive("type")({
      user: ({ text }) => ({ ...base, text }),
      compaction: ({ text }) => ({ ...base, text }),
      shell: ({ command, output }) => ({ ...base, text: ["$ " + command, ...Arr.filter([output], () => full && output !== "")].join("\n") }),
      assistant: ({ parts }) => ({ ...base, text: parts.filter(Predicate.isString).join("\n\n"), calls: parts.flatMap((part) => callOr(part, () => [], (call) => [callOf(call)])) }),
    }),
  )
}

/** The host over `sessions`, its calls counted. */
export const make = (matching: Matching, sessions: ReadonlyArray<DoubleSession>) => {
  const rows = sessions.flatMap((session): ReadonlyArray<Row> => [{ session, turn: Option.none(), at: session.at }, ...session.turns.map((turn) => ({ session, turn: Option.some(turn), at: turn.at }))])
  const db = new Database(":memory:")
  db.exec("CREATE VIRTUAL TABLE t USING fts5(title, summary, user_text, assistant_text, tokenize='porter unicode61 remove_diacritics 2')")
  const insert = db.prepare("INSERT INTO t (rowid, title, summary, user_text, assistant_text) VALUES (?, ?, ?, ?, ?)")
  db.transaction(() =>
    rows.forEach((row, index) => insert.run(index + 1, ...Option.match(row.turn, { onNone: () => [row.session.title, "", "", ""], onSome: (turn) => ["", ...columnsOf(turn)] }).map(fold))),
  )()
  const cost = { searches: 0, reads: 0 }
  const run = (expression: string) => Hits(db.query("SELECT rowid, bm25(t, 3.0, 2.0, 1.5, 1.0) AS score FROM t WHERE t MATCH ? ORDER BY rowid").all(expression))
  const found = (asked: string) => {
    const query = fold(asked)
    if (matching === "every") return run(everyWord(query))
    return Result.getOrElse(Result.try(() => run(Bool.match(hasFtsSyntax(query), { onTrue: () => query, onFalse: () => plainOrQuery(query) }))), () => run(plainOrQuery(query)))
  }
  const hitsOf = (query: string): ReadonlyArray<Hit> =>
    Bool.match(holdsWord(fold(query)), { onFalse: () => [], onTrue: () => found(query) }).flatMap((hit) => Option.toArray(Option.map(Arr.get(rows, hit.rowid - 1), (row) => ({ ...row, score: hit.score, doc: hit.rowid }))))
  const resultOf = (hits: Group) => ({
    ...summaryOf(hits[0].session),
    matches: hits.map((hit) =>
      Option.match(hit.turn, {
        onNone: () => ({ type: "title", time: timeOf(hit.at), snippet: hit.session.title }),
        onSome: (turn) => ({ messageID: turn.messageID, type: turn.type, time: timeOf(hit.at), snippet: columnsOf(turn).join("").slice(0, 240) }),
      }),
    ),
  })

  const search = (input: DoubleQuery) => {
    cost.searches += 1
    const alone = Option.fromUndefinedOr(input.sessionID)
    const recent = matching === "every" && input.sort === "recent"
    const by = (key: (hit: Hit) => number) => Order.mapInput(Order.Number, key)
    const best = Order.combineAll([by((hit) => Bool.match(recent, { onTrue: () => -hit.at, onFalse: () => hit.score })), by((hit) => hit.score)])
    const limit = Math.min(20, Math.max(1, Option.getOrElse(Option.fromUndefinedOr(input.limit), () => 5)))
    const offset = Option.getOrElse(Option.fromUndefinedOr(input.offset), () => 0)
    const hits = Arr.sort(hitsOf(input.query.trim()).filter((hit) => Option.match(alone, { onNone: () => true, onSome: (id) => hit.session.sessionID === id })), Order.combine(best, by((hit) => hit.doc)))
    // A session stands where its first hit does, then by its id; one session's page holds its hits alone.
    const sessionsBest = Arr.sort(Object.values(Arr.groupBy(hits, (hit) => hit.session.sessionID)), Order.combine(Order.mapInput(best, (group: Group) => group[0]), Order.mapInput(Order.String, (group: Group) => group[0].session.sessionID)))
    const [groups, total] = Option.match(alone, {
      onNone: () => [sessionsBest.slice(offset, offset + limit).map((group): ReadonlyArray<Hit> => group.slice(0, 3)), sessionsBest.length] as const,
      onSome: () => [[hits.slice(offset, offset + limit)], hits.length] as const,
    })
    const results = groups.filter(Arr.isReadonlyArrayNonEmpty).map(resultOf)
    const next = Option.match(Option.liftPredicate(offset + limit, (end) => end < total), { onNone: () => ({}), onSome: (end) => ({ next: end }) })
    return { ...next, ...Bool.match(matching === "every", { onTrue: () => ({ items: results }), onFalse: () => ({ results }) }) }
  }

  const read = (input: { readonly sessionID: string; readonly messageID?: string; readonly full?: boolean }) => {
    cost.reads += 1
    const full = input.full === true
    const found = Option.flatMap(Arr.findFirst(sessions, (each) => each.sessionID === input.sessionID), (session) => Option.map(Arr.findFirst(session.turns, (each) => each.messageID === input.messageID), (turn) => ({ session, turn })))
    return Option.map(found, ({ session, turn }) => ({ session: summaryOf(session), messages: [messageOf(turn, full)] }))
  }

  /** The turns and titles (their session's id) the host matches, all of them. */
  const matches = (query: string): ReadonlySet<string> => new Set(hitsOf(query).map((hit) => Option.match(hit.turn, { onNone: () => hit.session.sessionID, onSome: (turn) => turn.messageID })))
  return { search, read, matches, cost, close: () => db.close() }
}
