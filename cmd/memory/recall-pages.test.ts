// Law (B) of recall: a search pages past what it withholds. Stores are generated where a random subset of the hits
// a query finds is withheld (a .env read's output holds the word), some sessions rank first with nothing but such
// hits, and some show no text at all (the fork counts them but leaves them out). A stand-in fork keeps the paging
// contract (memory-lesson/fork-search-paging.md): ranked units, offset and limit, next while more exist. Walking the
// search's own pages, cursor after cursor, with random page sizes: every visible hit comes exactly once, in rank
// order, no withheld one ever; an answer is empty only when no visible hit is left, or it says more may match and
// gives the cursor. Plus the verifier's two stores: 99 sessions of which 33 hold only a withheld hit, and one session
// of 30 hits where every third is withheld.
import { describe } from "bun:test"
import { Array as Arr, Effect, Option } from "effect"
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

/** The stand-in fork: ranked sessions (or one session's ranked hits), paged by offset and limit, next while more exist. */
const forkPage = (store: ReadonlyArray<Stored>, alone: Option.Option<string>) => (offset: number, limit: number): Effect.Effect<Recall.ForkSearch> =>
  Effect.sync(() =>
    Option.match(alone, {
      onNone: () => ({
        results: store.slice(offset, offset + limit).flatMap((session) => Arr.filter([resultOf(session, session.hits.slice(0, 3))], () => !session.blank)),
        ...Option.match(Option.liftPredicate(offset + limit, (next) => next < store.length), { onNone: () => ({}), onSome: (next) => ({ next }) }),
      }),
      onSome: (sessionID) => {
        const session = store.find((each) => each.sessionID === sessionID)!
        return {
          results: Arr.filter([resultOf(session, session.hits.slice(offset, offset + limit))], (result) => result.matches.length > 0),
          ...Option.match(Option.liftPredicate(offset + limit, (next) => next < session.hits.length), { onNone: () => ({}), onSome: (next) => ({ next }) }),
        }
      },
    }),
  )

const PLAN_ALL = Recall.Plan.All()

/** One call of sessions_search over the stand-in, as the wiring makes it (cmd/memory/recall.ts searchPages). */
const call = (store: ReadonlyArray<Stored>, plan: Recall.Plan, alone: Option.Option<string>, limit: number, cursor: Option.Option<string>) =>
  Effect.gen(function* () {
    const turns = new Map(store.flatMap((session) => session.hits.map((hit) => [`${session.sessionID}/${hit.messageID}`, turnOf(hit)] as const)))
    const view = {
      host: HOST,
      keep: () => true,
      query: WORD,
      turnOf: (sessionID: string, messageID: string) =>
        Option.map(Option.fromUndefinedOr(turns.get(`${sessionID}/${messageID}`)), (message) => Recall.hitTurn(message, Recall.refOf(HOST, sessionID, Option.some(messageID)))),
    }
    const page = forkPage(store, alone)
    const from = Option.getOrElse(Option.flatMap(cursor, Pages.parseCursor), () => Pages.START)
    const walked = yield* Pages.walk(
      from,
      Recall.pageSize(plan, Option.some(limit)),
      (offset, size) => Effect.map(page(offset, size), (answer) => ({ units: Recall.unitsOf(plan, answer), next: Option.fromNullishOr(answer.next) })),
      (units) => Effect.succeed(units.map((unit) => Recall.unitView(unit, view))),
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

const generate = (seed: number): ReadonlyArray<Stored> => {
  const r = random(seed)
  const sessions = 1 + r.int(Arr.getUnsafe([12, 60, 300], r.int(3)))
  const withheld = r.next()
  return Arr.makeBy(sessions, (index) => ({
    sessionID: `ses_${String(index).padStart(4, "0")}`,
    hits: Arr.makeBy(1 + r.int(6), (hit) => ({ messageID: `msg_${index}_${hit}`, withheld: r.next() < withheld })),
    blank: r.next() < 0.1,
  }))
}

const shown = (answers: ReadonlyArray<Recall.SearchOutput>) => answers.flatMap((answer) => (answer.results ?? []).flatMap((result) => result.matches.map((match) => ({ sessionID: result.sessionID, messageID: match.messageID ?? "" }))))
const sessionsShown = (answers: ReadonlyArray<Recall.SearchOutput>) => answers.flatMap((answer) => (answer.results ?? []).map((result) => result.sessionID))

/** An empty answer either has no visible hit left after it, or says more may match and gives the cursor. */
const emptyIsTrue = (answers: ReadonlyArray<Recall.SearchOutput>, visibleLeft: (index: number) => number) =>
  answers.every((answer, index) => (answer.results ?? []).length > 0 || visibleLeft(index) === 0 || (Option.isSome(Option.fromUndefinedOr(answer.cursor)) && (answer.note ?? "").includes(Recall.MORE)))

describe("a search's pages", () => {
  it.effect("give every visible session once, in rank order, and no withheld hit, over generated stores", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 150; seed++) {
        const store = generate(seed)
        const r = random(seed * 7)
        const answers = yield* walkAll(store, PLAN_ALL, Option.none(), () => 1 + r.int(20))
        const visible = store.filter((session) => !session.blank && session.hits.slice(0, 3).some((hit) => !hit.withheld)).map((session) => session.sessionID)
        expect(sessionsShown(answers)).toEqual(visible)
        const withheld = new Set(store.flatMap((session) => session.hits.filter((hit) => hit.withheld).map((hit) => hit.messageID)))
        expect(shown(answers).filter((hit) => withheld.has(hit.messageID))).toEqual([])
        const seen = answers.map((answer, index) => sessionsShown(answers.slice(0, index + 1)).length)
        expect(emptyIsTrue(answers, (index) => visible.length - Arr.getUnsafe(seen, index))).toBe(true)
      }
    }),
  )

  it.effect("searching one session alone gives each of its visible hits once, past every withheld one", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 80; seed++) {
        const r = random(seed)
        const withheld = r.next()
        const session: Stored = { sessionID: "ses_alone", hits: Arr.makeBy(1 + r.int(70), (hit) => ({ messageID: `msg_${hit}`, withheld: r.next() < withheld })), blank: false }
        const answers = yield* walkAll([session], Recall.Plan.Session({ sessionID: "ses_alone" }), Option.some("ses_alone"), () => 1 + r.int(20))
        expect(shown(answers).map((hit) => hit.messageID)).toEqual(session.hits.filter((hit) => !hit.withheld).map((hit) => hit.messageID))
      }
    }),
  )

  it.effect("the verifier's stores: 99 sessions with 33 withheld ranked first, and one session of 30 hits with every third withheld", () =>
    Effect.gen(function* () {
      const many = Arr.makeBy(99, (index): Stored => ({ sessionID: `ses_${String(index).padStart(3, "0")}`, hits: [{ messageID: `msg_${index}`, withheld: index < 33 }], blank: false }))
      const first = yield* call(many, PLAN_ALL, Option.none(), 5, Option.none())
      expect(sessionsShown([first])).toEqual(["ses_033", "ses_034", "ses_035", "ses_036", "ses_037"])
      expect(first.cursor).toBeDefined()
      expect(sessionsShown(yield* walkAll(many, PLAN_ALL, Option.none(), () => 5))).toEqual(many.slice(33).map((session) => session.sessionID))
      const one: Stored = { sessionID: "ses_one", hits: Arr.makeBy(30, (hit) => ({ messageID: `msg_${hit}`, withheld: hit % 3 === 0 })), blank: false }
      const alone = yield* walkAll([one], Recall.Plan.Session({ sessionID: "ses_one" }), Option.some("ses_one"), () => 3)
      expect(shown(alone).map((hit) => hit.messageID)).toEqual(one.hits.filter((hit) => !hit.withheld).map((hit) => hit.messageID))
      expect(sessionsShown([yield* call([one], PLAN_ALL, Option.none(), 5, Option.none())])).toEqual(["ses_one"])
    }),
  )

  it.effect("ends a call at its bound with the cursor and says more may match, never a silent empty", () =>
    Effect.gen(function* () {
      const hidden = Arr.makeBy(Pages.FORK_PAGE * Pages.MAX_FORK_PAGES + 7, (index): Stored => ({ sessionID: `ses_${String(index).padStart(4, "0")}`, hits: [{ messageID: `msg_${index}`, withheld: index < Pages.FORK_PAGE * Pages.MAX_FORK_PAGES + 2 }], blank: false }))
      const first = yield* call(hidden, PLAN_ALL, Option.none(), 5, Option.none())
      expect(first.results).toEqual([])
      expect(first.note).toContain(Recall.MORE)
      expect(first.cursor).toBe(`${Pages.FORK_PAGE * Pages.MAX_FORK_PAGES}.0`)
      const second = yield* call(hidden, PLAN_ALL, Option.none(), 5, Option.fromUndefinedOr(first.cursor))
      expect(sessionsShown([second])).toEqual(hidden.slice(-5).map((session) => session.sessionID))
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
