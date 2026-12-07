// Recall on the built pair with session search on (the scratch server runs with sqlite_fts): a marker the root said
// before a forced compaction comes back verbatim from tools.sessions_read() with no arguments after it, naming its
// turn (<host>:ses_…/msg_…), and after any compaction the root is told, once, how to read the turns it lost: after
// its derived checkpoint (the orchestrator's default) by the checkpoint's own first line, with no memory note besides;
// after a summary (the checkpoint option naming summary, last, on a second root) by the memory plugin's note. A
// subagent asking for its sibling's session is refused and told to ask its orchestrator.
import { Database } from "bun:sqlite"
import { Array as Arr, Boolean as Bool, Effect, Option, Schema } from "effect"
import { cell, context, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"

const MARKER = "RECALL_MARKER_Q7"

/**
 * The memory plugin's note after a summary (mods/memory/recall.ts CHECKPOINT_NOTE, "[memory] " and the sentence that
 * sessions_read's own description also holds, so a request is searched for the note, never for the sentence alone).
 */
const NOTE = "[memory] Your own earlier turns, those before a compaction included, are one call away"
/** The note as a message of the session's context holds it: its text, from its first character (the scripted model's echo of it does not start there). */
const NOTE_MESSAGE = `"text":"${NOTE}`

/** The first line of a derived checkpoint (mods/log-view/checkpoint.ts): how the root reads the turns it replaced. */
const cursorLine = (root: string) =>
  `Checkpoint of ${root}: a view over this session's log, not a retelling; it does not hold the turns it replaced: sessions_read() with no arguments reads them, and each bracketed reference opens the turn its line came from.`

/** How many times `word` is in `text`. */
const count = (text: string, word: string) => text.split(word).length - 1

const IndexState = Schema.fromJsonString(Schema.Struct({ version: Schema.Number }))

/** The version of the scratch store's session search index (2 holds tool calls and shell turns); 0 when none reads. */
export const indexVersion = (home: string) =>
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
 * The verifier's case: one session of 30 shell turns holding the word, every third a .env read (short, so the fork
 * ranks the 10 of them first, and each holds a second word found nowhere else) and 20 plain ones. Searched by that
 * session (its own shell output is what it may see in full; another root sees a shell turn's summary):
 * "<in itself, three a page: calls hits distinct withheld> | <by default: its matches, withheld> <in family: the same>
 * | <the .env-only word answers byte for byte as a word found nowhere: by default, in itself>".
 */
const pagedStore = (server: Server) =>
  Effect.gen(function* () {
    const pageRoot = yield* session(server)
    for (let turn = 0; turn < 30; turn++) {
      const command = Bool.match(turn % 3 === 0, {
        onTrue: () => `printf 'APP=%s%s\\nKEY=%s%s\\n' pagedrop q envonly z > .env.p${turn} && cat .env.p${turn}`,
        onFalse: () => `printf '%s%s plain note ${turn}, a longer line of ordinary words that ranks below a short one\\n' pagedrop q`,
      })
      yield* server.post(`/api/session/${pageRoot}/shell`, { command })
      yield* until(context(server, pageRoot), (text) => count(text, '"type":"shell"') > turn && !text.includes('"status":"running"'), 30_000)
    }
    const id = quote(pageRoot)
    const pagesCode = [
      `(async () => { const word = "pagedrop" + "q"; const hits = []; let cursor; let calls = 0;`,
      `do { const r = await tools.sessions_search({ query: word, in: ${id}, limit: 3, ...(cursor ? { cursor } : {}) }); calls++; hits.push(...(r.results ?? []).flatMap((x) => x.matches.map((m) => m.messageID + (m.snippet.includes("APP=") ? "!" : "")))); cursor = r.cursor } while (cursor && calls < 20);`,
      `const mine = async (scope) => { const r = await tools.sessions_search({ query: word, ...(scope ? { in: scope } : {}) }); const row = (r.results ?? []).find((x) => x.sessionID === ${id}); return row ? row.matches.length + " " + row.matches.filter((m) => m.snippet.includes("APP=")).length : "0 0" };`,
      `const same = async (scope) => JSON.stringify(await tools.sessions_search({ query: "envonly" + "z", ...scope })) === JSON.stringify(await tools.sessions_search({ query: "absentword" + "z", ...scope }));`,
      `return [calls, hits.length, new Set(hits).size, hits.filter((h) => h.endsWith("!")).length].join(" ") + "|" + (await mine()) + " " + (await mine("family")) + "|" + (await same({})) + " " + (await same({ in: ${id} })) })()`,
    ].join(" ")
    return Option.getOrElse(yield* cell(server, pageRoot, printed("PAGES", pagesCode), "PAGES"), () => "none")
  })

/** A walk's "<calls> <sessions> <distinct>": two calls or more, three sessions or more, none twice. */
const walkedOnce = (walked: string) => {
  const [calls = 0, seen = 0, distinct = -1] = walked.split(" ").map(Number)
  return calls >= 2 && seen >= 3 && seen === distinct
}

/**
 * pagedStore's answer: no .env output ever and the .env-only word answered as a word found nowhere; on a version-2
 * index, the 20 plain hits in itself, each once, and the session found by default and in family with its 3 best
 * visible hits (on version 1, which holds no shell output, not found).
 */
const pagedRight = (paged: string, version: number) => {
  const [walk = "", found = "", same = ""] = paged.split("|")
  const [calls = 0, hits = 0, distinct = -1, withheld = -1] = walk.split(" ").map(Number)
  const shown = Bool.match(version >= 2, { onTrue: () => "3 0 3 0", onFalse: () => "0 0 0 0" })
  return withheld === 0 && same === "true true" && found === shown && (version < 2 || (calls >= 2 && hits === 20 && distinct === 20))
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
    // The prompt holds the word once; the model's reply makes it twice.
    const noted = yield* until(context(server, root), (text) => count(text, "NOTED_SAID") >= 2, 30_000)
    yield* server.post(`/api/session/${root}/compact`, {})
    const compacted = yield* until(context(server, root), (text) => text.includes('"type":"compaction"'), 60_000)
    const read = yield* cell(server, root, printed("READ", "tools.sessions_read({}).then((r) => JSON.stringify(r))"), "READ")
    // The root's compaction is derived: the next request after it (the read above) carries the checkpoint's own first
    // line, once, and no memory note; a note is a steer that does not wake the session, so it would reach the root with
    // that very turn.
    const next = yield* until(server.requests, (bodies) => bodies.some((body) => body.includes(cursorLine(root))), 30_000)
    const nextRequest = Option.getOrElse(Arr.findFirst(next.value, (body) => body.includes(cursorLine(root))), () => "")
    const derivedNotes = count(yield* context(server, root), NOTE_MESSAGE)
    const derivedSeen = `next request seen: ${next.held}, the line in it: ${count(nextRequest, cursorLine(root))}, notes in it: ${count(nextRequest, NOTE)}, notes in the context: ${derivedNotes}`
    const toldDerived = next.held && count(nextRequest, cursorLine(root)) === 1 && count(nextRequest, NOTE) === 0 && derivedNotes === 0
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
    // The asker's cell has printed once the context holds PEEK=ERR or PEEK=READ (its prompt holds "PEEK=" too).
    const peek = yield* until(context(server, askerID), (text) => /PEEK=(?:ERR|READ)/.test(plain(text)), 60_000)
    // A .env read in a shell turn: read withholds its output, and search never shows it nor finds the turn by it. The
    // words are joined only in the output, so no command or cell holds them whole. A plain shell turn is the control:
    // a version-2 index (tool calls and shell turns) finds its output; a version-1 index holds no shell output.
    const shellRoot = yield* session(server)
    const shells = ["printf 'APP_NAME=%s%s\\n' liveenv wordq > .env.scn && printf '%s%s\\n' liveplain wordq > plain.txt && echo WROTE_FILES", "cat .env.scn", "cat plain.txt"]
    yield* server.post(`/api/session/${shellRoot}/shell`, { command: shells[0] ?? "" })
    yield* until(context(server, shellRoot), (text) => count(text, "WROTE_FILES") >= 2, 30_000)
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

    // The other kind, last, as it restarts the server: the checkpoint option naming summary, a second root compacts with
    // the model's summary, and the memory plugin's note reaches it with its next turn, once.
    yield* server.restart({ ...(yield* server.knobs), checkpoint: { orchestrator: "summary" } })
    const summarised = yield* session(server)
    yield* prompt(server, summarised, "Keep going.\nverify: say SUMMED_SAID")
    yield* until(context(server, summarised), (text) => count(text, "SUMMED_SAID") >= 2, 30_000)
    yield* server.post(`/api/session/${summarised}/compact`, {})
    const summaryCompacted = yield* until(context(server, summarised), (text) => text.includes('"type":"compaction"'), 60_000)
    yield* cell(server, summarised, printed("AFTER", "Promise.resolve(1)"), "AFTER")
    const noted2 = yield* until(Effect.map(context(server, summarised), plain), (text) => text.includes(NOTE), 30_000)
    const summaryNotes = count(yield* context(server, summarised), NOTE_MESSAGE)
    const summarySeen = `compacted: ${summaryCompacted.held}, noted: ${noted2.held}, notes: ${summaryNotes}, a derived line: ${noted2.value.includes(cursorLine(summarised))}`
    const toldSummary = summaryCompacted.held && noted2.held && summaryNotes === 1 && !noted2.value.includes(cursorLine(summarised))

    const peeked = Option.getOrElse(Option.fromNullishOr(/PEEK=((?:ERR|READ)[^"\\]*)/.exec(plain(peek.value))?.[1]), () => "none")
    return outcomeOf([
      [noted.held, "the root said the marker and the model answered"],
      [
        compacted.held && toldDerived && toldSummary,
        `after each kind of compaction the root was told once how to read the turns it lost: derived, by the checkpoint's first line and no memory note (${derivedSeen}); a summary, by the memory note (${summarySeen})`,
      ],
      [ref.test(answer), `sessions_read() after it returned the marker's turn verbatim with its reference (${answer.slice(0, 300)})`],
      [siblingID.startsWith("ses_") && askerID.startsWith("ses_"), `two subagents started (${siblingID}, ${askerID})`],
      [!envSearch.includes("liveenvwordq") && !envSearch.includes(".env.scn"), `a search for a word only in a .env read's output finds nothing of it (${envSearch.slice(0, 200)})`],
      [Bool.match(version >= 2, { onTrue: () => plainSearch.includes("liveplainwordq"), onFalse: () => !plainSearch.includes("liveplainwordq") }), `the plain shell output is found exactly when the index holds shell turns (index version ${version}: ${plainSearch.slice(0, 200)})`],
      [shellRead.includes("[withheld:") && !shellRead.includes("liveenvwordq") && shellRead.includes("liveplainwordq"), `a read withholds the .env output and shows the plain one (${shellRead.slice(0, 200)})`],
      [walkedOnce(walked), `a search walked two sessions a page through its cursors gives each matching session once (${walked}: calls, sessions, distinct)`],
      [pagedRight(paged, version), `the verifier's case, one session of 30 hits with every third withheld and ranking first: no .env output, the .env-only word answers as a word found nowhere, and on a version-2 index its 20 visible hits once each in itself and its 3 best visible by default and in family (${paged}: in itself calls hits distinct withheld | by default and in family: matches withheld | same bytes by default, in itself)`],
      [peeked.startsWith("ERR") && peeked.includes("outside your own session") && peeked.includes("orchestrator"), `a subagent asking for its sibling's session is refused (${peeked.slice(0, 200)})`],
    ])
  }),
}
