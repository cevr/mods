// Law (B) of recall: a search pages past what it withholds, and a word found only in withheld output is a word found
// nowhere. A stand-in fork keeps the fork's contract (memory-lesson/fork-search-paging.md and core's session-search
// tool): ranked sessions with at most 3 matches each, offset and limit, next while more exist; with a session id,
// that session's own ranked matches, paged the same way. Stores are generated over sessions x turns x where the
// withheld hits sit (ranking first, every third, all, at random), with random scopes; some sessions show no text (the
// fork counts them and leaves them out). Walking the search's own pages, cursor after cursor, with random page sizes:
// the sessions answered are exactly those in scope with a visible hit, each once and with its best visible hits; no
// withheld hit ever shows; searching one session reaches each of its visible hits once; and when no visible hit
// exists the answer is byte for byte the answer for a word found nowhere, also past every bound of a call's work.
import { describe } from "bun:test"
import { Array as Arr, Effect, Option, Ref, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import * as Recall from "@dotfiles/opencode-memory/recall"
import * as Pages from "@dotfiles/opencode-memory/recall-pages"

const random = (seed: number) => {
  const state = { value: seed }
  const next = () => {
    state.value = (state.value * 1103515245 + 12345) % 2147483648
    return state.value / 2147483648
  }
  return { next, int: (n: number) => Math.floor(next() * n) }
}

const WORD = "pagedropq"
const HOST = "mac"

interface Hit {
  readonly messageID: string
  readonly withheld: boolean
}

interface Stored {
  readonly sessionID: string
  /** In the caller's scope. */
  readonly scoped: boolean
  /** Its hits, best first. */
  readonly hits: ReadonlyArray<Hit>
  /** Every hit's text is gone: the fork counts the session and leaves it out of its results. */
  readonly blank: boolean
}

/** A turn as the fork's read gives it: a shell turn whose output holds the word, from a .env file or a plain one. */
const turnOf = (hit: Hit): Recall.ForkMessage => ({
  messageID: hit.messageID,
  type: "shell",
  time: "t",
  text: Option.match(Option.liftPredicate(hit, (each) => each.withheld), { onSome: () => `$ cat .env\nAPP_NAME=${WORD}`, onNone: () => `$ cat notes.txt\n${WORD} noted` }),
})

const resultOf = (session: Stored, hits: ReadonlyArray<Hit>): Recall.ForkResult => ({
  sessionID: session.sessionID,
  title: "t",
  directory: "/w",
  created: "c",
  updated: "u",
  matches: hits.map((hit) => ({ messageID: hit.messageID, type: "shell", time: "t", snippet: `${WORD} ${hit.withheld}` })),
})

/** The stand-in fork: ranked sessions with their best 3 matches (or one session's ranked hits), paged by offset and limit, next while more exist. */
const forkPage = (store: ReadonlyArray<Stored>, alone: Option.Option<string>) => (offset: number, limit: number): Effect.Effect<Recall.ForkSearch> =>
  Effect.sync(() => {
    const ranked = Option.match(alone, {
      onNone: () => ({ results: store.slice(offset, offset + limit).flatMap((session) => Arr.filter([resultOf(session, session.hits.slice(0, Pages.SESSION_SHARE))], () => !session.blank)), total: store.length }),
      onSome: (sessionID) => {
        const hits = store.find((each) => each.sessionID === sessionID)?.hits ?? []
        return { results: store.filter((each) => each.sessionID === sessionID).flatMap((session) => Arr.filter([resultOf(session, hits.slice(offset, offset + limit))], (result) => result.matches.length > 0)), total: hits.length }
      },
    })
    return { results: ranked.results, ...Option.match(Option.liftPredicate(offset + limit, (next) => next < ranked.total), { onNone: () => ({}), onSome: (next) => ({ next }) }) }
  })

const PLAN_ALL = Recall.Plan.All()

/** An answer's bytes as the tool sends them. */
const bytes = Schema.encodeSync(Schema.fromJsonString(Recall.SearchOutput))

/** One call of sessions_search over the stand-in, as the wiring makes it (cmd/memory/recall.ts searchPages). */
const call = (store: ReadonlyArray<Stored>, plan: Recall.Plan, alone: Option.Option<string>, limit: number, cursor: Option.Option<string>) =>
  Effect.gen(function* () {
    const turns = new Map(store.flatMap((session) => session.hits.map((hit) => [`${session.sessionID}/${hit.messageID}`, turnOf(hit)] as const)))
    const scoped = new Set(store.flatMap((session) => Arr.filter([session.sessionID], () => session.scoped)))
    const keep = (sessionID: string) => scoped.has(sessionID)
    const view = {
      host: HOST,
      keep,
      query: WORD,
      turnOf: Option.some((sessionID: string, messageID: string) =>
        Option.map(Option.fromUndefinedOr(turns.get(`${sessionID}/${messageID}`)), (message) => Recall.hitTurn(message, Recall.refOf(HOST, sessionID, Option.some(messageID)), true)),
      ),
    }
    const pageOf = (answer: Recall.ForkSearch, of: Recall.Plan) => ({ units: Recall.unitsOf(of, answer), next: Option.fromNullishOr(answer.next) })
    const budget = yield* Ref.make(Pages.MAX_SESSION_PAGES)
    const walked = yield* Pages.walk(
      Option.getOrElse(Option.flatMap(cursor, Pages.parseCursor), () => Pages.START),
      Recall.pageSize(plan, Option.some(limit)),
      (offset, size) => Effect.map(forkPage(store, alone)(offset, size), (answer) => pageOf(answer, plan)),
      (units) =>
        Pages.shares(units, {
          view: (each) => Effect.succeed({ rows: each.map((unit) => Recall.unitView(unit, view)), kept: each.map((unit) => keep(unit.sessionID)) }),
          sessionPage: (unit, offset) => {
            const own = Recall.Plan.Session({ sessionID: unit.sessionID })
            return Effect.map(forkPage(store, Option.some(unit.sessionID))(offset, Pages.FORK_PAGE), (answer) => pageOf(answer, own))
          },
          hits: (unit) => unit.matches.length,
          shown: (row) => row.matches.length,
          merge: Recall.mergeRows,
          budget,
        }),
    )
    return Recall.pagedSearch(plan, walked, [])
  })

/** Every answer of a walk from the start, cursor after cursor, each page of a random size. */
const walkAll = (store: ReadonlyArray<Stored>, plan: Recall.Plan, alone: Option.Option<string>, size: () => number) => {
  const go = (cursor: Option.Option<string>, answers: ReadonlyArray<Recall.SearchOutput>): Effect.Effect<ReadonlyArray<Recall.SearchOutput>> =>
    Effect.flatMap(call(store, plan, alone, size(), cursor), (answer) =>
      Option.match(Option.fromUndefinedOr(answer.cursor), {
        onNone: () => Effect.succeed([...answers, answer]),
        onSome: (next) => Effect.suspend(() => Bool(answers.length < 500, () => go(Option.some(next), [...answers, answer]))),
      }),
    )
  return go(Option.none(), [])
}

/** Guards a walk that would never end. */
const Bool = <A>(ok: boolean, then: () => Effect.Effect<A>) => Effect.flatMap(Effect.succeed(ok), (held) => Option.match(Option.liftPredicate(held, (each) => each), { onNone: () => Effect.die("the walk did not end"), onSome: then }))

const PLACES = ["first", "third", "all", "random"] as const

/** Which of a session's hits (best first) are withheld: the first few, every third, all, or each at random. */
const placed = (place: (typeof PLACES)[number], r: ReturnType<typeof random>, count: number, share: number): ReadonlyArray<boolean> => {
  const first = r.int(count + 1)
  return Arr.makeBy(count, (hit) => ({ first: hit < first, third: hit % 3 === 0, all: true, random: r.next() < share })[place])
}

/**
 * A store within one call's work bound (at most MAX_SESSION_PAGES sessions, each of at most one fork page of hits):
 * sessions x turns x where the withheld hits sit, and a random scope.
 */
const generate = (seed: number): ReadonlyArray<Stored> => {
  const r = random(seed)
  const place = Arr.getUnsafe(PLACES, r.int(PLACES.length))
  const share = r.next()
  const inScope = Arr.getUnsafe([1, 0.7, 0.3], r.int(3))
  return Arr.makeBy(1 + r.int(Pages.MAX_SESSION_PAGES - 1), (index) => {
    const withheld = placed(place, r, 1 + r.int(Pages.FORK_PAGE), share)
    return {
      sessionID: `ses_${String(index).padStart(4, "0")}`,
      scoped: r.next() < inScope,
      hits: withheld.map((each, hit) => ({ messageID: `msg_${index}_${hit}`, withheld: each })),
      blank: r.next() < 0.1,
    }
  })
}

const shown = (answers: ReadonlyArray<Recall.SearchOutput>) => answers.flatMap((answer) => (answer.results ?? []).flatMap((result) => result.matches.map((match) => ({ sessionID: result.sessionID, messageID: match.messageID ?? "" }))))
const sessionsShown = (answers: ReadonlyArray<Recall.SearchOutput>) => answers.flatMap((answer) => (answer.results ?? []).map((result) => result.sessionID))
const visibleHits = (session: Stored) => session.hits.flatMap((hit) => Arr.filter([hit.messageID], () => !hit.withheld))

/** The answer for a word found nowhere: the stand-in fork finds no session. */
const nowhere = (plan: Recall.Plan, alone: Option.Option<string>, limit: number) => Effect.map(call([], plan, alone, limit, Option.none()), (answer) => bytes(answer))

describe("a search's pages", () => {
  it.effect("a cursor reads back as it was written, with and without the rows of its first page", () =>
    Effect.sync(() => {
      const { int } = random(11)
      for (let n = 0; n < 2_000; n++) {
        const cursor = { offset: int(3) * Pages.FORK_PAGE + int(2) * int(100_000), taken: int(Pages.FORK_PAGE + 1) }
        for (const among of [Option.none<number>(), Option.some(int(20_000))]) {
          const text = Pages.cursorText(cursor, among)
          expect({ text, cursor: Pages.parseCursor(text), among: Pages.amongOf(text) }).toEqual({ text, cursor: Option.some(cursor), among })
        }
      }
      for (const text of ["", "1", "1.", "1.2.", "1.2.3.4", "-1.2", "1.21", "1.2.x", " 1.2"]) expect(Pages.parseCursor(text)).toEqual(Option.none())
    }),
  )

  it.effect("answer the sessions in scope with a visible hit, each once with its best visible hits, and no withheld hit", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 300; seed++) {
        const store = generate(seed)
        const r = random(seed * 7)
        const answers = yield* walkAll(store, PLAN_ALL, Option.none(), () => 1 + r.int(20))
        const expected = store.filter((session) => session.scoped && !session.blank && visibleHits(session).length > 0)
        expect(sessionsShown(answers)).toEqual(expected.map((session) => session.sessionID))
        const rows = answers.flatMap((answer) => answer.results ?? [])
        expect(rows.map((row) => row.matches.map((match) => match.messageID))).toEqual(expected.map((session) => visibleHits(session).slice(0, Pages.SESSION_SHARE)))
        expect(answers.slice(0, -1).every((answer) => (answer.results ?? []).length > 0)).toBe(true)
        const empty = yield* nowhere(PLAN_ALL, Option.none(), 5)
        if (expected.length === 0) expect(bytes(yield* call(store, PLAN_ALL, Option.none(), 5, Option.none()))).toBe(empty)
      }
    }),
  )

  it.effect("searching one session alone reaches each of its visible hits once, past every withheld one", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 120; seed++) {
        const r = random(seed)
        const place = Arr.getUnsafe(PLACES, r.int(PLACES.length))
        const withheld = placed(place, r, 1 + r.int(70), r.next())
        const session: Stored = { sessionID: "ses_alone", scoped: true, hits: withheld.map((each, hit) => ({ messageID: `msg_${hit}`, withheld: each })), blank: false }
        const plan = Recall.Plan.Session({ sessionID: "ses_alone" })
        const answers = yield* walkAll([session], plan, Option.some("ses_alone"), () => 1 + r.int(20))
        expect(shown(answers).map((hit) => hit.messageID)).toEqual(visibleHits(session))
        if (visibleHits(session).length === 0) expect(bytes(Arr.getUnsafe(answers, 0))).toBe(yield* nowhere(plan, Option.some("ses_alone"), 3))
      }
    }),
  )

  it.effect("the verifier's cases: one session of 30 hits with every third withheld and ranking first, and 99 sessions with 33 withheld first", () =>
    Effect.gen(function* () {
      // The 10 withheld turns (every third) rank first, the 20 visible after them.
      const turns = Arr.makeBy(30, (turn) => ({ messageID: `msg_${turn}`, withheld: turn % 3 === 0 }))
      const one: Stored = { sessionID: "ses_one", scoped: true, hits: [...turns.filter((hit) => hit.withheld), ...turns.filter((hit) => !hit.withheld)], blank: false }
      const found = yield* call([one], PLAN_ALL, Option.none(), 5, Option.none())
      expect(shown([found]).map((hit) => hit.messageID)).toEqual(visibleHits(one).slice(0, 3))
      const alone = yield* walkAll([one], Recall.Plan.Session({ sessionID: "ses_one" }), Option.some("ses_one"), () => 3)
      expect(shown(alone).map((hit) => hit.messageID)).toEqual(visibleHits(one))
      const many = Arr.makeBy(99, (index): Stored => ({ sessionID: `ses_${String(index).padStart(3, "0")}`, scoped: true, hits: [{ messageID: `msg_${index}`, withheld: index < 33 }], blank: false }))
      const first = yield* call(many, PLAN_ALL, Option.none(), 5, Option.none())
      expect(sessionsShown([first])).toEqual(["ses_033", "ses_034", "ses_035", "ses_036", "ses_037"])
      expect(sessionsShown(yield* walkAll(many, PLAN_ALL, Option.none(), () => 5))).toEqual(many.slice(33).map((session) => session.sessionID))
    }),
  )

  it.effect("past every bound of a call's work, a word found only in withheld output answers as a word found nowhere", () =>
    Effect.gen(function* () {
      const empty = yield* nowhere(PLAN_ALL, Option.none(), 5)
      // More ranked sessions than MAX_FORK_PAGES pages, every hit withheld.
      const ranked = Arr.makeBy(Pages.FORK_PAGE * Pages.MAX_FORK_PAGES + 7, (index): Stored => ({ sessionID: `ses_${String(index).padStart(4, "0")}`, scoped: true, hits: [{ messageID: `msg_${index}`, withheld: true }], blank: false }))
      expect(bytes(yield* call(ranked, PLAN_ALL, Option.none(), 5, Option.none()))).toBe(empty)
      // More sessions whose best hits are withheld than the call may read on, each of many hits.
      const deep = Arr.makeBy(Pages.MAX_SESSION_PAGES + 5, (index): Stored => ({ sessionID: `ses_${String(index).padStart(4, "0")}`, scoped: true, hits: Arr.makeBy(45, (hit) => ({ messageID: `msg_${index}_${hit}`, withheld: true })), blank: false }))
      expect(bytes(yield* call(deep, PLAN_ALL, Option.none(), 5, Option.none()))).toBe(empty)
      const alone = Recall.Plan.Session({ sessionID: "ses_0000" })
      expect(bytes(yield* call(deep.slice(0, 1), alone, Option.some("ses_0000"), 3, Option.none()))).toBe(yield* nowhere(alone, Option.some("ses_0000"), 3))
    }),
  )

  it.effect("asks a fork whether it pages only after one page with no cursor that dropped units or was full", () =>
    Effect.sync(() => {
      const walked = (taken: number, pages: number, rest: Option.Option<Pages.Cursor>): Pages.Walked<number> => ({ taken: Arr.makeBy(taken, (index) => ({ view: index, at: { offset: 0, taken: index + 1 } })), rest, bounded: false, pages })
      expect(Pages.mayBeUnpaged(walked(2, 1, Option.none()), 3)).toBe(true)
      expect(Pages.mayBeUnpaged(walked(Pages.FORK_PAGE, 1, Option.none()), Pages.FORK_PAGE)).toBe(true)
      expect(Pages.mayBeUnpaged(walked(3, 1, Option.none()), 3)).toBe(false)
      expect(Pages.mayBeUnpaged(walked(2, 2, Option.none()), 3)).toBe(false)
      expect(Pages.mayBeUnpaged(walked(2, 1, Option.some(Pages.START)), 3)).toBe(false)
      expect(Pages.mayBeUnpaged(walked(0, 1, Option.none()), 0)).toBe(false)
    }),
  )
})
