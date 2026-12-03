// What a search costs at its bounds (mods/memory/recall-pages.ts: MAX_FORK_PAGES ranked pages and MAX_SESSION_PAGES
// pages of sessions' own matches a call). A store of 10,000 shell turns over 500 sessions is cloned from two real
// turns into the scratch store (a .env read, whose output is withheld, and a plain one), so the fork's index holds
// them as it holds any: 125 sessions of 20 .env reads (a word found only in withheld output, each session past the
// fork's 3 matches), 125 of 2 .env reads among plain turns (a word whose sessions all drop, 7 ranked pages of them),
// 125 whose 3 best hits are .env reads and the rest plain (each read on), and 125 of plain turns. A root searches each
// word by default and the slowest search is timed; the two withheld-only words answer as a word found nowhere.
import { Database } from "bun:sqlite"
import { Array as Arr, Boolean as Bool, Clock, Effect, Option, Schema } from "effect"
import { cell, context, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { indexVersion } from "./recall.ts"

/** The word the template turns hold, replaced in each clone. */
const TEMPLATE = "tplwordz"

/** The slowest search the bound allows, in ms. */
const SLOWEST_MS = 10_000

const Row = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Null]))
type Row = typeof Row.Type
const rowOf = Schema.decodeUnknownSync(Row)
const rowsOf = Schema.decodeUnknownSync(Schema.Array(Row))
const countOf = Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number }))
const isText = Schema.is(Schema.String)
const Said = Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Number, Schema.Number, Schema.String, Schema.Number, Schema.String])))

/** Inserts rows that share their columns, in the same order. */
const insertAll = (db: Database, table: string, rows: ReadonlyArray<Row>) =>
  Option.map(Arr.head(rows), (first) => {
    const columns = Object.keys(first)
    const insert = db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    for (const row of rows) insert.run(...Object.values(row))
  })

/** A clone of `row` with each of `ids` (old to new) replaced in every text column and the template word as `word`. */
const cloneRow = (row: Row, ids: ReadonlyArray<readonly [string, string]>, word: string): Row =>
  Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      Option.match(Option.liftPredicate(value, isText), { onSome: (text) => ids.reduce((each, [from, to]) => each.replaceAll(from, to), text).replaceAll(TEMPLATE, word), onNone: () => value }),
    ]),
  )

/** An id like `template`, its tail made of `n` (same length, so it sorts with the others). */
const idLike = (template: string, tag: string, n: number) => template.slice(0, template.length - 12) + tag + String(n).padStart(11, "0")

/** Which template turn each of a group's 20 turns clones, and the word it holds. */
const GROUPS: ReadonlyArray<{ readonly name: string; readonly turn: (index: number) => readonly ["env" | "plain", string] }> = [
  { name: "a", turn: () => ["env", "costonlyz"] },
  { name: "b", turn: (index) => Bool.match(index < 2, { onTrue: () => ["env", "costtwoz"] as const, onFalse: () => ["plain", "fillerz"] as const }) },
  { name: "c", turn: (index) => Bool.match(index < 3, { onTrue: () => ["env", "costtopz"] as const, onFalse: () => ["plain", "costtopz"] as const }) },
  { name: "d", turn: () => ["plain", "costplainz"] },
]

/** Clones the template session into 500 subagent sessions of it (whose shell output it reads in full) of 20 turns, 125 a group. */
const fill = (home: string, template: string) =>
  Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const filled = yield* Effect.sync(() => fillSync(home, template))
    return { ...filled, ms: (yield* Clock.currentTimeMillis) - started }
  })

const fillSync = (home: string, template: string) => {
    const db = new Database(`${home}/.local/share/opencode/opencode.db`)
    db.exec("PRAGMA busy_timeout = 30000")
    const sessionRow = rowOf(db.query("SELECT * FROM session_v2 WHERE id = ?").get(template))
    const messages = rowsOf(db.query("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq").all(template))
    const parts = rowsOf(db.query("SELECT * FROM session_part WHERE session_id = ?").all(template))
    // A turn's text, in its message or in its parts.
    const textOf = (message: Row) => [message, ...parts.filter((part) => part.message_id === message.id)].map((row) => String(row.data)).join("\n")
    // A shell turn's own message (its output is also told in a synthetic message, which no index holds).
    const shells = messages.filter((message) => message.type === "shell" && textOf(message).includes(TEMPLATE))
    const kindOf = (message: Row) => Bool.match(textOf(message).includes(".env"), { onTrue: () => "env", onFalse: () => "plain" })
    const turnOf = new Map(shells.map((message) => [kindOf(message), message] as const))
    db.transaction(() => {
      GROUPS.forEach((group, g) => {
        for (let s = 0; s < 125; s++) {
          const sessionID = idLike(template, group.name, s)
          insertAll(db, "session_v2", [{ ...cloneRow({ ...sessionRow, slug: `${String(sessionRow.slug)}-${group.name}${s}` }, [[template, sessionID]], ""), parent_id: template }])
          for (let t = 0; t < 20; t++) {
            const [kind, word] = group.turn(t)
            const message = turnOf.get(kind)!
            const messageID = idLike(String(message.id), group.name, (g * 125 + s) * 20 + t)
            const ids = [[template, sessionID], [String(message.id), messageID]] as const
            insertAll(db, "session_message", [cloneRow({ ...message, seq: Number(message.seq) + (g * 125 + s) * 20 + t + 1 }, ids, word)])
            insertAll(db, "session_part", parts.filter((part) => part.message_id === message.id).map((part) => cloneRow(part, ids, word)))
          }
        }
      })
    })()
    const turns = countOf(db.query("SELECT count(*) AS n FROM session_message").get()).n
    db.close()
    return { turns, kinds: [...turnOf.keys()].join(" ") }
}

const WORDS = ["costonlyz", "costtwoz", "costtopz", "costplainz", "absentwordz"] as const

export const recallCost: Scenario = {
  name: "recall-cost",
  covers: ["mods/memory/recall-pages.ts", "mods/memory/recall.ts", "cmd/memory/recall.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const root = yield* session(server)
    // The word is only ever in a turn's output, never in its command: a command is shown even when its output is withheld.
    const split = `${TEMPLATE.slice(0, -1)} ${TEMPLATE.slice(-1)}`
    const template = [`printf 'APP=%s%s\\n' ${split} > .env.t`, "cat .env.t", `printf '%s%s plain note, a longer line of ordinary words that ranks below a short one\\n' ${split}`]
    for (const [index, command] of template.entries()) {
      yield* server.post(`/api/session/${root}/shell`, { command })
      yield* until(context(server, root), (text) => text.split('"type":"shell"').length - 1 > index && !text.includes('"status":"running"'), 30_000)
    }
    const filled = yield* fill(server.home, root)
    const version = yield* indexVersion(server.home)
    const code = `(async () => { const out = []; const answers = {}; for (const word of ${quote(WORDS.map((word) => [word.slice(0, -1), word.slice(-1)]))}.map((halves) => halves.join(""))) { const t0 = performance.now(); const r = await tools.sessions_search({ query: word }); answers[word] = JSON.stringify(r); out.push([word, Math.round(performance.now() - t0), (r.results ?? []).length, (r.results ?? []).map((x) => x.matches.length).join(","), answers[word].length, ""]) } return JSON.stringify(out.map((row) => [...row.slice(0, 5), answers[row[0]] === answers["absentword" + "z"] ? "same" : "differs"])) })()`
    const said = Option.getOrElse(yield* cell(server, root, printed("COST", code), "COST", 180_000), () => "[]")
    const rows = Option.getOrElse(Schema.decodeUnknownOption(Said)(said), () => [])
    const by = new Map(rows.map((row) => [row[0], row] as const))
    const same = (word: string) => Option.getOrElse(Option.map(Option.fromUndefinedOr(by.get(word)), (row) => row[5]), () => "none")
    const slowest = Math.max(0, ...rows.map((row) => row[1]))
    const top = Option.getOrElse(Option.map(Option.fromUndefinedOr(by.get("costtopz")), (row) => `${row[2]} ${row[3]}`), () => "none")
    return outcomeOf(
      [
        [filled.turns >= 10_000 && filled.kinds === "env plain", `the store holds ${filled.turns} turns, cloned in ${filled.ms} ms from a .env read and a plain turn (${filled.kinds})`],
        [rows.length === WORDS.length, `each word was searched (${rows.length})`],
        [same("costonlyz") === "same" && same("costtwoz") === "same", `the two words found only in withheld output answer byte for byte as a word found nowhere (${same("costonlyz")}, ${same("costtwoz")})`],
        [top === Bool.match(version >= 2, { onTrue: () => "5 3,3,3,3,3", onFalse: () => "0 " }), `on a version-2 index (version ${version}; 1 holds no shell output), sessions whose 3 best hits are withheld are found with 3 visible hits each (${top}: sessions, matches)`],
        [slowest < SLOWEST_MS, `the slowest search took ${slowest} ms (under ${SLOWEST_MS})`],
      ],
      rows.map((row) => `note ${row[0]}: ${row[1]} ms, ${row[2]} sessions, ${row[4]} bytes`),
    )
  }),
}
