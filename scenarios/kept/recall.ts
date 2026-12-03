// Recall on the built pair with session search on (the scratch server runs with sqlite_fts): a marker the root said
// before a forced compaction comes back verbatim from tools.sessions_read() with no arguments after it, naming its
// turn (<host>:ses_…/msg_…), and the root is told after the compaction that its earlier turns are one call away; a
// subagent asking for its sibling's session is refused and told to ask its orchestrator.
import { Database } from "bun:sqlite"
import { Boolean as Bool, Effect, Option, Schema } from "effect"
import { cell, context, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"

const MARKER = "RECALL_MARKER_Q7"

/** How many times `word` is in `text`. */
const count = (text: string, word: string) => text.split(word).length - 1

const IndexState = Schema.fromJsonString(Schema.Struct({ version: Schema.Number }))

/** The version of the scratch store's session search index (2 holds tool calls and shell turns); 0 when none reads. */
const indexVersion = (home: string) =>
  Effect.sync(() => {
    const db = new Database(`${home}/.local/share/opencode/opencode.db`, { readonly: true })
    const row = db.query("SELECT value FROM kv WHERE key = 'session.search'").get()
    db.close()
    return row
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ value: IndexState }))),
    Effect.map((row) => row.value.version),
    Effect.orElseSucceed(() => 0),
  )

/**
 * The verifier's store, at the scale where withheld hits fill the fork's first page: one session of 30 shell turns
 * holding the word, the first 25 .env reads (short, so the fork ranks them first) and 5 plain ones. Searched by that
 * session in itself alone, three a page, cursor after cursor: "<calls> <hits> <distinct> <withheld shown>".
 */
const pagedStore = (server: Server) =>
  Effect.gen(function* () {
    const pageRoot = yield* session(server)
    for (let turn = 0; turn < 30; turn++) {
      const command = Bool.match(turn < 25, { onTrue: () => `printf 'APP=%s%s\\n' pagedrop q > .env.p${turn} && cat .env.p${turn}`, onFalse: () => `printf '%s%s plain note ${turn}\\n' pagedrop q` })
      yield* server.post(`/api/session/${pageRoot}/shell`, { command })
      yield* until(context(server, pageRoot), (text) => count(text, '"type":"shell"') > turn && !text.includes('"status":"running"'), 30_000)
    }
    const pagesCode = `(async () => { const hits = []; let cursor; let calls = 0; do { const r = await tools.sessions_search({ query: "pagedrop" + "q", in: ${quote(pageRoot)}, limit: 3, ...(cursor ? { cursor } : {}) }); calls++; hits.push(...(r.results ?? []).flatMap((x) => x.matches.map((m) => m.messageID + (m.snippet.includes("APP=") ? "!" : "")))); cursor = r.cursor } while (cursor && calls < 20); return calls + " " + hits.length + " " + new Set(hits).size + " " + hits.filter((h) => h.endsWith("!")).length })()`
    // From that session itself: its own shell output is what it may see in full (another root sees a shell turn's summary).
    return Option.getOrElse(yield* cell(server, pageRoot, printed("PAGES", pagesCode), "PAGES"), () => "none")
  })

/** A walk's "<calls> <sessions> <distinct>": two calls or more, three sessions or more, none twice. */
const walkedOnce = (walked: string) => {
  const [calls = 0, seen = 0, distinct = -1] = walked.split(" ").map(Number)
  return calls >= 2 && seen >= 3 && seen === distinct
}

/** pagedStore's answer: no .env output ever; on a version-2 index, the 5 plain hits, each once, over two calls or more. */
const pagedRight = (paged: string, version: number) => {
  const [calls = 0, hits = 0, distinct = -1, withheld = -1] = paged.split(" ").map(Number)
  return withheld === 0 && (version < 2 || (calls >= 2 && hits === 5 && distinct === 5))
}

export const recall: Scenario = {
  name: "recall",
  covers: ["mods/memory/", "cmd/memory/", "decider/redact.ts", "scripts/agents.ts", "mods/orchestrate/agents.json"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const root = yield* session(server)
    yield* prompt(server, root, `The word to keep is ${MARKER}.\nverify: say NOTED_SAID`)
    const noted = yield* until(context(server, root), (text) => text.includes("NOTED_SAID"), 30_000)
    yield* server.post(`/api/session/${root}/compact`, {})
    const compacted = yield* until(context(server, root), (text) => text.includes('"type":"compaction"'), 60_000)
    const read = yield* cell(server, root, printed("READ", "tools.sessions_read({}).then((r) => JSON.stringify(r))"), "READ")
    // The note is a steer that does not wake the session: it reaches the root with its next turn, the read above.
    const told = plain(yield* context(server, root)).includes("one call away")
    const answer = Option.getOrElse(read, () => "")
    const ref = new RegExp(`"ref":"[^":/]+:${root}/msg_[A-Za-z0-9]+","messageID":"msg_[A-Za-z0-9]+","type":"user"[^}]*${MARKER}`)

    // One cell starts both subagents (the sibling, then the asker told the sibling's id), so the root takes one turn.
    const peekCode = `"let r; try { r = await (tools.sessions_read({ sessionID: \\"" + s.sessionID + "\\" }).then((r) => \\"READ \\" + JSON.stringify(r))) } catch (e) { r = \\"ERR \\" + (e?.message ?? e) }; console.log(\\"PEEK=\\" + r)"`
    const both = [
      `const s = await tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Sibling", prompt: "verify: say SIBLING_DONE" })`,
      `const task = "verify: call kernel " + JSON.stringify({ code: ${peekCode} }) + "\\nverify: say PEEK_SAID"`,
      `const a = await tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Asker", prompt: task })`,
      `return s.sessionID + " " + a.sessionID`,
    ].join("; ")
    const started = yield* cell(server, root, printed("KIDS", `(async () => { ${both} })()`), "KIDS")
    const [siblingID = "", askerID = ""] = Option.getOrElse(started, () => "").split(" ")
    const peek = yield* until(context(server, askerID), (text) => text.includes("PEEK="), 60_000)
    // A .env read in a shell turn: read withholds its output, and search never shows it nor finds the turn by it. The
    // words are joined only in the output, so no command or cell holds them whole. A plain shell turn is the control:
    // a version-2 index (tool calls and shell turns) finds its output; a version-1 index holds no shell output.
    const shellRoot = yield* session(server)
    const shells = ["printf 'APP_NAME=%s%s\\n' liveenv wordq > .env.scn && printf '%s%s\\n' liveplain wordq > plain.txt && echo WROTE_FILES", "cat .env.scn", "cat plain.txt"]
    yield* server.post(`/api/session/${shellRoot}/shell`, { command: shells[0] ?? "" })
    yield* until(context(server, shellRoot), (text) => text.includes("WROTE_FILES"), 30_000)
    yield* server.post(`/api/session/${shellRoot}/shell`, { command: shells[1] ?? "" })
    yield* until(context(server, shellRoot), (text) => text.includes("cat .env.scn"), 30_000)
    yield* server.post(`/api/session/${shellRoot}/shell`, { command: shells[2] ?? "" })
    yield* until(context(server, shellRoot), (text) => text.includes("liveplainwordq"), 30_000)
    const searchOf = (mark: string, first: string) => Effect.map(cell(server, shellRoot, printed(mark, `tools.sessions_search({ query: "${first}" + "wordq" }).then((r) => JSON.stringify(r))`), mark), (said) => Option.getOrElse(said, () => "none"))
    const envSearch = yield* searchOf("ENVSEARCH", "liveenv")
    const plainSearch = yield* searchOf("PLAINSEARCH", "liveplain")
    const version = yield* indexVersion(server.home)
    // Paging: a search two sessions a page, walked cursor after cursor, gives each matching session once.
    const walkCode = "(async () => { const seen = []; let cursor; let calls = 0; do { const r = await tools.sessions_search({ query: \"verify\", limit: 2, ...(cursor ? { cursor } : {}) }); calls++; seen.push(...(r.results ?? []).map((x) => x.sessionID)); cursor = r.cursor } while (cursor && calls < 20); return calls + \" \" + seen.length + \" \" + new Set(seen).size })()"
    const walked = Option.getOrElse(yield* cell(server, shellRoot, printed("WALK", walkCode), "WALK"), () => "none")
    const paged = yield* pagedStore(server)
    const shellRead = Option.getOrElse(yield* cell(server, shellRoot, printed("SHELLREAD", "tools.sessions_read({ full: true, limit: 20 }).then((r) => JSON.stringify(r))"), "SHELLREAD"), () => "none")

    const peeked = Option.getOrElse(Option.fromNullishOr(/PEEK=((?:ERR|READ)[^"\\]*)/.exec(plain(peek.value))?.[1]), () => "none")
    return outcomeOf([
      [noted.held, "the root said the marker and the model answered"],
      [compacted.held && told, "a forced compaction ran and the root was told its earlier turns are one call away"],
      [ref.test(answer), `sessions_read() after it returned the marker's turn verbatim with its reference (${answer.slice(0, 300)})`],
      [siblingID.startsWith("ses_") && askerID.startsWith("ses_"), `two subagents started (${siblingID}, ${askerID})`],
      [!envSearch.includes("liveenvwordq") && !envSearch.includes(".env.scn"), `a search for a word only in a .env read's output finds nothing of it (${envSearch.slice(0, 200)})`],
      [Bool.match(version >= 2, { onTrue: () => plainSearch.includes("liveplainwordq"), onFalse: () => !plainSearch.includes("liveplainwordq") }), `the plain shell output is found exactly when the index holds shell turns (index version ${version}: ${plainSearch.slice(0, 200)})`],
      [shellRead.includes("[withheld:") && !shellRead.includes("liveenvwordq") && shellRead.includes("liveplainwordq"), `a read withholds the .env output and shows the plain one (${shellRead.slice(0, 200)})`],
      [walkedOnce(walked), `a search walked two sessions a page through its cursors gives each matching session once (${walked}: calls, sessions, distinct)`],
      [pagedRight(paged, version), `one session's 30 hits, the first 25 withheld, searched three a page: on a version-2 index the 5 plain hits, each once, and no .env output (${paged}: calls, hits, distinct, withheld shown)`],
      [peeked.startsWith("ERR") && peeked.includes("outside your own session") && peeked.includes("orchestrator"), `a subagent asking for its sibling's session is refused (${peeked.slice(0, 200)})`],
    ])
  }),
}
