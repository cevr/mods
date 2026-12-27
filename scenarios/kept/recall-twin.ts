// The twin law of recall (cmd/memory/recall-twin.test.ts) on the built pair: nothing sessions_search answers depends on
// withheld text. Turns are written into the scratch store from real ones (a user's text, a shell turn, an assistant's
// text and call), in a root's session, in the asking root's subagent's, and in one with nothing withheld. The root and
// the first session ask every query form in every scope, each search followed to its last page; then every withheld
// output is replaced in place by a filler of its length that holds no word asked for, and they ask again: each answer
// has the same bytes (a session's own `updated` aside: asking writes turns). And in the session with nothing withheld
// a search finds exactly the turns the host's own search does.
import { Database } from "bun:sqlite"
import { Array as Arr, Boolean as Bool, Effect, Option, Schema } from "effect"
import { RAW } from "../../mods/log-view/scanner.ts"
import { cell, context, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"
import { cloneRow, idLike, insertAll, type Row, rowOf, rowsOf } from "./recall-cost.ts"
import { indexVersion } from "./recall.ts"

/** A turn of a store: what a user wrote, a shell turn, or an assistant's text and call. */
type Turn =
  | { readonly kind: "user"; readonly text: string }
  | { readonly kind: "shell"; readonly command: string; readonly output: string }
  | { readonly kind: "assistant"; readonly text: string; readonly command: string; readonly output: string }

const ENV = "cat .env"
/** The verifier's four cases and a negated word, each beside turns that show some of the same words. */
const HELD: ReadonlyArray<Turn> = [
  { kind: "shell", command: ENV, output: "stripe key" },
  { kind: "shell", command: "cat notes.txt", output: "cat stripe note" },
  { kind: "assistant", text: "pay now", command: ENV, output: "payment key" },
  { kind: "assistant", text: "alpha then beta", command: ENV, output: "alpha beta" },
  { kind: "user", text: "alpha stripe" },
  { kind: "assistant", text: "alpha", command: ENV, output: "beta delta" },
  { kind: "shell", command: ENV, output: "delta" },
  { kind: "user", text: "payment alpha" },
]
const PLAIN: ReadonlyArray<Turn> = [
  { kind: "shell", command: "cat notes.txt", output: "cat stripe note" },
  { kind: "assistant", text: "pay the alpha", command: "beta run", output: "payment done, delta" },
  { kind: "assistant", text: "alpha beta", command: "cat stripe", output: "alpha\n\nbeta" },
  { kind: "user", text: "alpha stripe payments" },
  { kind: "user", text: "beta alpha delta" },
]
const QUERIES = [
  "cat stripe", "stripe cat", "payment", "pay", "paym*", "strip*", '"alpha beta"', '"beta alpha"', '"alpha be"*', '"stripe key"', '"payment" "pay"', '"pay the alpha shell"',
  "alpha NOT beta", "cat NOT delta", "alpha OR delta", "alpha AND beta", "delta", "alpha stripe", 'NEAR(alpha beta) OR "delta"',
] as const
const SCOPES = [{}, { in: "family" }, { in: "project" }, { in: "all" }] as const

const isEnv = (turn: Turn): boolean => turn.kind !== "user" && turn.command === ENV
const filler = (text: string): string => text.replace(/[a-z]/g, "q")

const Data = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
const dataOf = Schema.decodeUnknownSync(Data)
const toData = Schema.encodeSync(Data)
const Obj = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))

/** The rows of a real turn of each kind, in `template`: a user's message, a shell turn, an assistant's message with its text part and its call part. */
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

const withData = (row: Row, change: (data: ReturnType<typeof dataOf>) => ReturnType<typeof dataOf>): Row => ({ ...row, data: toData(change(dataOf(row.data))) })

/** A shell turn's message, or a call's part, with another output. */
const withOutput = (row: Row, kind: "shell" | "assistant", output: string): Row =>
  withData(row, (data) =>
    Bool.match(kind === "shell", {
      onTrue: () => ({ ...data, output: { ...Obj(data.output), output } }),
      onFalse: () => ({ ...data, state: { ...Obj(data.state), content: [{ type: "text", text: output }] } }),
    }),
  )

/** Writes `turns` as the session `id`, a child of `parent` when one is given, a minute apart. */
const write = (db: Database, from: Templates, id: string, tag: string, parent: Option.Option<string>, turns: ReadonlyArray<Turn>) => {
  const template = String(from.session.id)
  insertAll(db, "session_v2", [{ ...cloneRow(from.session, [[template, id]], ""), parent_id: Option.getOrNull(parent) }])
  turns.forEach((turn, index) => {
    const like = { user: from.user, shell: from.shell, assistant: from.assistant }[turn.kind]
    const messageID = idLike(String(like.id), tag, index)
    const clone = (row: Row): Row => cloneRow(row, [[template, id], [String(like.id), messageID], [String(row.message_id), messageID]], "")
    const message: Row = { ...clone(like), seq: index + 1, time_created: Number(from.session.time_created) + (index + 1) * 60_000 }
    if (turn.kind === "user") return insertAll(db, "session_message", [withData(message, (data) => ({ ...data, text: turn.text }))])
    if (turn.kind === "shell") return insertAll(db, "session_message", [withOutput(withData(message, (data) => ({ ...data, command: turn.command })), "shell", turn.output)])
    insertAll(db, "session_message", [message])
    insertAll(db, "session_part", [{ ...withData(clone(from.text), (data) => ({ ...data, text: turn.text })), ordinal: 0 }])
    const call = withData(clone(from.call), (data) => ({ ...data, name: "shell", state: { ...Obj(data.state), input: { command: turn.command } } }))
    return insertAll(db, "session_part", [{ ...withOutput(call, "assistant", turn.output), ordinal: 1 }])
  })
}

const opened = <A>(server: Server, use: (db: Database) => A) =>
  Effect.sync(() => {
    const db = new Database(`${server.home}/.local/share/opencode/opencode.db`)
    db.exec("PRAGMA busy_timeout = 30000")
    const made = db.transaction(() => use(db))()
    db.close()
    return made
  })

/** Replaces, in place, every withheld output of the session `id` by its filler: how many. */
const twin = (db: Database, id: string): number => {
  const shells = rowsOf(db.query("SELECT * FROM session_message WHERE session_id = ? AND type = 'shell'").all(id)).filter((row) => dataOf(row.data).command === ENV)
  for (const row of shells) db.query("UPDATE session_message SET data = ? WHERE id = ?").run(String(withOutput(row, "shell", filler(String(Obj(dataOf(row.data).output).output))).data), String(row.id))
  const outputs = HELD.flatMap((turn) => Arr.filter([turn], isEnv)).flatMap((turn) => Arr.filter([turn], (each) => each.kind === "assistant").map((each) => each.output))
  const calls = rowsOf(db.query("SELECT * FROM session_part WHERE session_id = ? AND type = 'tool'").all(id)).flatMap((row) => {
    const text = String(row.data)
    return Option.toArray(Option.map(Arr.findFirst(outputs, (output) => text.includes(ENV) && text.includes(`"${output}"`)), (output) => ({ row, output })))
  })
  for (const { row, output } of calls) db.query("UPDATE session_part SET data = ? WHERE message_id = ? AND ordinal = ?").run(String(withOutput(row, "assistant", filler(output)).data), String(row.message_id), Number(row.ordinal))
  return shells.length + calls.length
}

/** A text no index holds a word of: its characters apart. */
const apart = (text: string): string => [...text].join("~")

/** One line for each query, scope and page size: a digest of every page's bytes, and how many turns they show. */
const askCode = (scopes: ReadonlyArray<{ readonly in?: string }>) =>
  [
    `(async () => { const whole = (text) => text.split("~").join(""); const out = [];`,
    `const digest = (text) => { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0; return h.toString(36) };`,
    `for (const query of ${quote(QUERIES.map(apart))}) for (const scope of ${quote(scopes)}) for (const limit of [1, 20]) { let pages = ""; let hits = 0; let cursor; let calls = 0;`,
    `do { const r = await tools.sessions_search({ query: whole(query), limit, ...scope, ...(cursor ? { cursor } : {}) }); calls++; hits += (r.results ?? []).reduce((n, x) => n + x.matches.length, 0); pages += JSON.stringify(r).replace(/"updated":"[^"]*"/g, ""); cursor = r.cursor } while (cursor && calls < 60);`,
    `out.push(digest(pages) + " " + hits) } return out.join(",") })()`,
  ].join(" ")

/** The turns a search in `id` finds, by the tool, one line a query. */
const findCode = (id: string) =>
  [
    `(async () => { const out = []; for (const query of ${quote(QUERIES.map(apart))}) { const ids = []; let cursor;`,
    `do { const r = await tools.sessions_search({ query: query.split("~").join(""), limit: 20, in: ${quote(id)}, ...(cursor ? { cursor } : {}) }); ids.push(...(r.results ?? []).flatMap((x) => x.matches.map((m) => m.messageID ?? "title"))); cursor = r.cursor } while (cursor);`,
    `out.push(ids.sort().join(" ")) } return out.join(",") })()`,
  ].join(" ")

const RawFound = Schema.fromJsonString(Schema.Struct({ output: Schema.Struct({ results: Schema.Array(Schema.Struct({ matches: Schema.Array(Schema.Struct({ messageID: Schema.optional(Schema.String) })) })) }) }))

/** The turns the host's own search finds in `id`, one line a query. */
const hostFinds = (server: Server, id: string) =>
  Effect.forEach(QUERIES, (query) =>
    server.postAt(server.project, `/api/rpc/${RAW.id}/sessionSearchRaw`, { input: { query, sessionID: id, limit: 20 } }).pipe(
      Effect.map((text) =>
        Option.match(Schema.decodeUnknownOption(RawFound)(text), {
          onNone: () => `unread ${text.slice(0, 200)}`,
          onSome: ({ output }) => output.results.flatMap((row) => row.matches.map((match) => match.messageID ?? "title")).toSorted().join(" "),
        }),
      ),
    ),
  )

export const recallTwin: Scenario = {
  name: "recall-twin",
  covers: ["mods/memory/recall-pages.ts", "mods/memory/recall-visible.ts", "mods/memory/sqlite/match.ts", "mods/memory/recall.ts", "cmd/memory/recall.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const template = yield* session(server)
    yield* server.post(`/api/session/${template}/shell`, { command: "echo TPLSHELL" })
    yield* until(context(server, template), (text) => text.includes('"type":"shell"') && !text.includes('"status":"running"'), 30_000)
    yield* cell(server, template, printed("TPLCELL", "Promise.resolve(1)"), "TPLCELL")
    const asker = yield* session(server)
    yield* prompt(server, asker, "verify: say READY_SAID")
    yield* until(context(server, asker), (text) => text.split("READY_SAID").length > 2, 30_000)
    const [held, kid, plain] = [idLike(template, "h", 1), idLike(template, "k", 1), idLike(template, "p", 1)]
    const wrote = yield* opened(server, (db) =>
      Option.match(templatesOf(db, template), {
        onNone: () => false,
        onSome: (from) => {
          write(db, from, held, "h", Option.none(), HELD)
          write(db, from, kid, "k", Option.some(asker), HELD)
          write(db, from, plain, "p", Option.some(asker), PLAIN)
          return true
        },
      }),
    )
    const version = yield* indexVersion(server.home)
    const scopes = [...SCOPES, { in: held }, { in: kid }]
    const own: ReadonlyArray<{ readonly in: string }> = [{ in: "family" }, { in: held }]
    const ask = (mark: string) =>
      Effect.gen(function* () {
        const byRoot = yield* cell(server, asker, printed(`${mark}ROOT`, askCode(scopes)), `${mark}ROOT`, 180_000)
        const byOwn = yield* cell(server, held, printed(`${mark}OWN`, askCode(own)), `${mark}OWN`, 180_000)
        return [byRoot, byOwn].flatMap((said) => Option.getOrElse(said, () => "none").split(","))
      })
    const found = Option.getOrElse(yield* cell(server, asker, printed("FOUND", findCode(plain)), "FOUND"), () => "none").split(",")
    const hosted = yield* hostFinds(server, plain)
    const apartFrom = QUERIES.flatMap((query, index) => Arr.filter([`${query}: ${found[index]} | ${hosted[index]}`], () => found[index] !== hosted[index]))
    const rawBefore = yield* hostFinds(server, held)
    const first = yield* ask("ONE")
    const again = yield* ask("CTL")
    const replaced = yield* opened(server, (db) => twin(db, held) + twin(db, kid))
    const rawAfter = yield* hostFinds(server, held)
    const second = yield* ask("TWO")
    const cases = [...QUERIES.flatMap((query) => scopes.flatMap((scope) => [1, 20].map((limit) => `root: ${query} ${quote(scope)} ${limit}`))), ...QUERIES.flatMap((query) => own.flatMap((scope) => [1, 20].map((limit) => `itself: ${query} ${quote(scope)} ${limit}`)))]
    const differs = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => cases.flatMap((name, index) => Arr.filter([`${name} (${left[index]} | ${right[index]})`], () => left[index] !== right[index]))
    const told = differs(first, second)
    const shown = first.filter((line) => !line.endsWith(" 0")).length
    return outcomeOf(
      [
        [wrote && replaced === 2 * HELD.filter(isEnv).length, `the stores were written, and each withheld output replaced by its filler (${replaced})`],
        [version >= 2 && rawBefore.some((line, index) => line !== rawAfter[index]), `the host's own search tells the two stores apart (index version ${version})`],
        [first.length === cases.length && shown > cases.length / 4, `${first.length} searches of ${cases.length} were followed to their last page, ${shown} with hits`],
        [differs(first, again).length === 0, `the same store asked twice answers the same (${differs(first, again).slice(0, 3).join("; ")})`],
        [told.length === 0, `no answer differs between a store and its twin: ${told.length} do (${told.slice(0, 8).join("; ")})`],
        [apartFrom.length === 0 && hosted.some((line) => line.startsWith("msg_")), `where nothing is withheld a search finds the turns the host's own search finds, for ${QUERIES.length} query forms (${apartFrom.join("; ")})`],
      ],
      told.slice(8, 40).map((line) => `note differs: ${line}`),
    )
  }),
}
