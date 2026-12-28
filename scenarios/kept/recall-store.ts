// How the recall scenarios write turns into a scratch store: rows cloned from real ones a session of the start wrote (a
// user's message, a shell turn, an assistant's text and call), so the fork's own triggers index them as any other.
import { Database } from "bun:sqlite"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { cell, context, printed, session, until } from "../runner/drive.ts"
import type { Server } from "../runner/server.ts"

const Row = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Null]))
export type Row = typeof Row.Type
export const rowOf = Schema.decodeUnknownSync(Row)
export const rowsOf = Schema.decodeUnknownSync(Schema.Array(Row))
const isText = Schema.is(Schema.String)

/** Inserts rows that share their columns, in the same order. */
export const insertAll = (db: Database, table: string, rows: ReadonlyArray<Row>) =>
  Option.map(Arr.head(rows), (first) => {
    const columns = Object.keys(first)
    const insert = db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    for (const row of rows) insert.run(...Object.values(row))
  })

/** A clone of `row` with each of `swaps` (old text to new) made in every text column. */
export const cloneRow = (row: Row, swaps: ReadonlyArray<readonly [string, string]>): Row =>
  Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      Option.match(Option.liftPredicate(value, isText), { onSome: (text) => swaps.reduce((each, [from, to]) => each.replaceAll(from, to), text), onNone: () => value }),
    ]),
  )

/** An id like `template`, its tail made of `n` (same length, so it sorts with the others). */
export const idLike = (template: string, tag: string, n: number) => template.slice(0, template.length - 12) + tag + String(n).padStart(11, "0")

/** A turn to write: what a user wrote, a shell turn, or an assistant's text and shell call. */
export type StoredTurn =
  | { readonly kind: "user"; readonly text: string }
  | { readonly kind: "shell"; readonly command: string; readonly output: string }
  | { readonly kind: "assistant"; readonly text: string; readonly command: string; readonly output: string }

const Data = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
const dataOf = Schema.decodeUnknownSync(Data)
const toData = Schema.encodeSync(Data)
const Obj = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))

const withData = (row: Row, change: (data: ReturnType<typeof dataOf>) => ReturnType<typeof dataOf>): Row => ({ ...row, data: toData(change(dataOf(row.data))) })

/** A shell turn's message with another output. */
const withShellOutput = (row: Row, output: string): Row => withData(row, (data) => ({ ...data, output: { ...Obj(data.output), output } }))

/** The rows of one real turn of each kind. */
const templatesOf = (db: Database, template: string) => {
  const messages = rowsOf(db.query("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq").all(template))
  const parts = rowsOf(db.query("SELECT * FROM session_part WHERE session_id = ?").all(template))
  const partOf = (type: string) => Arr.findFirst(parts, (part) => part.type === type)
  const messageOf = (type: string) => Arr.findFirst(messages, (message) => message.type === type)
  return Option.all({
    session: Option.some(rowOf(db.query("SELECT * FROM session_v2 WHERE id = ?").get(template))),
    user: messageOf("user"),
    shell: messageOf("shell"),
    text: partOf("text"),
    call: partOf("tool"),
    assistant: Option.flatMap(partOf("tool"), (part) => Arr.findFirst(messages, (message) => message.id === part.message_id)),
  })
}
type Templates = Option.Option.Value<ReturnType<typeof templatesOf>>

/** Runs `use` on the scratch store in one transaction. */
export const opened = <A>(server: Server, use: (db: Database) => A) =>
  Effect.sync(() => {
    const db = new Database(`${server.home}/.local/share/opencode/opencode.db`)
    db.exec("PRAGMA busy_timeout = 30000")
    const made = db.transaction(() => use(db))()
    db.close()
    return made
  })

/** A session of the start holding one real turn of each kind, for `writeSession` to clone. */
export const templateSession = (server: Server) =>
  Effect.gen(function* () {
    const template = yield* session(server)
    yield* server.post(`/api/session/${template}/shell`, { command: "echo TPLSHELL" })
    yield* until(context(server, template), (text) => text.includes('"type":"shell"') && !text.includes('"status":"running"'), 30_000)
    yield* cell(server, template, printed("TPLCELL", "Promise.resolve(1)"), "TPLCELL")
    return template
  })

/** A session to write: its id, and how long before the template's its turns begin (a minute apart). */
export interface StoredSession {
  readonly id: string
  readonly agoMs: number
  readonly turns: ReadonlyArray<StoredTurn>
}

/** Writes one session, its turns' ids numbered from `first` on. */
const writeSession = (db: Database, from: Templates, stored: StoredSession, first: number) => {
  const template = String(from.session.id)
  const began = Number(from.session.time_created) - stored.agoMs
  insertAll(db, "session_v2", [{ ...cloneRow({ ...from.session, slug: `${String(from.session.slug)}-${stored.id}` }, [[template, stored.id]]), time_created: began, time_updated: began }])
  stored.turns.forEach((turn, index) => {
    const like = { user: from.user, shell: from.shell, assistant: from.assistant }[turn.kind]
    const messageID = idLike(String(like.id), "w", first + index)
    const clone = (row: Row): Row => cloneRow(row, [[template, stored.id], [String(like.id), messageID], [String(row.message_id), messageID]])
    const message: Row = { ...clone(like), seq: index + 1, time_created: began + (index + 1) * 60_000 }
    if (turn.kind === "user") return insertAll(db, "session_message", [withData(message, (data) => ({ ...data, text: turn.text }))])
    if (turn.kind === "shell") return insertAll(db, "session_message", [withShellOutput(withData(message, (data) => ({ ...data, command: turn.command })), turn.output)])
    insertAll(db, "session_message", [message])
    insertAll(db, "session_part", [{ ...withData(clone(from.text), (data) => ({ ...data, text: turn.text })), ordinal: 0 }])
    const call = withData(clone(from.call), (data) => ({ ...data, name: "shell", state: { ...Obj(data.state), input: { command: turn.command }, content: [{ type: "text", text: turn.output }] } }))
    return insertAll(db, "session_part", [{ ...call, ordinal: 1 }])
  })
}

/** Writes `sessions` as roots of the project, cloned from `template`; whether the template held each kind of turn. */
export const writeSessions = (server: Server, template: string, sessions: ReadonlyArray<StoredSession>) =>
  opened(server, (db) =>
    Option.match(templatesOf(db, template), {
      onNone: () => false,
      onSome: (from) => {
        sessions.reduce((first, each) => {
          writeSession(db, from, each, first)
          return first + each.turns.length
        }, 0)
        return true
      },
    }),
  )

/** Replaces, in place, the output of each shell turn of the session `id` by a filler of its length: how many. */
export const fillShellOutputs = (db: Database, id: string): number => {
  const shells = rowsOf(db.query("SELECT * FROM session_message WHERE session_id = ? AND type = 'shell'").all(id))
  for (const row of shells) {
    const output = String(Obj(dataOf(row.data).output).output)
    db.query("UPDATE session_message SET data = ? WHERE id = ?").run(String(withShellOutput(row, output.replace(/[a-z]/g, "q")).data), String(row.id))
  }
  return shells.length
}

/** A text no index holds a word of: its characters apart, joined again by the cell that asks (`WHOLE`). */
export const apart = (text: string): string => [...text].join("~")
/** A cell's function that joins what `apart` parted. */
export const WHOLE = `const whole = (text) => text.split("~").join("");`
