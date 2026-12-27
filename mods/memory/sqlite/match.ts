// The one place that decides whether a query matches a text (Matcher, recall-pages.ts): SQLite's own full-text engine
// with the fork's tokenizer, columns and weights, over an index in memory that holds visible text only
// (recall-visible.ts). The fork builds its MATCH expression one of two ways (`Recall.Matching`), and each is built here
// as its session/search.ts builds it.
import { Database } from "bun:sqlite"
import { Array as Arr, Boolean as Bool, Effect, Option, Result, Schema, type Scope } from "effect"
import type { Matching } from "../recall.ts"
import type { Asked, Matcher } from "../recall-pages.ts"
import { type Visible, unmarked } from "../recall-visible.ts"

/** The index's columns in the fork's order, each with its bm25 weight. */
const COLUMNS = { title: 3, summary: 2, user_text: 1.5, assistant_text: 1 } as const
const NAMES = Object.keys(COLUMNS).join(", ")
const TABLE = `CREATE VIRTUAL TABLE visible USING fts5(${NAMES}, tokenize='porter unicode61 remove_diacritics 2')`

/** Letters the fork folds before it indexes or searches: the tokenizer leaves them, being no letter and a mark. */
const FOLDS = new Map([
  ["đ", "d"], ["Đ", "D"], ["ð", "d"], ["Ð", "D"], ["ł", "l"], ["Ł", "L"], ["ø", "o"], ["Ø", "O"], ["ħ", "h"], ["Ħ", "H"],
  ["ı", "i"], ["ŋ", "n"], ["Ŋ", "N"], ["ß", "ss"], ["æ", "ae"], ["Æ", "AE"], ["œ", "oe"], ["Œ", "OE"], ["þ", "th"], ["Þ", "TH"],
])
const FOLDED = new RegExp(`[${[...FOLDS.keys()].join("")}]`, "g")
const fold = (text: string): string => text.replace(FOLDED, (letter) => Option.getOrElse(Option.fromUndefinedOr(FOLDS.get(letter)), () => letter))

/** Where the character at `at` of the folded text stands in the text itself. */
const unfolded = (text: string, at: number): number => {
  let from = 0
  for (let index = 0; index < text.length; index++) {
    if (from >= at) return index
    from += fold(text.charAt(index)).length
  }
  return text.length
}

const WORD = /[\p{L}\p{N}]/u

/** Every word asked for: quoted phrases, words and a last `*` as they stand; AND, OR and NOT are words. */
const everyWord = (query: string): Option.Option<string> => {
  const terms = [...query.matchAll(/"([^"]*)"?(\**)|([^\s"]+)/g)].flatMap((match) => {
    const bare = Option.fromUndefinedOr(match[3])
    const text = Option.match(bare, { onNone: () => String(match[1]), onSome: (raw) => raw.replace(/\*+$/g, "").replaceAll("*", " ") }).trim()
    const starred = Option.match(bare, { onNone: () => match[2] !== "", onSome: (raw) => raw.endsWith("*") })
    const star = Bool.match(starred && /[\p{L}\p{N}]$/u.test(text), { onTrue: () => "*", onFalse: () => "" })
    return Arr.filter([`"${text}"${star}`], () => WORD.test(text))
  })
  return Option.liftPredicate(terms.join(" AND "), (expression) => expression !== "")
}

/** Whether a fork that matches any word takes the query as an FTS5 expression. */
const isExpression = (query: string): boolean => /["*]|\b(?:AND|OR|NOT)\b/.test(query)

/** Any of the words, each run between spaces a phrase. */
const anyWord = (query: string): Option.Option<string> => {
  const terms = query.split(/\s+/).map((raw) => raw.replaceAll('"', "")).filter((raw) => WORD.test(raw)).map((raw) => `"${raw}"`)
  return Option.liftPredicate(terms.join(" OR "), (expression) => expression !== "")
}

/**
 * An expression every match of `expression` also matches, whatever else a turn holds. With NOT, NEAR or `^` a turn may
 * match by its visible text and not by all its text, so the host is asked for any word that is not negated.
 */
const widened = (expression: string): string => {
  if (!/\b(?:NOT|NEAR)\b|\^/.test(expression)) return expression
  const words = [
    ...expression
      .replace(/\bNOT\s+(?:"[^"]*"|[^\s()"]+)/g, " ")
      .replace(/\b(?:AND|OR|NOT|NEAR)\b/g, " ")
      .matchAll(/([\p{L}\p{N}\p{M}\p{Co}]+)["]?\s*(\*?)/gu),
  ].map((match) => `"${String(match[1])}"${String(match[2])}`)
  return words.join(" OR ")
}

const Rows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ rowid: Schema.Int, said: Schema.Union([Schema.String, Schema.Number]) })))

/** What a match starts with in a marked text: one of recall-visible.ts's private characters, which no text holds. */
const MATCH = "\u{FFF03}"

/** A matcher over a fresh index in memory, closed with the scope. */
export const make: Effect.Effect<Matcher, never, Scope.Scope> = Effect.gen(function* () {
  const db = yield* Effect.acquireRelease(Effect.sync(() => new Database(":memory:")), (open) => Effect.sync(() => open.close()))
  db.exec(TABLE)
  const insert = db.prepare(`INSERT INTO visible (rowid, ${NAMES}) VALUES (?, ?, ?, ?, ?)`)

  /** One value for each text the expression matches, by the text's place; the index holds these texts alone. */
  const asked = (texts: ReadonlyArray<Visible>, expression: string, value: string) =>
    Effect.sync(() => {
      db.exec("DELETE FROM visible")
      db.transaction(() => texts.forEach((each, index) => insert.run(index + 1, ...Object.keys(COLUMNS).map((name) => Bool.match(name === each.column, { onTrue: () => fold(each.text), onFalse: () => "" })))))()
      return new Map(Rows(db.query(`SELECT rowid, ${value} AS said FROM visible WHERE visible MATCH ?`).all(expression)).map((row) => [row.rowid - 1, row.said] as const))
    })
  const holds = (expression: string): boolean => Result.isSuccess(Result.try(() => db.query("SELECT rowid FROM visible WHERE visible MATCH ?").all(expression)))

  const ask = (raw: string, matching: Matching): Option.Option<Asked> => {
    const query = fold(unmarked(raw).replaceAll("\0", " "))
    return Bool.match(matching === "every", {
      onTrue: () => Option.map(everyWord(query), (expression) => ({ expression, wide: unmarked(raw).replaceAll("\0", " "), exact: true })),
      onFalse: () =>
        Option.filter(
          Option.map(anyWord(query), (words) =>
            Bool.match(isExpression(query) && holds(query), { onTrue: () => ({ expression: query, wide: widened(query), exact: widened(query) === query }), onFalse: () => ({ expression: words, wide: query, exact: true }) }),
          ),
          // An expression of negated words alone matches nothing, and the host would take a blank query for a list.
          (each) => each.wide.trim() !== "",
        ),
    })
  }

  return {
    ask,
    matched: (asking, texts) => Effect.map(asked(texts, asking.expression, "rowid"), (found) => texts.map((_, index) => found.has(index))),
    scores: (asking, texts) =>
      Effect.map(asked(texts, asking.expression, `bm25(visible, ${Object.values(COLUMNS).join(", ")})`), (found) =>
        texts.map((_, index) => Number(Option.getOrElse(Option.fromUndefinedOr(found.get(index)), () => 0))),
      ),
    origins: (asking, texts) =>
      Effect.map(asked(texts, asking.expression, Object.keys(COLUMNS).map((_, at) => `highlight(visible, ${at}, '${MATCH}', '')`).join(" || ")), (found) =>
        texts.map((each, index) => {
          const marked = String(Option.getOrElse(Option.fromUndefinedOr(found.get(index)), () => ""))
          return unfolded(each.text, Math.max(0, markedAt(marked, fold(each.text))))
        }),
      ),
  }
})

/** Where the first match mark stands: the first place where the marked text leaves the text itself. */
const markedAt = (marked: string, text: string): number => {
  for (let index = 0; index < marked.length; index++) if (marked.charAt(index) !== text.charAt(index)) return index
  return 0
}
