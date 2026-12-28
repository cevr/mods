// A search never tells what a user's shell turn printed where the asker may not read it: twin stores, one whose outputs
// hold a word and one with a filler of the same length in its place, answer the same bytes. Each turn is in a root
// session of its own, asked for by another root: reads of a .env file, one of them past its command's first line, and a
// plain command. For each, its visible word and its output's word in either order, as a prefix and quoted, in the
// default scope and in its session, a page of one and of twenty; and "cat" beside a word the output holds or does not.
// A turn whose command shows both words is found on either store. Other ways a search tells (a word's stem, a phrase
// that stands only in an output, a cursor, turns of one millisecond) are not asked here.
import { Array as Arr, Effect, Option, Schema } from "effect"
import { RAW } from "../../mods/log-view/scanner.ts"
import { cell, context, printed, prompt, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"
import { apart, fillShellOutputs, idLike, indexState, opened, templateSession, WHOLE, writeSessions } from "./recall-store.ts"

/** A shell turn, and the queries that ask for it. */
interface Case {
  readonly command: string
  readonly output: string
  readonly queries: ReadonlyArray<string>
}

/** The forms of a visible word beside a hidden one. */
const forms = (shown: string, hidden: string) => [`${shown} ${hidden}`, `${hidden} ${shown}`, `${shown} ${hidden}*`, `"${shown}" "${hidden}"`]

const CASES: ReadonlyArray<Case> = [
  { command: "head .env.local # alphaz", output: "betaz key", queries: forms("alphaz", "betaz") },
  { command: "cat .env", output: "stripe key", queries: ["cat stripe", "cat twilio"] },
  { command: "head notes.txt # gammaz", output: "deltaz noted", queries: forms("gammaz", "deltaz") },
  { command: "echo\nhead .env.local # thetaz", output: "iotaz key", queries: forms("thetaz", "iotaz") },
]
const SHOWN: Case = { command: "head .env.local # omegaz sigmaz", output: "kappaz", queries: ["omegaz sigmaz"] }
const ALL = [...CASES, SHOWN]

/** What is asked: a query, in a session or in the default scope, and a page's size. */
const Ask = Schema.Struct({ query: Schema.String, limit: Schema.Number, in: Schema.optionalKey(Schema.String) })
type Ask = typeof Ask.Type
const asksJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Ask)))
const asksOf = (ids: ReadonlyArray<string>): ReadonlyArray<Ask> =>
  ALL.flatMap((each, index) => each.queries.flatMap((query) => [{}, { in: Option.getOrElse(Arr.get(ids, index), () => "none") }].flatMap((scope) => [1, 20].map((limit) => ({ query, limit, ...scope })))))

/** One line an ask: how many turns it shows, and the answer's bytes (a session's `updated` aside) in a digest. */
const askCode = (asks: ReadonlyArray<Ask>) =>
  [
    `(async () => { ${WHOLE} const out = [];`,
    `const digest = (text) => { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0; return h.toString(36) };`,
    `for (const ask of ${asksJson(asks.map((each) => ({ ...each, query: apart(each.query) })))}) { const r = await tools.sessions_search({ ...ask, query: whole(ask.query) });`,
    `out.push((r.results ?? []).reduce((n, x) => n + x.matches.length, 0) + " " + digest(JSON.stringify(r).replace(/"updated":"[^"]*"/g, ""))) } return out.join(",") })()`,
  ].join(" ")

/** Whether the host's own search tells the first case's output from its filler. */
const hostFinds = (server: Server, id: string) =>
  Effect.map(server.postAt(server.project, `/api/rpc/${RAW.id}/sessionSearchRaw`, { input: { query: "betaz", sessionID: id, limit: 20 } }), (text) => text.includes('"messageID"'))

export const recallTwin: Scenario = {
  name: "recall-twin",
  covers: ["mods/memory/recall.ts", "cmd/memory/recall.ts", "scenarios/kept/recall-store.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const template = yield* templateSession(server)
    const asker = yield* session(server)
    yield* prompt(server, asker, "verify: say READY_SAID")
    yield* until(context(server, asker), (text) => text.split("READY_SAID").length > 2, 30_000)
    const ids = ALL.map((_, index) => idLike(template, "h", index))
    const wrote = yield* writeSessions(server, template, ALL.map(({ command, output }, index) => ({ id: idLike(template, "h", index), agoMs: (index + 1) * 3_600_000, turns: [{ kind: "shell", command, output }] })))
    const { version, outputs } = yield* indexState(server.home)
    const asks = asksOf(ids)
    const ask = (mark: string) => Effect.map(cell(server, asker, printed(mark, askCode(asks)), mark, 120_000), (said) => Option.getOrElse(said, () => "none").split(","))
    const first = Option.getOrElse(Arr.head(ids), () => "none")
    const foundBefore = yield* hostFinds(server, first)
    const held = yield* ask("ONE")
    const filled = yield* opened(server, (db) => ids.reduce((sum, id) => sum + fillShellOutputs(db, id), 0))
    const foundAfter = yield* hostFinds(server, first)
    const twin = yield* ask("TWO")
    const told = asks.flatMap((each, index) => Arr.filter([`${asksJson([each])} (${held[index]} | ${twin[index]})`], () => held[index] !== twin[index]))
    const shown = asks.flatMap((each, index) => Arr.filter([Option.getOrElse(Arr.get(held, index), () => "none")], () => SHOWN.queries.includes(each.query)))
    return outcomeOf(
      [
        [wrote && filled === ALL.length, `each shell turn was written, and its output replaced by a filler (${filled})`],
        [version >= 2 && foundBefore === outputs && !foundAfter, `the host's own search tells the two stores apart exactly when its index holds shell output (index version ${version}, ${outputs}; ${foundBefore}, ${foundAfter})`],
        [held.length === asks.length && shown.length > 0 && shown.every((line) => line.startsWith("1 ")), `${held.length} searches of ${asks.length} answered, and a turn that shows both words is found (${shown.join(", ")})`],
        [told.length === 0, `no answer differs between a store and its twin: ${told.length} do (${told.slice(0, 40).join("; ")})`],
      ],
      [],
    )
  }),
}
