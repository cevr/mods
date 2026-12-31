// The host's search index holds no text a read withholds, on a fork that asks its plugins what the index holds. Such a
// fork is known by its own source (the hook's contract, packages/plugin/src/search-index.ts); on a fork without it these
// scenarios say so and judge nothing: there recall-twin holds what the mods can.
//
// recall-index: one store in three states. First its texts; then every text no read shows (`secret`, `key`) replaced by
// others; then, in the sessions outside the family of one root, every text only a full read shows (`inner`) as well. The
// replacements hold other words, in other numbers and lengths. In every state each search answers the same bytes: every
// query form, scope and page size, followed to the last page, asked by a root outside the family with matches of its own,
// by the root of the family, and by its subagent. Beside that: a root finds every word a full read of its session shows,
// no caller is shown a snippet its read would not show, and the host's own search tool is out of a model's reach.
// The secrets: what a call or shell turn that names a secrets file or prints the environment printed (on a later line of
// the command too), what a pool tool answered, a key in a text. The queries: a word beside a visible one, a prefix, a
// stem, a phrase that stands only in an output, a word over the border of command and output, a word whose hits differ in
// rank, turns of one millisecond, a call's input with U+FFFD past its summary, words past the summary, a subagent's turn.
//
// recall-index-built: a store indexed with no plugin's rule holds the planted words; started with the mods, searches say
// the answer is partial and find nothing withheld until the index is built again, and then it holds none of them. The
// same with an index built under an earlier revision of this plugin's rule.
import { Database } from "bun:sqlite"
import { Array as Arr, Boolean as Bool, Effect, FileSystem, Option, Schema } from "effect"
import { RAW } from "../../mods/log-view/scanner.ts"
import { cell, context, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"
import { apart, idLike, indexState, rewriteSessions, rowsOf, type StoredSession, type StoredTurn, templateSession, WHOLE, writeSessions } from "./recall-store.ts"

const COVERS = ["mods/memory/recall.ts", "cmd/memory/recall.ts", "decider/redact.ts", "scenarios/kept/recall-store.ts"]

/** Whether the fork asks its plugins what the search index holds. */
const asksPlugins = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.exists(`${(yield* Scratch).fork}/packages/plugin/src/search-index.ts`)
}).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "read the fork", reason: String(cause) })))

const NO_HOOK = outcomeOf([[true, "this fork asks no plugin what its search index holds: nothing to hold it to"]])

/** The texts of a turn that not every read shows: none does (`secret`; `key`, one word in a text that shows), or a full one alone. */
interface Hide {
  readonly secret: (text: string) => string
  readonly key: (text: string) => string
  readonly inner: (text: string) => string
}

/** Turns whose hidden texts `hide` gives, and the queries that ask after them. */
interface Case {
  readonly turns: (hide: Hide) => ReadonlyArray<StoredTurn>
  readonly apartMs?: number
  readonly queries: ReadonlyArray<string>
}

const shell = (command: string, output: string): StoredTurn => ({ kind: "shell", command, output })
const call = (command: string, output: string, tool = "shell"): StoredTurn => ({ kind: "assistant", text: "ran it", command, output, tool })
const said = (text: string): StoredTurn => ({ kind: "user", text })

/** The forms of a visible word beside a hidden one. */
const forms = (shown: string, hidden: string) => [`${shown} ${hidden}`, `${hidden} ${shown}`, `${shown} ${hidden}*`, `"${shown}" "${hidden}"`, hidden, shown]

const CASES: ReadonlyArray<Case> = [
  { turns: (hide) => [shell("head .env.local # alphaz", hide.secret("betaz key"))], queries: forms("alphaz", "betaz") },
  { turns: (hide) => [shell("cat .env", hide.secret("stripe key"))], queries: ["cat stripe", "cat twilio"] },
  { turns: (hide) => [shell("head notes.txt # gammaz", hide.inner("deltaz noted"))], queries: forms("gammaz", "deltaz") },
  { turns: (hide) => [shell("echo thetaz\nhead .env.local", hide.secret("iotaz key"))], queries: forms("thetaz", "iotaz") },
  { turns: (hide) => [call("echo\nhead .env.local # lambdaz", hide.secret("muz key"))], queries: forms("lambdaz", "muz") },
  // A stem: the index holds "payment" as "payment", which a shorter stem of the visible word would take for it.
  { turns: (hide) => [shell("cat .env # pay", hide.secret("payment due")), call("cat .env # pay", hide.secret("payments due"))], queries: ["payment", "pay payment", "payments", "pay*"] },
  // A phrase whose words both show, side by side only in the output.
  { turns: (hide) => [shell("cat .env # northz and southz", hide.secret("northz southz")), call("ls # northz and southz", hide.inner("northz southz"))], queries: ['"northz southz"', "northz southz"] },
  // Pages, with a hit on every other turn that stands in its output alone.
  { turns: (hide) => Arr.makeBy(12, (n) => Bool.match(n % 2 === 0, { onTrue: () => shell(`echo riverz ${n}`, hide.inner("riverz riverz")), onFalse: () => shell(`cat .env.${n}`, hide.secret("riverz")) })), queries: ["riverz", "river*"] },
  // Turns of one millisecond, whose rank decides which show.
  { turns: (hide) => Arr.makeBy(6, (n) => shell(`echo maplez ${n}`, hide.inner(Bool.match(n === 1 || n === 4, { onTrue: () => "maplez maplez maplez maplez", onFalse: () => "nothing of it here" })))), apartMs: 0, queries: ["maplez", "maple*"] },
  // U+FFFD in a call's input past what its summary shows.
  { turns: (hide) => [call(`echo walnutz ${"and more words ".repeat(12)}\uFFFD`, hide.inner("walnutz"), "write")], queries: forms("walnutz", "walnutz") },
  // A word over the border of what shows and what does not.
  { turns: (hide) => [shell("cat .env # birchz", hide.secret("woodz")), call(`echo ${"longer ".repeat(15)} ${hide.inner("birchz woodz")}`, hide.inner("woodz birchz"))], queries: ['"birchz woodz"', "birchzwoodz", "birchz woodz", '"woodz birchz"'] },
  { turns: (hide) => [call("status", hide.secret("quotaz left"), "pool_status")], queries: forms("status", "quotaz") },
  { turns: (hide) => [call("bun test", hide.inner("0 failurez")), said("a failurez we saw")], queries: ["failurez", "failure*", "test failurez"] },
  { turns: (hide) => [said(`I set API_KEY=${hide.key("zebraz")} and osprez`)], queries: forms("osprez", "zebraz") },
  { turns: (hide) => [call("env", hide.secret("CEDARZ=1"))], queries: forms("env", "cedarz") },
  // A word where the summary ends stays whole.
  { turns: (hide) => [call(`echo ${"word ".repeat(20)}${hide.inner("elderz-splitz-hazelz")} ${hide.inner("aspenz")}`, "done")], queries: ["elderz", "splitz", "hazelz", "aspenz", '"elderz splitz"'] },
]
/** Queries whose words every read shows; those a full read alone shows; those none does. */
const VISIBLE = ["alphaz", "gammaz", "thetaz", "pay*", "northz southz", "riverz", "maplez", "walnutz", "status", "failurez", "osprez"]
const INNER = ["deltaz", '"northz southz"', '"woodz birchz"', "splitz", '"elderz splitz"', "aspenz", "env"]
const HIDDEN = ["betaz", "iotaz", "muz", "quotaz", "zebraz", "cedarz", "cat stripe"]
const QUERIES = CASES.flatMap((one) => one.queries)

const same = (text: string) => text
const SHOWN: Hide = { secret: same, key: same, inner: same }
const NO_SECRET: Hide = { ...SHOWN, secret: (text) => `qqq ${"qq ".repeat(text.length)}`, key: (text) => "q".repeat(text.length + 3) }
const NO_INNER: Hide = { ...NO_SECRET, inner: (text) => `wwww ${"ww ".repeat(text.length * 2)}` }

/**
 * One root a case, then the family: a root holding every case's turns, and a subagent of it with the same. Last, a
 * subagent of `other`, the root outside, holding every turn as well, the same in every state.
 */
const storeOf = (template: string, other: string, family: Hide, outside: Hide): ReadonlyArray<StoredSession> => {
  const every = (hide: Hide) => CASES.flatMap((one) => one.turns(hide))
  return [
    ...CASES.map((one, n): StoredSession => ({ id: idLike(template, "h", n), agoMs: (n + 3) * 3_600_000, turns: one.turns(outside), apartMs: one.apartMs ?? 60_000 })),
    { id: idLike(template, "own", 0), agoMs: 2 * 3_600_000, turns: every(family) },
    { id: idLike(template, "kid", 0), parent: idLike(template, "own", 0), agoMs: 3_600_000, turns: every(family) },
    { id: idLike(template, "oth", 0), parent: other, agoMs: 90 * 60_000, turns: every(SHOWN) },
  ]
}

/** One line a query: how many hits its walks reach in all, and a digest of every walk's pages (sessions' `updated` aside). */
const askCode = (ids: ReadonlyArray<string>, scopes: ReadonlyArray<string>, queries: ReadonlyArray<string>) =>
  [
    `(async () => { ${WHOLE} const digest = (text) => { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0; return h.toString(36) }; const out = [];`,
    `for (const parted of ${textsJson(queries.map(apart))}) { const query = whole(parted); let hits = 0; const seen = [];`,
    `for (const scope of [{}, ...${textsJson([...scopes, ...ids])}.map((id) => ({ in: id }))]) for (const limit of [1, 3, 20]) { let cursor; let pages = ""; let calls = 0;`,
    `do { const r = await tools.sessions_search({ query, limit, ...scope, ...(cursor ? { cursor } : {}) }).catch((error) => ({ refused: String(error) })); if (r.refused) hits = NaN; pages += JSON.stringify(r).replace(/"updated":"[^"]*"/g, ""); hits += (r.results ?? []).reduce((n, x) => n + x.matches.length, 0); cursor = r.cursor } while (cursor && ++calls < 100);`,
    `seen.push(digest(pages)) } out.push(hits + " " + digest(seen.join(" "))) } return out.join(",") })()`,
  ].join(" ")

/**
 * What a root finds and is shown: the words a full read of `own` shows that no search there finds, how many were asked,
 * and the hits whose snippet holds a word the reader's own read of that turn does not show.
 */
const lostCode = (own: string, queries: ReadonlyArray<string>) =>
  [
    `(async () => { ${WHOLE} const words = (text) => (text.toLowerCase().match(/[\\p{L}\\p{N}]+/gu) ?? []); const shows = (turn) => words([turn.text ?? "", ...(turn.calls ?? []).map((c) => typeof c === "string" ? c : [c.name, c.input, c.output, c.error].filter(Boolean).join(" "))].join(" ").replace(/\\[withheld: [^\\]]*\\]/g, " "));`,
    `const mine = (id) => /w0{4,}\\d+$/.test(id); const all = new Set(); let messageID; for (let page = 0; page < 40; page++) { const r = await tools.sessions_read({ sessionID: ${quote(own)}, direction: "after", limit: 20, full: true, ...(messageID ? { messageID } : {}) }); for (const turn of r.messages) if (mine(turn.messageID)) for (const word of shows(turn)) all.add(word); if (!r.newer) break; messageID = r.newer }`,
    `const lost = []; for (const word of all) { let cursor; let found = false; do { const r = await tools.sessions_search({ query: '"' + word + '"', in: ${quote(own)}, limit: 20, ...(cursor ? { cursor } : {}) }); found = (r.results ?? []).some((x) => x.matches.some((m) => m.messageID && mine(m.messageID))); cursor = r.cursor } while (!found && cursor); if (!found) lost.push(word) }`,
    `const loose = []; let hits = 0; for (const parted of ${textsJson(queries.map(apart))}) for (const r of (await tools.sessions_search({ query: whole(parted), limit: 20 })).results ?? []) for (const m of r.matches) { if (!m.messageID) continue; hits++; const read = await tools.sessions_read({ ref: m.ref, limit: 1, full: true }); const turn = new Set(shows(read.messages[0])); const snippet = words(m.snippet); const [from, to] = [m.snippet.startsWith("…") ? 1 : 0, m.snippet.endsWith("…") ? -1 : undefined]; if (snippet.slice(from, to).some((word) => !turn.has(word))) loose.push(m.ref) }`,
    `return JSON.stringify({ asked: all.size, lost, hits, loose }) })()`,
  ].join(" ")
const Lost = Schema.fromJsonString(Schema.Struct({ asked: Schema.Number, lost: Schema.Array(Schema.String), hits: Schema.Number, loose: Schema.Array(Schema.String) }))

/** Asks the host's own search tool, by each name a cell could know it by, for every class. */
const rawCode = `(async () => { const input = { query: "alpha" + "z", classes: ["said", "full"] }; const said = []; for (const ask of [() => tools.opencode_session_search(input), () => tools.opencode.session.search(input)]) said.push(await Promise.resolve().then(ask).then(() => "answered", () => "refused")); return said.join(" ") })()`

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
    const states = [["as written", SHOWN, SHOWN], ["other withheld texts", NO_SECRET, NO_SECRET], ["other full texts outside the family too", NO_SECRET, NO_INNER]] as const
    const store = storeOf(template, other, SHOWN, SHOWN)
    const wrote = yield* writeSessions(server, template, store)
    const [own, kid] = [idLike(template, "own", 0), idLike(template, "kid", 0)]
    // In a session of its own: each root, and each subagent.
    const askers = [["a root outside", other, store.map((one) => one.id), ["family", "all"]], ["the family's root", own, [own, kid, idLike(template, "h", 0)], ["family", "all"]], ["its subagent", kid, [kid], ["family"]]] as const
    const ask = (mark: string) =>
      Effect.forEach(askers, ([, id, ids, scopes], n) =>
        // A few queries a cell: a cell has a budget of calls.
        Effect.map(
          Effect.forEach(Arr.chunksOf(QUERIES, 18), (queries, k) => Effect.map(cell(server, id, printed(`${mark}${n}x${k}x`, askCode(ids, scopes, queries)), `${mark}${n}x${k}x`, 180_000), (text) => Option.getOrElse(text, () => "none").split(","))),
          Arr.flatten,
        ),
      )
    const asked = yield* Effect.forEach(states, ([name, family, outside], n) =>
      Effect.gen(function* () {
        const written = n === 0 || (yield* rewriteSessions(server, template, storeOf(template, other, family, outside)))
        const index = yield* indexed(server)
        return { name, ready: written && index.held, index: index.value, answers: yield* ask(`STATE${n}`) }
      }),
    )
    const first = Arr.headNonEmpty(asked)
    const told = asked.slice(1).flatMap((state) =>
      askers.flatMap(([who], n) => QUERIES.flatMap((query, at) => Arr.filter([`${state.name}, ${who}, ${query} (${first.answers[n]?.[at]} | ${state.answers[n]?.[at]})`], () => first.answers[n]?.[at] !== state.answers[n]?.[at]))),
    )
    const hits = (n: number, query: string) => Number.parseInt(first.answers[n]?.[QUERIES.indexOf(query)] ?? "", 10)
    const wrong = (queries: ReadonlyArray<string>, found: boolean) => askers.flatMap(([who], n) => queries.flatMap((query) => Arr.filter([`${who}, ${query}`], () => hits(n, query) > 0 !== found)))
    const lost = Option.flatMap(yield* cell(server, own, printed("LOST", lostCode(own, QUERIES)), "LOST", 180_000), Schema.decodeUnknownOption(Lost))
    const shown = Option.flatMap(yield* cell(server, other, printed("SHOWN", lostCode(idLike(template, "oth", 0), QUERIES)), "SHOWN", 180_000), Schema.decodeUnknownOption(Lost))
    const raw = yield* Effect.forEach([own, kid], (id, n) => Effect.map(cell(server, id, printed(`RAW${n}`, rawCode), `RAW${n}`), Option.getOrElse(() => "none")))
    return outcomeOf(
      [
        [wrote && asked.every((state) => state.ready), `the store was written, then each other state in its place, and each indexed (${wrote}; ${stateJson(asked.map((state) => state.index))})`],
        [asked.every((state) => state.answers.every((lines) => lines.length === QUERIES.length && lines.every((line) => /^\d/.test(line)))) && wrong(VISIBLE, true).length === 0, `${QUERIES.length} queries answered to each asker in each state, and words every read shows are found (missed: ${wrong(VISIBLE, true).join("; ")}${Bool.match(wrong(VISIBLE, true).length > 0, { onTrue: () => ": " + first.answers.map((lines) => lines.join(",").slice(0, 600)).join(" | "), onFalse: () => "" })})`],
        [wrong(INNER, true).length === 0 && wrong(HIDDEN, false).length === 0, `a word only a full read shows is found by each asker that reads one, and a withheld one by none (missed: ${wrong(INNER, true).join("; ")}; found: ${wrong(HIDDEN, false).join("; ")})`],
        [told.length === 0, `no answer differs between the states: ${told.length} do (${told.slice(0, 40).join("; ").slice(0, 6_000)})`],
        [Option.exists(lost, (each) => each.asked > 60 && each.lost.length === 0), `a root finds every word a full read of its session shows (${stateJson(Option.getOrNull(lost))})`],
        [Option.exists(Option.all([lost, shown]), ([mine, theirs]) => Math.min(mine.hits, theirs.hits) > 50 && mine.loose.length + theirs.loose.length === 0), `no snippet holds a word its reader's own read of the turn does not show (${stateJson(Option.getOrNull(shown))})`],
        [raw.every((each) => each === "refused refused"), `the host's own search answers neither root nor subagent (${raw.join("; ")})`],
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

/** The planted words among the terms of the index's tables, one a class. */
const plantedIn = (home: string) =>
  Effect.sync(() => {
    const db = new Database(`${home}/.local/share/opencode/opencode.db`)
    db.exec("PRAGMA busy_timeout = 30000")
    const tables = rowsOf(db.query("SELECT name FROM sqlite_master WHERE name GLOB 'session_search*' AND sql LIKE 'CREATE VIRTUAL TABLE%'").all()).map((row) => String(row.name))
    for (const [n, name] of tables.entries()) db.exec(`CREATE VIRTUAL TABLE temp.terms${n} USING fts5vocab(main, ${name}, row)`)
    const holds = (word: string, n: number) => db.query(`SELECT term FROM temp.terms${n} WHERE term >= ? AND term < ?`).all(word.slice(0, 8), word.slice(0, 8) + "{").length > 0
    const found = PLANTED.filter((word) => tables.some((_, n) => holds(word, n)))
    db.close()
    return found
  })

/** Gives the rules the index was built under an earlier revision's name. */
const renameRule = (home: string) => {
  const db = new Database(`${home}/.local/share/opencode/opencode.db`)
  const value = String(rowsOf(db.query("SELECT value FROM kv WHERE key = 'session.search'").all())[0]?.value)
  db.query("UPDATE kv SET value = ? WHERE key = 'session.search'").run(value.replace(/"version":"\d+-\d+"/, '"version":"1-1"'))
  db.close()
}

const STAND_IN = `export default { id: "dotfiles-opencode.stand-in", effect: (ctx) => ctx.tool.transform(() => {}) }\n`

const PARTIAL = Schema.fromJsonString(Schema.Struct({ partial: Schema.Number, whole: Schema.Number, leaked: Schema.Number, kept: Schema.Number }))

/** A plugin that counts the texts the host asks about, a byte in `file` each, and leaves them as they are. Behind another it gets each class of a text apart: the first counts. */
const counter = (file: string) => `import { appendFileSync } from "node:fs"
import { Effect } from "effect"
export default {
  id: "index-count",
  effect: (ctx) => ctx.session.hook("experimental.search.index", ({ parts }) => Effect.sync(() => appendFileSync(${quote(file)}, ".".repeat(parts.filter((part) => part.class !== "full").length))), { version: "1", classes: ["said", "full"] }),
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
/** The index is built by the plugins' rule, with nothing left to erase or to add. */
const isBuilt = (state: Effect.Success<ReturnType<typeof indexState>>) => state.status === "done" && state.decided && state.erased && state.waiting === 0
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
    const askedUntilWhole = Effect.fnUntraced(function* (name: string) {
      const rounds: Array<typeof PARTIAL.Type> = []
      while (rounds.length < 60 && !rounds.some((each) => each.whole > 0)) {
        const mark = `${name}${rounds.length}`
        const said = yield* cell(server, asker, printed(mark, meanwhileCode), mark)
        rounds.push(Option.getOrElse(Option.flatMap(said, Schema.decodeUnknownOption(PARTIAL)), () => ({ partial: 0, whole: 0, leaked: 1, kept: 0 })))
      }
      // A whole answer says the index is built, so by now it is: one that came sooner should have said it was partial.
      const then = yield* indexState(server.home)
      const sum = (count: (each: typeof PARTIAL.Type) => number) => rounds.reduce((total, each) => total + count(each), 0)
      return { rounds, right: then.status === "done" && then.decided && sum((each) => each.leaked) === 0 && rounds.slice(-1).some((each) => each.whole > 0 && each.kept > 0) }
    })
    const meanwhile = yield* askedUntilWhole("MEANWHILE")
    const built = yield* until(indexState(server.home), isBuilt, 60_000)
    const plantedAfter = yield* plantedIn(server.home)
    const texts = yield* textsIn(server.home)
    const events = (yield* step("count", fs.readFileString(counted))).length
    // The same index as an earlier revision of this plugin's rule left it: only the name of the rule differs.
    yield* server.restart(yield* server.knobs, Effect.sync(() => renameRule(server.home)))
    const renamed = yield* askedUntilWhole("RENAMED")
    const rebuilt = yield* until(indexState(server.home), isBuilt, 60_000)
    const plantedLast = yield* plantedIn(server.home)
    return outcomeOf([
      [wrote && bare.held && plantedBefore.length === PLANTED.length, `an index no plugin decided holds the planted words (${plantedBefore.join(" ")}; built ${bare.held})`],
      [meanwhile.right, `with the mods, answers say they are partial until the index is built again, none finds a planted word, and a word beside one is found at the end (${stateJson(meanwhile.rounds)})`],
      [built.held && plantedAfter.length === 0, `built again, the index holds none of them (${plantedAfter.join(" ")}; ${stateJson(built.value)})`],
      [renamed.right && rebuilt.held && plantedLast.length === 0, `an index built under an earlier rule of this plugin is built again as well, and says so meanwhile (${stateJson(renamed.rounds)}; ${plantedLast.join(" ")}; ${stateJson(rebuilt.value)})`],
      [events > 0 && events <= texts * 1.2, `the host asks about each text once: ${events} times for ${texts} texts`],
    ])
  }),
}

const ProjectConfig = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
