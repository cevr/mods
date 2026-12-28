// The host's search index holds no text a read withholds, on a fork that asks its plugins what the index holds. Such a
// fork is known by its own source (the hook's contract, packages/plugin/src/search-index.ts); on a fork without it these
// scenarios say so and judge nothing: there recall-twin holds what the mods can.
//
// recall-index: a store and its twin, whose withheld texts are a filler of the same length, answer every search with the
// same bytes: each query form, scope and page size, followed to the last page, asked by another root and by the very
// session. The withheld texts: what a call or shell turn that names a secrets file printed (on a later line of the
// command too), what a pool tool answered, any output (a caller outside the family never reads one), a key in a text.
// The queries: a word beside a visible one, a prefix, a stem, a phrase that stands only in an output, a word over the
// border of command and output, a word whose hits differ in rank, turns of one millisecond, a call's input with U+FFFD
// past its summary, a subagent's turn.
//
// recall-index-built: a store indexed with no plugin's rule holds the planted words; started with the mods, searches say
// the answer is partial and find nothing withheld until the index is built again, and then it holds none of them.
import { Database } from "bun:sqlite"
import { Array as Arr, Boolean as Bool, Effect, FileSystem, Option, Schema } from "effect"
import { RAW } from "../../mods/log-view/scanner.ts"
import { cell, context, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"
import { apart, idLike, indexState, rewriteSessions, type StoredSession, type StoredTurn, templateSession, WHOLE, writeSessions } from "./recall-store.ts"

const COVERS = ["mods/memory/recall.ts", "cmd/memory/recall.ts", "decider/redact.ts", "scenarios/kept/recall-store.ts"]

/** Whether the fork asks its plugins what the search index holds. */
const asksPlugins = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.exists(`${(yield* Scratch).fork}/packages/plugin/src/search-index.ts`)
}).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "read the fork", reason: String(cause) })))

const NO_HOOK = outcomeOf([[true, "this fork asks no plugin what its search index holds: nothing to hold it to"]])

/** Turns whose withheld texts `hide` gives, and the queries that ask after them. */
interface Case {
  readonly turns: (hide: (text: string) => string) => ReadonlyArray<StoredTurn>
  readonly apartMs?: number
  readonly queries: ReadonlyArray<string>
}

const shell = (command: string, output: string): StoredTurn => ({ kind: "shell", command, output })
const call = (command: string, output: string, tool = "shell"): StoredTurn => ({ kind: "assistant", text: "ran it", command, output, tool })
const said = (text: string): StoredTurn => ({ kind: "user", text })

/** The forms of a visible word beside a hidden one. */
const forms = (shown: string, hidden: string) => [`${shown} ${hidden}`, `${hidden} ${shown}`, `${shown} ${hidden}*`, `"${shown}" "${hidden}"`, hidden, shown]

const CASES: ReadonlyArray<Case> = [
  { turns: (hide) => [shell("head .env.local # alphaz", hide("betaz key"))], queries: forms("alphaz", "betaz") },
  { turns: (hide) => [shell("cat .env", hide("stripe key"))], queries: ["cat stripe", "cat twilio"] },
  { turns: (hide) => [shell("head notes.txt # gammaz", hide("deltaz noted"))], queries: forms("gammaz", "deltaz") },
  { turns: (hide) => [shell("echo thetaz\nhead .env.local", hide("iotaz key"))], queries: forms("thetaz", "iotaz") },
  { turns: (hide) => [call("echo\nhead .env.local # lambdaz", hide("muz key"))], queries: forms("lambdaz", "muz") },
  // A stem: the index holds "payment" as "payment", which a shorter stem of the visible word would take for it.
  { turns: (hide) => [shell("cat .env # pay", hide("payment due")), call("cat .env # pay", hide("payments due"))], queries: ["payment", "pay payment", "payments", "pay*"] },
  // A phrase whose words both show, side by side only in the output.
  { turns: (hide) => [shell("cat .env # northz and southz", hide("northz southz")), call("ls # northz and southz", hide("northz southz"))], queries: ['"northz southz"', "northz southz"] },
  // Pages, with a hit on every other turn that stands in its output alone.
  { turns: (hide) => Arr.makeBy(12, (n) => Bool.match(n % 2 === 0, { onTrue: () => shell(`echo riverz ${n}`, hide("riverz riverz")), onFalse: () => shell(`cat .env.${n}`, hide("riverz")) })), queries: ["riverz", "river*"] },
  // Turns of one millisecond, whose rank decides which show.
  { turns: (hide) => Arr.makeBy(6, (n) => shell(`echo maplez ${n}`, hide(Bool.match(n === 1 || n === 4, { onTrue: () => "maplez maplez maplez maplez", onFalse: () => "nothing of it here" })))), apartMs: 0, queries: ["maplez", "maple*"] },
  // U+FFFD in a call's input past what its summary shows.
  { turns: (hide) => [call(`echo walnutz ${"and more words ".repeat(12)}\uFFFD`, hide("walnutz"), "write")], queries: forms("walnutz", "walnutz") },
  // A word over the border of what shows and what does not.
  { turns: (hide) => [shell("cat .env # birchz", hide("woodz")), call(`echo ${"longer ".repeat(15)} birchz woodz`, hide("woodz birchz"))], queries: ['"birchz woodz"', "birchzwoodz", "birchz woodz", '"woodz birchz"'] },
  { turns: (hide) => [call("status", hide("quotaz left"), "pool_status")], queries: forms("status", "quotaz") },
  { turns: (hide) => [call("bun test", hide("0 failurez")), said("a failurez we saw")], queries: ["failurez", "failure*", "test failurez"] },
  { turns: (hide) => [said(`I set API_KEY=${hide("zebraz")} and osprez`)], queries: forms("osprez", "zebraz") },
]
/** The queries whose words show. */
const VISIBLE = ["alphaz", "gammaz", "thetaz", "pay*", "northz southz", "riverz", "maplez", "walnutz", "status", "failurez", "osprez"]
const QUERIES = CASES.flatMap((one) => one.queries)

const filler = (text: string) => text.replace(/[a-z]/g, "q")

/** One root a case; a root holding every case's turns, which asks after itself; and a subagent of it with the same. */
const storeOf = (template: string, hide: (text: string) => string): ReadonlyArray<StoredSession> => {
  const every = CASES.flatMap((one) => one.turns(hide))
  return [
    ...CASES.map((one, n): StoredSession => ({ id: idLike(template, "h", n), agoMs: (n + 3) * 3_600_000, turns: one.turns(hide), apartMs: one.apartMs ?? 60_000 })),
    { id: idLike(template, "own", 0), agoMs: 2 * 3_600_000, turns: every },
    { id: idLike(template, "kid", 0), parent: idLike(template, "own", 0), agoMs: 3_600_000, turns: every },
  ]
}

/** One line a query: how many hits its walks reach in all, and a digest of every walk's pages (sessions' `updated` aside). */
const askCode = (ids: ReadonlyArray<string>) =>
  [
    `(async () => { ${WHOLE} const digest = (text) => { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0; return h.toString(36) }; const out = [];`,
    `for (const parted of ${textsJson(QUERIES.map(apart))}) { const query = whole(parted); let hits = 0; const seen = [];`,
    `for (const scope of [{}, { in: "family" }, { in: "all" }, ...${textsJson(ids)}.map((id) => ({ in: id }))]) for (const limit of [1, 3, 20]) { let cursor; let pages = ""; let calls = 0;`,
    `do { const r = await tools.sessions_search({ query, limit, ...scope, ...(cursor ? { cursor } : {}) }); pages += JSON.stringify(r).replace(/"updated":"[^"]*"/g, ""); hits += (r.results ?? []).reduce((n, x) => n + x.matches.length, 0); cursor = r.cursor } while (cursor && ++calls < 100);`,
    `seen.push(digest(pages)) } out.push(hits + " " + digest(seen.join(" "))) } return out.join(",") })()`,
  ].join(" ")

const textsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))

const stateJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Waits until the index is built and nothing waits to enter it; a search first, which has the host take up what was written. */
const indexed = (server: Server) => Effect.andThen(server.postAt(server.project, `/api/rpc/${RAW.id}/sessionSearchRaw`, { input: { query: "readyz", limit: 1 } }), until(indexState(server.home), (state) => state.status === "done" && state.waiting === 0, 60_000))

export const recallIndex: Scenario = {
  name: "recall-index",
  covers: COVERS,
  always: false,
  server: true,
  limitMinutes: 8,
  run: Effect.gen(function* () {
    if (!(yield* asksPlugins)) return NO_HOOK
    const server = yield* (yield* Scratch).server
    const template = yield* templateSession(server)
    const other = yield* session(server)
    yield* prompt(server, other, "verify: say READY_SAID")
    yield* until(context(server, other), (text) => text.split("READY_SAID").length > 2, 30_000)
    const store = storeOf(template, (text) => text)
    const wrote = yield* writeSessions(server, template, store)
    const own = idLike(template, "own", 0)
    // In a session of its own: each case's root, and the subagent.
    const scopes = (each: ReadonlyArray<StoredSession>) => each.map((one) => one.id)
    const askers = [["another root", other, scopes(store)], ["the session itself", own, [own, idLike(template, "kid", 0)]]] as const
    const ask = (mark: string) =>
      Effect.forEach(askers, ([, id, ids], n) => Effect.map(cell(server, id, printed(`${mark}${n}`, askCode(ids)), `${mark}${n}`, 180_000), (text) => Option.getOrElse(text, () => "none").split(",")))
    const before = yield* indexed(server)
    const held = yield* ask("ONE")
    const rewrote = yield* rewriteSessions(server, template, storeOf(template, filler))
    const after = yield* indexed(server)
    const twin = yield* ask("TWO")
    const told = askers.flatMap(([who], n) => QUERIES.flatMap((query, at) => Arr.filter([`${who}, ${query} (${held[n]?.[at]} | ${twin[n]?.[at]})`], () => held[n]?.[at] !== twin[n]?.[at])))
    const missed = askers.flatMap(([who], n) => VISIBLE.flatMap((query) => Arr.filter([`${who}, ${query}`], () => !(Number.parseInt(held[n]?.[QUERIES.indexOf(query)] ?? "", 10) > 0))))
    return outcomeOf(
      [
        [wrote && rewrote && before.held && after.held, `the store was written, then its twin's texts in its place, and each indexed (${wrote}, ${rewrote}; ${stateJson(before.value)}, ${stateJson(after.value)})`],
        [held.every((lines) => lines.length === QUERIES.length) && missed.length === 0, `${QUERIES.length} queries answered to each asker, and words that show are found (missed: ${missed.join("; ")}${Bool.match(missed.length > 0, { onTrue: () => ": " + held.map((lines) => lines.join(",")).join(" | "), onFalse: () => "" })})`],
        [told.length === 0, `no answer differs between a store and its twin: ${told.length} do (${told.slice(0, 40).join("; ").slice(0, 6_000)})`],
      ],
      [],
    )
  }),
}

/** Words that stand only in withheld texts of the store below. */
const PLANTED = ["plantzone", "plantztwo", "plantzthree", "plantzfour"] as const
const [ENV_READ, LATER_LINE, KEY, POOL_ANSWER] = PLANTED

const PLANTED_TURNS: ReadonlyArray<StoredTurn> = [
  shell("cat .env", `${ENV_READ} key`),
  shell("echo\nhead .env.local", `${LATER_LINE} key`),
  call("cat .env", `${ENV_READ} key`),
  said(`I set API_KEY=${KEY} and keepz`),
  call("status", `${POOL_ANSWER} left`, "pool_status"),
]
const SESSIONS = 400

/** The planted words among the index's terms. */
const plantedIn = (home: string) =>
  Effect.sync(() => {
    const db = new Database(`${home}/.local/share/opencode/opencode.db`)
    db.exec("PRAGMA busy_timeout = 30000; CREATE VIRTUAL TABLE temp.terms USING fts5vocab(main, session_search, row)")
    const found = PLANTED.filter((word) => db.query("SELECT term FROM temp.terms WHERE term >= ? AND term < ?").all(word.slice(0, 8), word.slice(0, 8) + "{").length > 0)
    db.close()
    return found
  })

const STAND_IN = `export default { id: "dotfiles-opencode.stand-in", effect: (ctx) => ctx.tool.transform(() => {}) }\n`

const PARTIAL = Schema.fromJsonString(Schema.Struct({ partial: Schema.Number, whole: Schema.Number, leaked: Schema.Number, kept: Schema.Number }))

/** A plugin that counts the texts the host asks about, a byte in `file` each, and leaves them as they are. */
const counter = (file: string) => `import { appendFileSync } from "node:fs"
import { Effect } from "effect"
export default {
  id: "index-count",
  effect: (ctx) => ctx.session.hook("experimental.search.index", () => Effect.sync(() => appendFileSync(${quote(file)}, ".")), { version: "1" }),
}
`

/** How many texts of the store an index holds: titles, what users wrote, shell turns, and assistants' texts and calls. */
const textsIn = (home: string) =>
  Effect.sync(() => {
    const db = new Database(`${home}/.local/share/opencode/opencode.db`, { readonly: true })
    const row = countOf(db.query("SELECT (SELECT count(*) FROM session_v2) + (SELECT count(*) FROM session_message WHERE type IN ('user', 'shell', 'compaction')) + (SELECT count(*) FROM session_part WHERE type IN ('text', 'tool')) AS n").get())
    db.close()
    return row.n
  })
const countOf = Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number }))

/** Asks for a planted word and a kept one until the answer is whole: how many were partial, and what they gave away. */
const meanwhileCode = [
  `(async () => { ${WHOLE} let partial = 0; let done = 0; let leaked = 0; let kept = 0;`,
  `const began = performance.now(); while (done === 0 && performance.now() - began < 2_000) for (const parted of ${textsJson([...PLANTED, "keepz"].map(apart))}) { const r = await tools.sessions_search({ query: whole(parted) }); const some = (r.results ?? []).length; if (r.note) partial++; else done++; if (whole(parted) === "keep" + "z") kept = some; else leaked += some }`,
  `return JSON.stringify({ partial, whole: done, leaked, kept }) })()`,
].join(" ")

export const recallIndexBuilt: Scenario = {
  name: "recall-index-built",
  covers: COVERS,
  always: false,
  server: true,
  limitMinutes: 8,
  run: Effect.gen(function* () {
    if (!(yield* asksPlugins)) return NO_HOOK
    const server = yield* (yield* Scratch).server
    const fs = yield* FileSystem.FileSystem
    const template = yield* templateSession(server)
    const asker = yield* session(server)
    const wrote = yield* writeSessions(server, template, Arr.makeBy(SESSIONS, (n) => ({ id: idLike(template, "p", n), agoMs: (n + 1) * 3_600_000, turns: Arr.makeBy(6, () => PLANTED_TURNS).flat() })))
    const config = `${server.project}/opencode.json`
    const step = <A, E>(name: string, run: Effect.Effect<A, E>) => run.pipe(Effect.mapError((cause) => new ScenarioFailed({ step: name, reason: String(cause) })))
    const shipped = yield* step("project config", fs.readFileString(config))
    const without = Schema.encodeSync(ProjectConfig)({ ...(yield* step("project config", Schema.decodeUnknownEffect(ProjectConfig)(shipped))), plugins: ["-dotfiles-opencode.memory", "./stand-in"] })
    // The memory plugin off, and no index: the next start builds one, asking no plugin.
    const strip = step(
      "strip",
      Effect.gen(function* () {
        yield* fs.makeDirectory(`${server.project}/stand-in`, { recursive: true })
        yield* fs.writeFileString(`${server.project}/stand-in/server.ts`, STAND_IN)
        yield* fs.writeFileString(`${server.project}/stand-in/package.json`, '{"name":"stand-in","type":"module","exports":{"./server":"./server.ts"}}\n')
        yield* fs.writeFileString(config, without)
        yield* Effect.sync(() => {
          const db = new Database(`${server.home}/.local/share/opencode/opencode.db`)
          db.exec("DELETE FROM kv WHERE key = 'session.search'")
          db.close()
        })
      }),
    )
    yield* server.restart(yield* server.knobs, strip)
    const bare = yield* until(indexState(server.home), (state) => state.status === "done" && !state.decided, 90_000)
    const plantedBefore = yield* plantedIn(server.home)
    const counted = `${server.home}/index-count.txt`
    const folder = `${server.home}/.config/opencode/plugins`
    const restore = Effect.gen(function* () {
      yield* fs.writeFileString(config, shipped)
      yield* fs.makeDirectory(folder, { recursive: true })
      yield* fs.writeFileString(`${folder}/index-count.ts`, counter(counted))
    })
    yield* server.restart(yield* server.knobs, step("project config", restore))
    // Cells of two seconds, each answered in its own turn: a longer one ends in a letter, which other notices can join.
    const rounds: Array<typeof PARTIAL.Type> = []
    while (rounds.length < 60 && !rounds.some((each) => each.whole > 0)) {
      const mark = `MEANWHILE${rounds.length}`
      const said = yield* cell(server, asker, printed(mark, meanwhileCode), mark)
      rounds.push(Option.getOrElse(Option.flatMap(said, Schema.decodeUnknownOption(PARTIAL)), () => ({ partial: 0, whole: 0, leaked: 1, kept: 0 })))
    }
    const sum = (count: (each: typeof PARTIAL.Type) => number) => rounds.reduce((total, each) => total + count(each), 0)
    const [partial, leaked] = [sum((each) => each.partial), sum((each) => each.leaked)]
    const kept = rounds.slice(-1).filter((each) => each.whole > 0 && each.kept > 0).length
    const built = yield* until(indexState(server.home), (state) => state.status === "done" && state.decided && state.erased && state.waiting === 0, 60_000)
    const plantedAfter = yield* plantedIn(server.home)
    const texts = yield* textsIn(server.home)
    const events = (yield* step("count", fs.readFileString(counted))).length
    return outcomeOf([
      [wrote && bare.held && plantedBefore.length === PLANTED.length, `an index no plugin decided holds the planted words (${plantedBefore.join(" ")}; built ${bare.held})`],
      [partial > 0 && leaked === 0 && kept > 0, `with the mods, answers say they are partial until the index is built again, none finds a planted word, and a word beside one is found at the end (${stateJson(rounds)})`],
      [built.held && plantedAfter.length === 0, `built again, the index holds none of them (${plantedAfter.join(" ")}; ${stateJson(built.value)})`],
      [events > 0 && events <= texts * 1.2, `the host asks about each text once: ${events} times for ${texts} texts`],
    ])
  }),
}

const ProjectConfig = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
