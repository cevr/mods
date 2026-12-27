// Law (B) of recall: a search pages past what it withholds, and a word found only in withheld output is a word found
// nowhere. The search runs over a stand-in host (sqlite/fork-double.ts), for both ways a fork matches. Stores are
// generated over sessions x turns x where the withheld hits sit (newest first, every third, all, at random), with
// random scopes. Walking a search's own pages, cursor after cursor, with random page sizes: the sessions answered are
// exactly those in scope with a visible hit, each once and with up to 3 of its visible hits; no withheld hit ever
// shows; searching one session reaches each of its visible hits once; and when no visible hit exists the answer is byte
// for byte the answer for a word found nowhere, also past the bound of a call's work.
import { describe } from "bun:test"
import { Array as Arr, Boolean as Bool, Effect, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import * as Recall from "@dotfiles/opencode-memory/recall"
import * as Pages from "@dotfiles/opencode-memory/recall-pages"
import * as Visible from "@dotfiles/opencode-memory/recall-visible"
import * as Double from "@dotfiles/opencode-memory/sqlite/fork-double"
import * as Match from "@dotfiles/opencode-memory/sqlite/match"
import { below, generator } from "../../sim/runtime.ts"

const WORD = "pagedropq"
const HOST = "mac"
const FORKS: ReadonlyArray<Recall.Matching> = ["any", "every"]

interface Stored {
  readonly sessionID: string
  /** In the caller's scope. */
  readonly scoped: boolean
  /** Its turns, oldest first, each holding the word: whether a read withholds it. */
  readonly withheld: ReadonlyArray<boolean>
}

const messageOf = (session: Stored, index: number) => `msg_${session.sessionID}_${String(index).padStart(3, "0")}`

/** A host whose turns are shell turns that print the word, from a .env file or a plain one. */
const hostOf = (fork: Recall.Matching, store: ReadonlyArray<Stored>) =>
  Double.make(
    fork,
    store.map((session, at) => ({
      sessionID: session.sessionID,
      title: "",
      at: 0,
      turns: session.withheld.map((withheld, index): Double.DoubleTurn => ({
        messageID: messageOf(session, index),
        type: "shell",
        at: (at * 200 + index + 1) * 60_000,
        ...Bool.match(withheld, { onTrue: () => ({ command: "cat .env", output: `APP_NAME=${WORD}` }), onFalse: () => ({ command: "cat notes.txt", output: `${WORD} noted` }) }),
      })),
    })),
  )
type Host = ReturnType<typeof hostOf>

const PLAN_ALL = Recall.Plan.All()
const PLAN_ONE = (sessionID: string) => Recall.Plan.Session({ sessionID })

/** An answer's bytes as the tool sends them. */
const bytes = Schema.encodeSync(Schema.fromJsonString(Recall.SearchOutput))
const readOf = Schema.decodeUnknownEffect(Recall.ForkRead)

/** One call of sessions_search over the stand-in, as the wiring makes it (cmd/memory/recall.ts searchPages). */
const call = (fork: Host, store: ReadonlyArray<Stored>, plan: Recall.Plan, limit: number, from = 0, query = WORD) =>
  Effect.gen(function* () {
    const scoped = new Set(store.flatMap((session) => Arr.filter([session.sessionID], () => session.scoped)))
    const host: Pages.Host<unknown> = {
      search: (input) => Effect.suspend(() => Effect.fromResult(Recall.readSearch(Option.some(query), fork.search({ ...input, query: input.query ?? "" })))),
      read: (sessionID, messageID) =>
        Effect.flatMap(Effect.sync(() => fork.read({ sessionID, messageID, full: true })), (read) =>
          Effect.transposeOption(Option.map(read, (output) => Effect.map(readOf(output), (answer) => Visible.turn(Arr.getUnsafe(answer.messages, 0), true)))),
        ),
      keep: () => Effect.succeed((sessionID) => scoped.has(sessionID)),
    }
    const matcher = yield* Match.make
    return yield* Pages.search(host, matcher, { host: HOST, plan, input: Recall.forkSearchInput(plan, { query }), query, from, size: Recall.pageSize(plan, Option.some(limit)) })
  }).pipe(Effect.scoped, Effect.orDie)

/** Every answer of a walk from the start, cursor after cursor, each page of a random size. */
const walkAll = Effect.fn("RecallPages.walkAll")(function* (fork: Host, store: ReadonlyArray<Stored>, plan: Recall.Plan, size: () => number) {
  const answers: Array<Recall.SearchOutput> = []
  let from = Option.some(0)
  while (Option.isSome(from)) {
    const answer = yield* call(fork, store, plan, size(), from.value)
    answers.push(answer)
    if (answers.length > 500) return yield* Effect.die("the walk did not end")
    from = Option.flatMap(Option.fromUndefinedOr(answer.cursor), Pages.parseCursor)
  }
  return answers
})

const PLACES: Arr.NonEmptyReadonlyArray<"newest" | "third" | "all" | "random"> = ["newest", "third", "all", "random"]

const generate = (seed: string) => {
  const random = generator(seed)
  const int = (limit: number) => below(random, limit)
  const place = Arr.getUnsafe(PLACES, int(PLACES.length))
  const share = int(100)
  /** Which of a session's turns are withheld: the newest few, every third, all, or each at random. */
  const placed = (count: number): ReadonlyArray<boolean> => {
    const first = int(count + 1)
    return Arr.makeBy(count, (turn) => ({ newest: turn >= count - first, third: turn % 3 === 0, all: true, random: int(100) < share })[place])
  }
  const inScope = Arr.getUnsafe([100, 70, 30], int(3))
  const store = (sessions: number, turns: number): ReadonlyArray<Stored> =>
    Arr.makeBy(1 + int(sessions), (index) => ({ sessionID: `ses_${String(index).padStart(4, "0")}`, scoped: int(100) < inScope, withheld: placed(1 + int(turns)) }))
  return { store, int }
}

const rowsIn = (answers: ReadonlyArray<Recall.SearchOutput>) => answers.flatMap((answer) => answer.results ?? [])
const shown = (answers: ReadonlyArray<Recall.SearchOutput>) => rowsIn(answers).flatMap((row) => row.matches.map((match) => match.messageID ?? ""))
const visibleHits = (session: Stored) => session.withheld.flatMap((withheld, index) => Arr.filter([messageOf(session, index)], () => !withheld))

/** The answer for a word found nowhere. */
const nowhere = (fork: Host, store: ReadonlyArray<Stored>, plan: Recall.Plan, limit: number) => Effect.map(call(fork, store, plan, limit, 0, "absentwordq"), (answer) => bytes(answer))

describe("a search's pages", () => {
  it.effect("answer the sessions in scope with a visible hit, each once with up to 3 visible hits, and no withheld hit", () =>
    Effect.gen(function* () {
      for (const fork of FORKS)
        for (let seed = 1; seed <= 80; seed++) {
          const made = generate(`pages:${seed}`)
          const store = made.store(24, 9)
          const host = hostOf(fork, store)
          const answers = yield* walkAll(host, store, PLAN_ALL, () => 1 + made.int(20))
          const rows = rowsIn(answers)
          const wanted = new Map(store.flatMap((session) => Arr.filter([[session.sessionID, visibleHits(session)] as const], ([, visible]) => session.scoped && visible.length > 0)))
          expect(rows.map((row) => row.sessionID).toSorted()).toEqual([...wanted.keys()].toSorted())
          for (const row of rows) {
            const visible = wanted.get(row.sessionID) ?? []
            expect(row.matches.length).toBe(Math.min(Pages.SHARE, visible.length))
            expect(new Set(row.matches.map((match) => match.messageID)).size).toBe(row.matches.length)
            for (const match of row.matches) expect(visible).toContain(match.messageID ?? "")
          }
          expect(answers.slice(0, -1).every((answer) => (answer.results ?? []).length > 0)).toBe(true)
          if (wanted.size === 0) expect(bytes(yield* call(host, store, PLAN_ALL, 5))).toBe(yield* nowhere(host, store, PLAN_ALL, 5))
          host.close()
        }
    }),
  )

  it.effect("searching one session alone reaches each of its visible hits once, past every withheld one", () =>
    Effect.gen(function* () {
      for (const fork of FORKS)
        for (let seed = 1; seed <= 40; seed++) {
          const made = generate(`alone:${seed}`)
          const store = made.store(1, 90).map((session) => ({ ...session, scoped: true }))
          const session = Arr.getUnsafe(store, 0)
          const host = hostOf(fork, store)
          const plan = PLAN_ONE(session.sessionID)
          const answers = yield* walkAll(host, store, plan, () => 1 + made.int(20))
          expect(shown(answers).toSorted()).toEqual(visibleHits(session).toSorted())
          if (visibleHits(session).length === 0) expect(bytes(Arr.getUnsafe(answers, 0))).toBe(yield* nowhere(host, store, plan, 3))
          host.close()
        }
    }),
  )

  it.effect("takes the newest matches first, a group at a time, however many there are", () =>
    Effect.gen(function* () {
      for (const fork of FORKS) {
        const store = Arr.makeBy(Pages.GROUP * 2 + 9, (index): Stored => ({ sessionID: `ses_${String(index).padStart(4, "0")}`, scoped: true, withheld: [index % 5 === 0] }))
        const host = hostOf(fork, store)
        const seen = rowsIn(yield* walkAll(host, store, PLAN_ALL, () => 7)).map((row) => row.sessionID)
        const wanted = store.flatMap((session) => Arr.filter([session.sessionID], () => visibleHits(session).length > 0)).toReversed()
        for (const start of [0, Pages.GROUP]) expect(seen.slice(start, start + Pages.GROUP).toSorted()).toEqual(wanted.slice(start, start + Pages.GROUP).toSorted())
        expect(seen.length).toBe(wanted.length)
        host.close()
      }
    }),
  )

  it.effect("stop at the bound of a call's work, where a word found only in withheld output still answers as one found nowhere", () =>
    Effect.gen(function* () {
      for (const fork of FORKS) {
        const wide = Arr.makeBy(Pages.MAX_CALLS + 50, (index): Stored => ({ sessionID: `ses_${String(index).padStart(4, "0")}`, scoped: true, withheld: [true] }))
        const deep = Arr.makeBy(4, (index): Stored => ({ sessionID: `ses_${String(index).padStart(4, "0")}`, scoped: true, withheld: Arr.makeBy(400, () => true) }))
        for (const [store, plan] of [[wide, PLAN_ALL], [deep, PLAN_ALL], [deep, PLAN_ONE("ses_0000")]] as const) {
          const host = hostOf(fork, store)
          const answer = bytes(yield* call(host, store, plan, 5))
          expect(host.cost.searches + host.cost.reads).toBeLessThanOrEqual(Pages.MAX_CALLS)
          expect(answer).toBe(yield* nowhere(host, store, plan, 5))
          host.close()
        }
      }
    }),
  )

  it.effect("takes back only a cursor an answer gave", () =>
    Effect.sync(() => {
      expect(Pages.parseCursor("12")).toEqual(Option.some(12))
      for (const text of ["", "0", "-1", "1.5", "0.2", "x", "9999999999"]) expect(Pages.parseCursor(text)).toEqual(Option.none())
    }),
  )
})
