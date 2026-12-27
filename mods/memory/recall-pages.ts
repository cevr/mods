// A search's pages. The fork's index holds the text a read withholds, so its answer says only where to look: neither
// whether a turn matches, nor in what order, nor how many do, is taken from it. For every hit it gives, the turn is
// read, and one place, the Matcher (sqlite/match.ts), decides by what that read shows (recall-visible.ts) whether the
// query matches; the host's word counts only for a turn the caller sees whole (Visible.whole). What does not match is dropped here and
// leaves no trace: the pages are cut from the matches alone.
//
// - Order: matches are taken newest first in groups of GROUP (sessions by their newest match; one session's turns, when
//   it is searched alone), and each group is ranked by bm25 over its own visible text.
// - Cursor: how many matches the pages so far gave, only while another match is known to exist.
// - A session shows its SHARE best matches: of its newest SHARE and its title on a fork that answers newest first, of
//   all on one that ranks (that rank weighs withheld text, so nothing may hang on it).
// - Bound: a call reads at most MAX_CALLS fork pages and turns. Past it the answer is what was matched so far, with no
//   word of the bound: the tool's description tells of it, the same to every caller. So an answer depends on withheld
//   text only when it takes the search past MAX_CALLS.
import { Array as Arr, Boolean as Bool, Effect, Option, Order, Ref } from "effect"
import * as Recall from "./recall.ts"
import * as Visible from "./recall-visible.ts"

/** The fork's page size this walk asks for: the most it gives. */
export const FORK_PAGE = 20

/** The most matches a session shows, and the most the fork's search of many sessions gives of one. */
export const SHARE = 3

/** How many matches are ranked together. */
export const GROUP = 60

/** The most fork pages and turns one call reads. */
export const MAX_CALLS = 1000

/** A query as the fork that answers reads it: its expression, and what to ask the host so that it leaves no match out. */
export interface Asked {
  readonly expression: string
  readonly wide: string
  /** Whether the host is asked for just what the expression matches, so its hits are matches of the text it holds. */
  readonly exact: boolean
}

/** Decides which texts a query matches, and ranks them, from nothing but the texts. */
export interface Matcher {
  /** The query on a fork that matches words this way; none when it holds no word. */
  readonly ask: (query: string, matching: Recall.Matching) => Option.Option<Asked>
  readonly matched: (asked: Asked, texts: ReadonlyArray<Visible.Visible>) => Effect.Effect<ReadonlyArray<boolean>>
  /** Each text's bm25 among these texts, lower for a better match. */
  readonly scores: (asked: Asked, texts: ReadonlyArray<Visible.Visible>) => Effect.Effect<ReadonlyArray<number>>
  /** Where each text's first match starts. */
  readonly origins: (asked: Asked, texts: ReadonlyArray<Visible.Visible>) => Effect.Effect<ReadonlyArray<number>>
}

/** The fork's tools, as a search asks them. */
export interface Host<E> {
  readonly search: (input: Recall.ForkSearchInput) => Effect.Effect<Recall.ForkSearch, E>
  /** One turn, as the caller may read it; none when it cannot be read. */
  readonly read: (sessionID: string, messageID: string) => Effect.Effect<Option.Option<Visible.Visible>, E>
  /** Whether each of these sessions is in the search's scope. */
  readonly keep: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<(sessionID: string) => boolean, E>
}

/** What is searched: the plan, the caller's input to the fork, and where the page starts and ends. */
export interface Search {
  readonly host: string
  readonly plan: Recall.Plan
  readonly input: Recall.ForkSearchInput
  readonly query: string
  readonly from: number
  readonly size: number
}

/** A cursor the caller passed back: how many matches were given; none when no answer gave it. */
export const parseCursor = (text: string): Option.Option<number> => Option.map(Option.liftPredicate(text, (each) => /^[1-9]\d{0,8}$/.test(each)), Number)

type ForkRow = Recall.ForkResult
type ForkHit = ForkRow["matches"][number]

/** A hit that matches by its visible text. */
interface Match {
  readonly hit: ForkHit
  readonly visible: Visible.Visible
}

/** What a page counts: a session with its matches, or one match when a session is searched alone. */
interface Unit {
  readonly row: ForkRow
  readonly matches: Arr.NonEmptyReadonlyArray<Match>
  readonly newest: string
}

const idOf = (match: Match): string => Option.getOrElse(Option.fromUndefinedOr(match.hit.messageID), () => "")
const newestFirst: Order.Order<Match> = Order.combine(Order.flip(Order.mapInput(Order.String, (match: Match) => match.hit.time)), Order.flip(Order.mapInput(Order.String, idOf)))
const unitOf = (row: ForkRow) => (matches: Arr.NonEmptyReadonlyArray<Match>): Unit => {
  const sorted = Arr.sort(matches, newestFirst)
  return { row, matches: sorted, newest: Arr.headNonEmpty(sorted).hit.time }
}
const unitsNewestFirst: Order.Order<Unit> = Order.combine(
  Order.flip(Order.mapInput(Order.String, (unit: Unit) => unit.newest)),
  Order.combine(Order.flip(Order.mapInput(Order.String, (unit: Unit) => unit.row.sessionID)), Order.mapInput(newestFirst, (unit: Unit) => Arr.headNonEmpty(unit.matches))),
)

const nextOf = (answer: Recall.ForkSearch): Option.Option<number> => Option.fromNullishOr(answer.next)
const rowsOf = (answer: Recall.ForkSearch): ReadonlyArray<ForkRow> => Option.getOrElse(Option.fromUndefinedOr(answer.results), () => [])
const turnsOf = (row: ForkRow): ReadonlyArray<ForkHit> => row.matches.filter((hit) => Option.isSome(Option.fromUndefinedOr(hit.messageID)))

/** One search: the matches it knows, each turn read and judged once. */
const makeJudge = <E>(host: Host<E>, matcher: Matcher, search: Search, asked: Asked, left: Ref.Ref<number>) => {
  const judged = new Map<string, Option.Option<Match>>()
  const byQuery = new Map<string, ReadonlyArray<string>>()
  const spend = Ref.modify(left, (calls) => [calls > 0, Math.max(0, calls - 1)] as const)
  const keyOf = (row: ForkRow, hit: ForkHit) => `${row.sessionID}/${Option.getOrElse(Option.fromUndefinedOr(hit.messageID), () => "")}`

  const readHit = (row: ForkRow, hit: ForkHit) =>
    Option.match(Option.fromUndefinedOr(hit.messageID), {
      onNone: () => Effect.succeedSome(Visible.title(row.title)),
      onSome: (messageID) => Effect.flatMap(spend, (ok) => Bool.match(ok, { onFalse: () => Effect.succeedNone, onTrue: () => host.read(row.sessionID, messageID) })),
    })

  /** The turns of a session the host matches by the query as it stands, when it was asked for more than that. */
  const matchedByHost = (sessionID: string, offset: number, seen: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, E> =>
    Effect.gen(function* () {
      if (!(yield* spend)) return seen
      const answer = yield* host.search({ sessionID, query: search.query, limit: FORK_PAGE, offset })
      const all = [...seen, ...rowsOf(answer).flatMap((row) => row.matches.flatMap((hit) => Option.toArray(Option.fromUndefinedOr(hit.messageID))))]
      return yield* Option.match(nextOf(answer), { onNone: () => Effect.succeed(all), onSome: (next) => matchedByHost(sessionID, next, all) })
    })

  /** Reads and judges the hits not yet judged, all at once. */
  const judge = (hits: ReadonlyArray<readonly [ForkRow, ForkHit]>) =>
    Effect.gen(function* () {
      const fresh = Arr.dedupeWith(hits.filter(([row, hit]) => !judged.has(keyOf(row, hit))), (one, other) => keyOf(...one) === keyOf(...other))
      const read = yield* Effect.forEach(fresh, ([row, hit]) => Effect.map(readHit(row, hit), Option.map((visible) => ({ key: keyOf(row, hit), sessionID: row.sessionID, match: { hit, visible } }))), { concurrency: 8 })
      const texts = read.flatMap(Option.toArray)
      const matched = yield* matcher.matched(asked, texts.map((each) => each.match.visible))
      for (const [row, hit] of fresh) judged.set(keyOf(row, hit), Option.none())
      // Of a turn seen whole the host's word stands: its hit, or its hit by the query itself when it was asked for more.
      const whole = texts.filter((each) => each.match.visible.whole)
      const sure = yield* Bool.match(asked.exact, {
        onTrue: () => Effect.succeed(whole.map((each) => each.key)),
        onFalse: () => Effect.gen(function* () {
          const ids = Arr.dedupe(whole.map((each) => each.sessionID))
          for (const id of ids.filter((each) => !byQuery.has(each))) byQuery.set(id, (yield* matchedByHost(id, 0, [])).map((messageID) => `${id}/${messageID}`))
          return ids.flatMap((id) => Option.getOrElse(Option.fromUndefinedOr(byQuery.get(id)), () => []))
        }),
      })
      const byHost = new Set(sure)
      texts.forEach((each, index) => judged.set(each.key, Option.liftPredicate(each.match, (match) => Bool.match(match.visible.whole, { onTrue: () => byHost.has(each.key), onFalse: () => matched[index] === true }))))
    })
  const matchesOf = (row: ForkRow, hits: ReadonlyArray<ForkHit>): ReadonlyArray<Match> => hits.flatMap((hit) => Option.toArray(Option.flatten(Option.fromUndefinedOr(judged.get(keyOf(row, hit))))))
  return { judge, matchesOf, spend }
}

/** A session's title as a hit: judged for every session the fork names, whether or not the fork gave it as one. */
const titleOf = (row: ForkRow): ForkHit => ({ type: "title", time: row.created, snippet: "" })

/** The units that match, at least `want` of them or all there are, newest first; and the fork's first answer. */
const gather = <E>(host: Host<E>, matcher: Matcher, search: Search, want: number) =>
  Effect.gen(function* () {
    const alone = Recall.Plan.$is("Session")(search.plan)
    // One fork answers newest first when asked to; the other ranks, and does not read `sort`.
    const input = { ...search.input, sort: "recent" as const, limit: FORK_PAGE }
    const probe = yield* host.search({ ...input, offset: 0 })
    const matching = Option.getOrElse(Option.fromUndefinedOr(probe.matching), (): Recall.Matching => "any")
    const newestFirstly = matching === "every"
    const none = { units: Arr.empty<Unit>(), probe, asked: Option.none<Asked>() }
    const reading = matcher.ask(search.query, matching)
    if (Option.isNone(reading)) return none
    const asked = reading.value
    const { judge, matchesOf, spend } = makeJudge(host, matcher, search, asked, yield* Ref.make(MAX_CALLS - 1))
    const page = (at: Recall.ForkSearchInput) => Effect.flatMap(spend, (ok) => Bool.match(ok, { onFalse: () => Effect.succeedNone, onTrue: () => Effect.asSome(host.search({ ...at, query: asked.wide })) }))

    /** A session's own matches, past the few the fork's search of many sessions gave. */
    const readOn = (row: ForkRow, offset: number, seen: ReadonlyArray<ForkHit>): Effect.Effect<ReadonlyArray<ForkHit>, E> =>
      Effect.gen(function* () {
        const { scope: _, directory: __, ...rest } = input
        // Newest first, the first few settle it unless they are withheld.
        const limit = Bool.match(newestFirstly && offset === 0, { onTrue: () => SHARE + 1, onFalse: () => FORK_PAGE })
        const answer = yield* page({ ...rest, limit, sessionID: row.sessionID, offset })
        if (Option.isNone(answer)) return seen
        const hits = rowsOf(answer.value).flatMap(turnsOf)
        yield* judge(hits.map((hit) => [row, hit] as const))
        const all = Arr.dedupeWith([...seen, ...hits], (one, other) => one.messageID === other.messageID)
        const next = Option.filter(nextOf(answer.value), () => !(newestFirstly && matchesOf(row, all).length >= SHARE))
        return yield* Option.match(next, { onNone: () => Effect.succeed(all), onSome: (from) => readOn(row, from, all) })
      })

    /** A session's unit: its title and the turns that match, on a fork that answers newest first its newest SHARE. */
    const sessionUnit = (row: ForkRow) =>
      Effect.gen(function* () {
        const given = turnsOf(row)
        const whole = row.matches.length < SHARE || (newestFirstly && matchesOf(row, given).length >= SHARE)
        const hits = yield* Bool.match(whole, { onTrue: () => Effect.succeed(given), onFalse: () => readOn(row, 0, given) })
        const turns = matchesOf(row, hits)
        const kept = [...matchesOf(row, [titleOf(row)]), ...Bool.match(newestFirstly, { onTrue: () => turns.slice(0, SHARE), onFalse: () => turns })]
        return Arr.match(kept, { onEmpty: (): ReadonlyArray<Unit> => [], onNonEmpty: (matches) => [unitOf(row)(matches)] })
      })

    const units: Array<Unit> = []
    const titled = new Set<string>()
    let answer = Option.liftPredicate(probe, () => asked.wide === search.query)
    if (Option.isNone(answer)) answer = yield* page({ ...input, offset: 0 })
    while (Option.isSome(answer)) {
      const rows = rowsOf(answer.value)
      const keep = yield* host.keep(rows.map((row) => row.sessionID))
      const kept = rows.filter((row) => keep(row.sessionID))
      yield* judge(kept.flatMap((row) => [titleOf(row), ...turnsOf(row)].map((hit) => [row, hit] as const)))
      for (const row of kept) {
        if (alone) {
          // The title counts once, at the session's start, whichever page the fork gave it on.
          const hits = [...Arr.filter([titleOf(row)], () => !titled.has(row.sessionID)), ...turnsOf(row)]
          units.push(...matchesOf(row, hits).map((match) => unitOf(row)([match])))
        } else units.push(...(yield* sessionUnit(row)))
        titled.add(row.sessionID)
      }
      // Newest first, no later page holds anything newer than this page's last: the matches newer than it are settled.
      const last = Option.map(Option.flatMap(Arr.last(rows), (row) => Bool.match(alone, { onTrue: () => Arr.last(row.matches), onFalse: () => Arr.head(row.matches) })), (hit) => hit.time)
      const settled = Option.match(Option.filter(last, () => newestFirstly), { onNone: () => 0, onSome: (time) => units.filter((unit) => unit.newest > time).length })
      const next = Option.filter(nextOf(answer.value), () => settled < want)
      answer = Option.flatten(yield* Effect.transposeOption(Option.map(next, (offset) => page({ ...input, offset }))))
    }
    return { units: Arr.sort(units, unitsNewestFirst), probe, asked: reading }
  })

const bestFirst: Order.Order<{ readonly match: Match; readonly score: number }> = Order.combine(
  Order.mapInput(Order.Number, (each) => each.score),
  Order.mapInput(newestFirst, (each) => each.match),
)

/** A unit with its matches ranked, best first, and its own rank, its best match's. */
const ranked = (matcher: Matcher, asked: Asked, group: ReadonlyArray<Unit>) =>
  Effect.map(matcher.scores(asked, group.flatMap((unit) => unit.matches.map((match) => match.visible))), (scores) => {
    let at = 0
    const scored = group.map((unit) => {
      const matches = Arr.sort(
        Arr.map(unit.matches, (match) => ({ match, score: scores[at++] ?? 0 })),
        bestFirst,
      )
      return { unit, matches, score: Arr.headNonEmpty(matches).score }
    })
    // The sort is stable: of two that match as well, the newer stands first.
    return Arr.sort(scored, Order.mapInput(Order.Number, (each: { readonly score: number }) => each.score))
  })

/** One page of a search, as the caller reads it. */
export const search = <E>(host: Host<E>, matcher: Matcher, asking: Search): Effect.Effect<Recall.SearchOutput, E> =>
  Effect.gen(function* () {
    const end = asking.from + asking.size
    const [first, last] = [Math.floor(asking.from / GROUP), Math.floor((end - 1) / GROUP)]
    const { units, probe, asked } = yield* gather(host, matcher, asking, (last + 1) * GROUP + 1)
    const note = Option.match(Recall.partialNote(probe), { onNone: () => ({}), onSome: (text) => ({ note: text }) })
    if (Option.isNone(asked)) return { results: [], ...note }
    const groups = yield* Effect.forEach(Arr.range(first, last), (group) => ranked(matcher, asked.value, units.slice(group * GROUP, (group + 1) * GROUP)))
    const page = groups.flat().slice(asking.from - first * GROUP, end - first * GROUP)
    const shown = page.flatMap((each) => each.matches.slice(0, SHARE).map(({ match }) => match))
    const origins = yield* matcher.origins(asked.value, shown.map((match) => match.visible))
    const snippets = new Map(shown.map((match, index) => [match, Recall.mask(Visible.spelled(Recall.snippetAt(match.visible.text, origins[index] ?? 0)))] as const))
    const rows = page.map(({ unit, matches }) => ({
      ...unit.row,
      matches: matches.slice(0, SHARE).map(({ match }) => ({ ...match.hit, snippet: Option.getOrElse(Option.fromUndefinedOr(snippets.get(match)), () => "") })),
    }))
    return Recall.pageView(rows, { host: asking.host, alone: Recall.Plan.$is("Session")(asking.plan), from: asking.from, more: units.length > asking.from + rows.length, note })
  })
