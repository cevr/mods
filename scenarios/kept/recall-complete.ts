// A search's cursors lead to every match in a large store: 500 root sessions of 20 turns and one of 1,200, asked by
// another root. Four turns in five of the 500 are an assistant's, whose call printed a word the asker may not read there;
// a word 40 sessions also show, two that all 500 show, and one that each turn of the long session shows are each
// followed to the last page. A plugin of the scratch start counts the fork's searches and reads behind each first page,
// which hold to what they were when this was written; the times are noted and judge nothing.
import { Array as Arr, Boolean as Bool, Effect, FileSystem, Option, Schema } from "effect"
import { cell, printed, quote, session } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { apart, idLike, type StoredSession, type StoredTurn, templateSession, WHOLE, writeSessions } from "./recall-store.ts"

const SESSIONS = 500
const LONG = 1200

/** What is asked, how many sessions (or, in the long session, turns) show it, and the most fork calls its first page takes. */
const ASKED = [
  { name: "failure", query: "failure", long: false, shown: 40, calls: 241 },
  { name: "common", query: "common", long: false, shown: SESSIONS, calls: 241 },
  { name: "please", query: "please", long: false, shown: SESSIONS, calls: 21 },
  { name: "ledgerword", query: "ledgerword", long: true, shown: LONG, calls: 21 },
  { name: "rare", query: "rarewordz", long: false, shown: 3, calls: 4 },
  { name: "two words", query: "pairone pairtwo", long: false, shown: 3, calls: 4 },
] as const

/** A turn of one of the 500: a user's at every fifth, with the words the session shows, else an assistant's test run. */
const turnOf = (s: number, t: number): StoredTurn => {
  const said = [
    ...Arr.filter(["please keep this common note"], () => t === 0),
    ...Arr.filter(["the failure we saw"], () => t === 5 && s >= SESSIONS - 40),
    ...Arr.filter(["rarewordz"], () => t === 10 && s % 200 === 7),
    ...Arr.filter(["pairone then pairtwo"], () => t === 15 && s % 200 === 9),
  ]
  return Bool.match(t % 5 === 0, {
    onTrue: () => ({ kind: "user", text: [`note ${s} of ${t}`, ...said].join(" ") }),
    onFalse: () => ({ kind: "assistant", text: `ran the tests ${t}`, command: "bun test", output: "12 pass, 0 failure, common run" }),
  })
}

/** Session 0 is the newest; each is an hour apart from the next. */
const storeOf = (template: string): ReadonlyArray<StoredSession> => [
  ...Arr.makeBy(SESSIONS, (s) => ({ id: idLike(template, "s", s), agoMs: (s + 1) * 3_600_000, turns: Arr.makeBy(20, (t) => turnOf(s, t)) })),
  { id: idLike(template, "l", 0), agoMs: (SESSIONS + 30) * 3_600_000, turns: Arr.makeBy(LONG, (t): StoredTurn => ({ kind: "user", text: `ledgerword entry ${t}` })) },
]

/** A plugin that writes a line to `file` for each call of the fork's session search and read, before the memory plugin takes them. */
const counter = (file: string) => `import { appendFileSync } from "node:fs"
export default {
  id: "recall-count",
  effect: (ctx) =>
    ctx.tool.transform((editor) => {
      for (const tool of editor.list().filter((each) => each.options?.namespace === "opencode.session" || each.namespace === "opencode.session")) {
        const execute = tool.execute
        editor.update(tool.id, (draft) => {
          draft.execute = (input, context) => {
            appendFileSync(${quote(file)}, tool.name + "\\n")
            return execute(input, context)
          }
        })
      }
    }),
}
`

const Said = Schema.fromJsonString(Schema.Array(Schema.Struct({ units: Schema.Number, twice: Schema.Number, pages: Schema.Number, searches: Schema.Number, reads: Schema.Number, ms: Schema.Array(Schema.Number) })))

const askCode = (file: string, long: string) =>
  [
    `(async () => { const { readFileSync, existsSync } = await import("node:fs"); ${WHOLE} const out = [];`,
    `const calls = () => existsSync(${quote(file)}) ? readFileSync(${quote(file)}, "utf8").split("\\n").filter(Boolean) : [];`,
    `for (const ask of ${quote(ASKED.map((each) => ({ query: apart(each.query), ...Bool.match(each.long, { onTrue: () => ({ in: long }), onFalse: () => ({}) }) })))}) { const input = { ...ask, query: whole(ask.query) };`,
    `const before = calls().length; const ms = []; for (let i = 0; i < 6; i++) { const t0 = performance.now(); await tools.sessions_search(input); ms.push(Math.round(performance.now() - t0)); if (i === 0) var made = calls().slice(before) }`,
    `const seen = []; let cursor; let pages = 0; do { const r = await tools.sessions_search({ ...input, limit: 20, ...(cursor ? { cursor } : {}) }); pages++; for (const x of r.results ?? []) { if (ask.in) seen.push(...x.matches.map((m) => m.messageID)); else seen.push(x.sessionID) } cursor = r.cursor } while (cursor && pages < 400);`,
    `const units = new Set(seen).size; out.push({ units, twice: seen.length - units, pages, searches: made.filter((name) => name === "search").length, reads: made.filter((name) => name === "read").length, ms: ms.sort((a, b) => a - b) }) } return JSON.stringify(out) })()`,
  ].join(" ")

export const recallComplete: Scenario = {
  name: "recall-complete",
  covers: ["mods/memory/recall-pages.ts", "mods/memory/recall.ts", "cmd/memory/recall.ts", "scenarios/kept/recall-store.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const template = yield* templateSession(server)
    const wrote = yield* writeSessions(server, template, storeOf(template))
    const file = `${server.home}/recall-calls.txt`
    const folder = `${server.home}/.config/opencode/plugins`
    const fs = yield* FileSystem.FileSystem
    const place = Effect.andThen(fs.makeDirectory(folder, { recursive: true }), fs.writeFileString(`${folder}/recall-count.ts`, counter(file))).pipe(
      Effect.mapError((cause) => new ScenarioFailed({ step: "count plugin", reason: String(cause) })),
    )
    yield* server.restart(yield* server.knobs, place)
    const asker = yield* session(server)
    const said = Option.getOrElse(yield* cell(server, asker, printed("ALLFOUND", askCode(file, idLike(template, "l", 0))), "ALLFOUND", 300_000), () => "none")
    const rows = Option.getOrElse(Schema.decodeUnknownOption(Said)(said), () => [])
    const asked = Arr.zip(ASKED, rows)
    const short = asked.flatMap(([ask, row]) => Arr.filter([`${ask.name}: ${row.units} of ${ask.shown}, ${row.twice} twice`], () => row.units !== ask.shown || row.twice > 0))
    const dear = asked.flatMap(([ask, row]) => Arr.filter([`${ask.name}: ${row.searches + row.reads} of ${ask.calls}`], () => row.searches + row.reads > ask.calls || row.searches === 0))
    return outcomeOf(
      [
        [wrote && rows.length === ASKED.length, `the store was written and each word followed to its last page (${rows.length}${Bool.match(rows.length === 0, { onTrue: () => `: ${said.slice(0, 300)}`, onFalse: () => "" })})`],
        [short.length === 0, `each search reaches every match once (${short.join("; ")})`],
        [dear.length === 0, `each first page takes no more fork calls than it did (${dear.join("; ")})`],
      ],
      asked.map(([ask, row]) => `note ${ask.name}: ${row.units} found in ${row.pages} pages; first page ${row.searches} searches and ${row.reads} reads, ms ${row.ms.join(" ")}`),
    )
  }),
}
