// The twin law of recall: nothing sessions_search answers depends on withheld text. A store and its twin differ only
// in what a read withholds (a .env read's output, an auth or pool tool's call): the twin holds a filler of the same
// length with none of the query's words. The plugin's own tool runs over a stand-in host for each fork
// (sqlite/fork-double.ts: a real full-text index over everything, withheld text included), and for every query form,
// scope, page size and caller, the pages of a search followed to the end are the same bytes on both. The other half: on
// a store with nothing withheld the tool finds exactly what the host does, so it reads a query as that host reads it.
import { describe } from "bun:test"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Array as Arr, Boolean as Bool, Effect, Match, Option, Predicate, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import type { Matching } from "@dotfiles/opencode-memory/recall"
import * as Double from "@dotfiles/opencode-memory/sqlite/fork-double"
import { below, generator } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"
import * as Recall from "./recall.ts"

const FORKS: ReadonlyArray<Matching> = ["any", "every"]
const DIRECTORY = "/scratch/twin"
const idOf = Schema.decodeUnknownSync(Session.ID)
const contextOf = (session: string): Tool.Context => ({
  sessionID: idOf(session),
  agent: Schema.decodeUnknownSync(Agent.ID)("worker"),
  messageID: Schema.decodeUnknownSync(SessionMessage.ID)("msg_1"),
  id: Schema.decodeUnknownSync(Tool.CallID)("call_1"),
  progress: () => Effect.void,
  tool: { call: (name) => Effect.fail(new Tool.Error({ message: "no nested call: " + name })) },
})

type Host = ReturnType<typeof Double.make>
const Answer = Schema.Struct({
  cursor: Schema.optional(Schema.String),
  results: Schema.optional(Schema.Array(Schema.Struct({ sessionID: Schema.String, matches: Schema.Array(Schema.Struct({ messageID: Schema.optional(Schema.String) })) }))),
})
const answerOf = Schema.decodeUnknownSync(Answer)
const bytesOf = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const ROOT = "ses_root"
const KID = "ses_kid"
const OTHER = "ses_other"
/** `count` sessions more, roots of the same project. */
const more = (count: number) => Arr.makeBy(count, (index) => `ses_more${String(index).padStart(3, "0")}`)

const SearchArgs = Schema.Struct({
  query: Schema.String,
  sessionID: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  subagents: Schema.optionalKey(Schema.Boolean),
  sort: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
  offset: Schema.optionalKey(Schema.Number),
})
const ReadArgs = Schema.Struct({
  sessionID: Schema.String,
  messageID: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
  full: Schema.optionalKey(Schema.Boolean),
})

/** The tool under test, once the plugin has registered it. */
interface Found {
  search: Option.Option<Tool.Info>
}

/** The plugin's sessions_search in a world of a root, its subagent, another root and `extra` roots, over whichever host `on` names. */
const open = Effect.fn("RecallTwin.open")(function* (extra = 0) {
  const world = World.make({ seed: 1, script: () => World.say("ok") })
  const state = { host: Double.make("any", []) }
  const tool: Found = { search: Option.none() }
  const search: Tool.Info<typeof SearchArgs, typeof Schema.Unknown> = {
    name: "search",
    description: "The host's search.",
    input: SearchArgs,
    output: Schema.Unknown,
    options: { namespace: Recall.FORK_NAMESPACE },
    execute: (input) => Effect.sync(() => ({ output: state.host.search(input) })),
  }
  const read: Tool.Info<typeof ReadArgs, typeof Schema.Unknown> = {
    name: "read",
    description: "The host's read.",
    input: ReadArgs,
    output: Schema.Unknown,
    options: { namespace: Recall.FORK_NAMESPACE },
    execute: (input) => Effect.suspend(() => Option.match(state.host.read(input), { onNone: () => Effect.fail(new Tool.Error({ message: "Message not found" })), onSome: (output) => Effect.succeed({ output }) })),
  }
  const plugin = Plugin.define({
    id: "dotfiles-opencode.recall-twin",
    effect: Effect.fn("RecallTwin.plugin")(function* (ctx) {
      yield* ctx.tool.transform((editor) => {
        editor.add(search)
        editor.add(read)
      })
      yield* Recall.register(ctx, idOf, "mac", () => Effect.succeedNone)
      yield* ctx.tool.transform((editor) => {
        tool.search = Arr.findFirst(editor.list(), (each) => each.name === "sessions_search")
      })
    }),
  })
  yield* world.load(plugin, { directory: DIRECTORY })
  yield* world.session(DIRECTORY, { id: ROOT })
  yield* world.session(DIRECTORY, { id: KID, parentID: ROOT })
  yield* world.session(DIRECTORY, { id: OTHER })
  for (const id of more(extra)) yield* world.session(DIRECTORY, { id })

  /** Every page of a search by `caller`, cursor after cursor. */
  const walk = Effect.fn("RecallTwin.walk")(function* (host: Host, caller: string, input: { readonly query: string; readonly in?: string; readonly limit?: number }) {
    state.host = host
    const pages: Array<unknown> = []
    let cursor = Option.some<{ readonly cursor?: string }>({})
    while (Option.isSome(cursor)) {
      const { output } = yield* Option.getOrThrow(tool.search).execute({ ...input, ...cursor.value }, contextOf(caller))
      pages.push(output)
      if (pages.length > 400) return yield* Effect.die("the walk did not end")
      cursor = Option.map(Option.fromUndefinedOr(answerOf(output).cursor), (next) => ({ cursor: next }))
    }
    return pages
  })
  return walk
})

// ── Stores ──

const WORDS: Arr.NonEmptyReadonlyArray<string> = ["pay", "payment", "payments", "stripe", "cat", "run", "running", "notes", "naïve", "straße", "alpha", "beta", "not", "or"]
const PAIRS: Arr.NonEmptyReadonlyArray<string> = [" ", " ", " ", "\n", ", ", "\n\n", "-"]
/** Calls whose output a read withholds; the second kind's input too. */
const HIDDEN: Arr.NonEmptyReadonlyArray<{ readonly name: string; readonly input: string }> = [
  { name: "shell", input: '{"command":"cat .env"}' },
  { name: "read", input: '{"filePath":"/home/x/.local/share/opencode/auth.json"}' },
  { name: "pool_status", input: "{}" },
]
const COMMANDS: Arr.NonEmptyReadonlyArray<string> = ["cat .env", "cat config/.env.local"]
const MINUTE = 60_000
const START = 1_800_000_000_000

/** `text` with every letter and digit replaced by one no query holds. */
const filler = (text: string): string => text.replace(/[\p{L}\p{N}]/gu, "q")

interface Pair {
  readonly store: ReadonlyArray<Double.DoubleSession>
  readonly twin: ReadonlyArray<Double.DoubleSession>
}

/** A generator of stores and queries; `withheld` is the share of turns and calls a read withholds. */
const generate = (seed: string, withheld: number) => {
  const random = generator(seed)
  const pick = <A>(from: Arr.NonEmptyReadonlyArray<A>): A => Option.getOrElse(Arr.get(from, below(random, from.length)), () => Arr.headNonEmpty(from))
  const hides = () => below(random, 1000) < withheld * 1000
  const words = (count: number) => Arr.makeBy(count, () => pick(WORDS) + pick(PAIRS)).join("").trim()
  const text = () => words(1 + below(random, 5))
  type Both<A> = readonly [A, A]
  const same = <A>(value: A): Both<A> => [value, value]

  const part = (): Both<Double.DoublePart> => {
    if (below(random, 2) === 0) return same(text())
    if (!hides()) return same({ name: pick(["grep", "kernel"]), input: `{"q":"${words(1 + below(random, 2)).replaceAll("\n", " ")}"}`, output: text() })
    const call = pick(HIDDEN)
    const output = text()
    return [{ ...call, output }, { ...call, output: filler(output) }]
  }
  const turn = (messageID: string): Both<Double.DoubleTurn> => {
    const at = START + below(random, 12) * MINUTE + below(random, 3) * 1000
    const kind = below(random, 10)
    if (kind < 2) return same({ messageID, at, type: "user", text: text() })
    if (kind < 3) return same({ messageID, at, type: "compaction", text: text() })
    if (kind < 6) {
      const output = text()
      if (!hides()) return same({ messageID, at, type: "shell", command: `cat ${pick(["notes.txt", "alpha.md"])}`, output })
      const command = pick(COMMANDS)
      return [{ messageID, at, type: "shell", command, output }, { messageID, at, type: "shell", command, output: filler(output) }]
    }
    const parts = Arr.makeBy(1 + below(random, 3), part)
    return [{ messageID, at, type: "assistant", parts: parts.map(([one]) => one) }, { messageID, at, type: "assistant", parts: parts.map(([, other]) => other) }]
  }
  const store = (sessions: ReadonlyArray<string>, most: number): Pair => {
    const made = sessions.map((sessionID, s) => {
      const turns = Arr.makeBy(below(random, most + 1), (index) => turn(`msg_${String(s).padStart(3, "0")}_${String(index).padStart(2, "0")}`))
      const session = { sessionID, title: pick(["", text(), "a session"]), at: START - below(random, 5) * MINUTE }
      return [{ ...session, turns: turns.map(([one]) => one) }, { ...session, turns: turns.map(([, other]) => other) }] as const
    })
    return { store: made.map(([one]) => one), twin: made.map(([, other]) => other) }
  }
  const query = (): string => {
    const [a, b, c] = [pick(WORDS), pick(WORDS), pick(WORDS)]
    return pick([a, a, `${a} ${b}`, `${a} ${b} ${c}`, `${a.slice(0, 3)}*`, `${a} ${b.slice(0, 2)}*`, `"${a}" "${b}"`, `"${a} ${b}"`, `"${a} ${b}"*`, `${a} NOT ${b}`, `${a} NOT "${b} ${c}"`, `${a} OR ${b}`, `${a} AND ${b}`, `(${a} OR ${b}) NOT ${c}`, `"${a}`, `NEAR(${a} ${b}, 2) OR "${c}"`, `${a}-${b}`, `"${a}" ^ ${b}`, "* !"])
  }
  return { store, query, pick, below: (limit: number) => below(random, limit) }
}

const SCOPES: Arr.NonEmptyReadonlyArray<{ readonly in?: string }> = [{}, { in: "family" }, { in: "project" }, { in: "all" }, { in: ROOT }, { in: OTHER }, { in: KID }]

describe("a search's answer", () => {
  for (const fork of FORKS) {
    it.effect(`is the same bytes on a store and its twin, page after page (a fork that matches ${fork} word)`, () =>
      Effect.gen(function* () {
        const walk = yield* open(6)
        let hits = 0
        for (let seed = 1; seed <= 60; seed++) {
          const made = generate(`twin:${seed}`, 0.6)
          const { store, twin } = made.store([ROOT, KID, OTHER, ...more(6)], 9)
          const [left, right] = [Double.make(fork, store), Double.make(fork, twin)]
          for (let asked = 0; asked < 12; asked++) {
            const caller = made.pick([ROOT, ROOT, KID, OTHER])
            const scope = Bool.match(caller === KID, { onTrue: () => ({ in: KID }), onFalse: () => made.pick(SCOPES) })
            const input = { query: made.query(), limit: 1 + made.below(6), ...scope }
            const pages = yield* walk(left, caller, input)
            hits += pages.length
            expect(bytesOf(pages), `seed ${seed}, ${caller} asks ${bytesOf(input)}`).toBe(bytesOf(yield* walk(right, caller, input)))
          }
          left.close()
          right.close()
        }
        expect(hits).toBeGreaterThan(700)
      }).pipe(Effect.scoped),
      120_000,
    )

    it.effect(`finds what the host finds, when nothing is withheld (a fork that matches ${fork} word)`, () =>
      Effect.gen(function* () {
        const walk = yield* open()
        let found = 0
        for (let seed = 1; seed <= 200; seed++) {
          const made = generate(`plain:${seed}`, 0)
          const { store } = made.store([ROOT], 25)
          const host = Double.make(fork, store)
          for (let asked = 0; asked < 12; asked++) {
            const query = made.query()
            const pages = yield* walk(host, ROOT, { query, in: ROOT, limit: 20 })
            const hits = pages.flatMap((page) => (answerOf(page).results ?? []).flatMap((row) => row.matches.map((match) => match.messageID ?? row.sessionID)))
            const wanted = [...host.matches(query)].toSorted()
            expect(hits.toSorted(), `seed ${seed}: ${query}`).toEqual(wanted)
            found += wanted.length
          }
          host.close()
        }
        expect(found).toBeGreaterThan(2000)
      }).pipe(Effect.scoped),
      120_000,
    )
  }
})

// ── The verifier's cases ──

const CASES: ReadonlyArray<{ readonly name: string; readonly query: string; readonly turn: Double.DoubleTurn }> = [
  { name: "a shell turn's withheld output", query: "cat stripe", turn: { messageID: "msg_a", at: START, type: "shell", command: "cat .env", output: "stripe key" } },
  { name: "a word's stem", query: "payment", turn: { messageID: "msg_a", at: START, type: "assistant", parts: ["pay now", { name: "shell", input: '{"command":"cat .env"}', output: "payment key" }] } },
  { name: "a quoted phrase", query: '"alpha beta"', turn: { messageID: "msg_a", at: START, type: "assistant", parts: ["alpha then beta", { name: "shell", input: '{"command":"cat .env"}', output: "alpha beta" }] } },
  { name: "a negated word", query: "cat NOT beta", turn: { messageID: "msg_a", at: START, type: "shell", command: "cat .env", output: "beta" } },
  { name: "a cursor", query: "strip*", turn: { messageID: "msg_a", at: START + 9 * MINUTE, type: "shell", command: "cat .env", output: "stripe" } },
]
const twinOf = (turn: Double.DoubleTurn): Double.DoubleTurn =>
  Match.value(turn).pipe(
    Match.when({ type: "shell" }, (each) => ({ ...each, output: filler(each.output) })),
    Match.when({ type: "assistant" }, (each) => ({ ...each, parts: each.parts.map((part) => Match.value(part).pipe(Match.when(Predicate.isString, (text) => text), Match.orElse((called) => ({ ...called, output: filler(called.output) })))) })),
    Match.orElse((each) => each),
  )

describe("a search does not tell what is in a withheld output", () => {
  for (const { name, query, turn } of CASES) {
    it.effect(`by ${name}`, () =>
      Effect.gen(function* () {
        const walk = yield* open()
        const others = Arr.makeBy(4, (index): Double.DoubleTurn => ({ messageID: `msg_b${index}`, at: START + index * MINUTE, type: "user", text: `stripe ${index}` }))
        const storeOf = (each: Double.DoubleTurn) => [{ sessionID: ROOT, title: "", at: START, turns: [each, ...others] }]
        for (const fork of FORKS)
          for (const [caller, scope] of [[ROOT, {}], [ROOT, { in: ROOT }], [OTHER, {}], [OTHER, { in: ROOT }]] as const)
            for (const limit of [1, 2, 4]) {
              const input = { query, limit, ...scope }
              const said = bytesOf(yield* walk(Double.make(fork, storeOf(turn)), caller, input))
              expect(said, `${fork}: ${caller} asks ${bytesOf(input)}`).toBe(bytesOf(yield* walk(Double.make(fork, storeOf(twinOf(turn))), caller, input)))
            }
      }).pipe(Effect.scoped),
    )
  }
})
