// A search's pages over the fork's ranked pages (its paging contract: `offset` counts ranked units, sessions, or one
// session's matches when it is searched alone; `next` is there only while more units exist). What the caller may
// not see is dropped after the fork ranked it (the scope rule, the withhold rule), so a fork page can hold no visible
// unit at all: a search keeps asking for the fork's next page until its own page is full or the ranking ends, at most
// MAX_FORK_PAGES pages a call. Its cursor is the fork's offset of a page and how many of that page's units it took,
// so walking its cursors gives every visible unit once and none twice. An answer gives a cursor only beside a visible
// unit: one that found none is the answer for a word found nowhere, so no answer tells that a word occurs only in
// what is withheld; and it never counts what it dropped.
import { Array as Arr, Effect, Option, Ref, Schema } from "effect"

/** The fork's page size this walk asks for; constant, so a cursor's offset and count name the same units again. */
export const FORK_PAGE = 20

/** The most ranked fork pages one call reads. */
export const MAX_FORK_PAGES = 25

/** The most matches the fork's ranked search gives of one session: a session may hold more past them. */
export const SESSION_SHARE = 3

/** The most pages of one session's own matches one call reads, over all its sessions, to find each its visible share. */
export const MAX_SESSION_PAGES = 10

/** Where a search goes on: the fork's offset of a page, and how many of that page's units were taken from it. */
export interface Cursor {
  readonly offset: number
  readonly taken: number
}

export const START: Cursor = { offset: 0, taken: 0 }

const CursorText = Schema.TemplateLiteralParser([Schema.Int, ".", Schema.Int])
const AmongText = Schema.TemplateLiteralParser([Schema.Int, ".", Schema.Int, ".", Schema.Int])

/**
 * A cursor as the answer gives it: `<offset>.<taken>`, and `.<among>` after a first page that said how many rows it ran
 * over (the fork's `among`): given back, a later page runs over the same ones.
 */
export const cursorText = (cursor: Cursor, among: Option.Option<number> = Option.none()): string => [cursor.offset, cursor.taken, ...Option.toArray(among)].join(".")

/** The rows a cursor says its first page ran over; none when it does not say. */
export const amongOf = (text: string): Option.Option<number> =>
  Option.filter(Option.map(Schema.decodeUnknownOption(AmongText)(text), ([, , , , among]) => among), (among) => among >= 0)

/** A cursor the caller passed back; none when it is not one this walk wrote. */
export const parseCursor = (text: string): Option.Option<Cursor> =>
  Option.filter(
    Option.map(
      Option.orElse(Schema.decodeUnknownOption(CursorText)(text), () => Schema.decodeUnknownOption(AmongText)(text)),
      ([offset, , taken]) => ({ offset, taken }),
    ),
    (cursor) => cursor.offset >= 0 && cursor.taken >= 0 && cursor.taken <= FORK_PAGE,
  )

/** One fork page: its units in rank order, and the offset of the next page while more exist. */
export interface ForkPage<U> {
  readonly units: ReadonlyArray<U>
  readonly next: Option.Option<number>
}

/** A unit the caller may see, with the cursor of the unit after it. */
export interface Taken<V> {
  readonly view: V
  readonly at: Cursor
}

/**
 * What `visible` makes of a fork page's units: each one's view, none when the caller may not see it; and, when it ran
 * out of its own work before it could tell, the index of the first unit it did not judge, where the walk stops (that
 * unit and those after it are not taken, so a cursor comes back to them).
 */
export interface Judged<V> {
  readonly views: ReadonlyArray<Option.Option<V>>
  readonly stop: Option.Option<number>
}

/** A walk's page: the visible units taken (each with where the walk goes on after it), and where it goes on, if more may exist. */
export interface Walked<V> {
  readonly taken: ReadonlyArray<Taken<V>>
  readonly rest: Option.Option<Cursor>
  /** The bound ended the walk before its page was full, with more units ranked. */
  readonly bounded: boolean
  /** The fork pages read. */
  readonly pages: number
}

/**
 * Walks the fork's pages from `from`, keeping each unit `visible` answers, until `want` are taken, the ranking ends,
 * or MAX_FORK_PAGES pages were read.
 */
export const walk = <U, V, E, R>(
  from: Cursor,
  want: number,
  page: (offset: number, limit: number) => Effect.Effect<ForkPage<U>, E, R>,
  visible: (units: ReadonlyArray<U>) => Effect.Effect<Judged<V>, E, R>,
): Effect.Effect<Walked<V>, E, R> => {
  const step = (at: Cursor, taken: ReadonlyArray<Taken<V>>, pages: number): Effect.Effect<Walked<V>, E, R> =>
    Effect.gen(function* () {
      if (pages >= MAX_FORK_PAGES) return { taken, rest: Option.some(at), bounded: taken.length < want, pages }
      const answer = yield* page(at.offset, FORK_PAGE)
      const units = answer.units.slice(at.taken)
      const judged = yield* visible(units)
      const shown = Option.match(judged.stop, { onNone: () => judged.views, onSome: (stop) => judged.views.slice(0, stop) })
      const kept = shown.flatMap((view, index) => Option.toArray(Option.map(view, (each): Taken<V> => ({ view: each, at: { offset: at.offset, taken: at.taken + index + 1 } }))))
      const all = [...taken, ...kept]
      const after = Option.map(answer.next, (offset): Cursor => ({ offset, taken: 0 }))
      const stopped = Option.map(judged.stop, (stop): Cursor => ({ offset: at.offset, taken: at.taken + stop }))
      if (all.length < want && Option.isSome(stopped)) return { taken: all, rest: stopped, bounded: true, pages: pages + 1 }
      if (all.length >= want) {
        const last = all[want - 1]!
        // The page filled inside this fork page: go on after its last taken unit, if any unit or page is left.
        const left = last.at.taken < answer.units.length
        return { taken: all.slice(0, want), rest: Option.orElse(Option.filter(Option.some(last.at), () => left), () => after), bounded: false, pages: pages + 1 }
      }
      return yield* Option.match(after, {
        onNone: () => Effect.succeed({ taken: all, rest: Option.none<Cursor>(), bounded: false, pages: pages + 1 }),
        onSome: (next) => step(next, all, pages + 1),
      })
    })
  return step(from, Arr.empty(), 0)
}

/**
 * Whether a walk may have met a fork that does not page its searches (one that ignores offset and never gives next):
 * one page, no cursor, and either units dropped from it or a full page. Only then is it worth asking the fork once
 * past the end, where a fork that pages answers nothing.
 */
export const mayBeUnpaged = (walked: Walked<unknown>, units: number): boolean =>
  walked.pages === 1 && Option.isNone(walked.rest) && units > 0 && (walked.taken.length < units || units >= FORK_PAGE)

/** What a view of fork units says: each unit's view (none when it is not shown), and whether its session is in scope. */
export interface Viewed<V> {
  readonly rows: ReadonlyArray<Option.Option<V>>
  readonly kept: ReadonlyArray<boolean>
}

/** How shares judges a ranked page of sessions. */
export interface Shares<U, V, E, R> {
  /** Reads and views fork units as the caller may see them. */
  readonly view: (units: ReadonlyArray<U>) => Effect.Effect<Viewed<V>, E, R>
  /** One page of one session's own ranked matches, each its own unit, from `offset`. */
  readonly sessionPage: (unit: U, offset: number) => Effect.Effect<ForkPage<U>, E, R>
  /** How many matches the fork gave of a unit's session. */
  readonly hits: (unit: U) => number
  /** How many matches a view shows. */
  readonly shown: (row: V) => number
  /** One session's view from views of its own visible matches, best first. */
  readonly merge: (rows: Arr.NonEmptyReadonlyArray<V>) => V
  /** The session pages this call may still read (MAX_SESSION_PAGES at its start). */
  readonly budget: Ref.Ref<number>
}

interface ToppedUp<V> {
  readonly found: ReadonlyArray<V>
  readonly out: boolean
}

/** One session's visible matches in its own ranking, until SESSION_SHARE, its end, or the call's budget. */
const topUp = <U, V, E, R>(shares: Shares<U, V, E, R>, unit: U, offset: number, found: ReadonlyArray<V>): Effect.Effect<ToppedUp<V>, E, R> =>
  Effect.gen(function* () {
    const left = yield* Ref.get(shares.budget)
    if (left <= 0) return { found, out: true }
    yield* Ref.set(shares.budget, left - 1)
    const page = yield* shares.sessionPage(unit, offset)
    const viewed = yield* shares.view(page.units)
    const all = [...found, ...viewed.rows.flatMap(Option.toArray)]
    if (all.length >= SESSION_SHARE) return { found: all.slice(0, SESSION_SHARE), out: false }
    return yield* Option.match(page.next, { onNone: () => Effect.succeed({ found: all, out: false }), onSome: (next) => topUp(shares, unit, next, all) })
  })

/**
 * A ranked page of sessions as the caller sees each: a session that has any visible hit is shown with its best visible
 * ones, so a withheld hit never takes a visible hit's place. The fork gives at most SESSION_SHARE matches of a
 * session; when one of those is withheld, the session's own matches are read on (its ranking, page after page) until
 * it has SESSION_SHARE visible ones or none are left. When the call's budget ends before a session is known to have
 * one, the walk stops at it, so a cursor comes back to it.
 */
export const shares = <U, V, E, R>(units: ReadonlyArray<U>, shares: Shares<U, V, E, R>): Effect.Effect<Judged<V>, E, R> =>
  Effect.gen(function* () {
    const viewed = yield* shares.view(units)
    const step = (index: number, views: ReadonlyArray<Option.Option<V>>): Effect.Effect<Judged<V>, E, R> =>
      Effect.gen(function* () {
        if (index >= units.length) return { views, stop: Option.none<number>() }
        const unit = units[index]!
        const row = Option.flatten(Arr.get(viewed.rows, index))
        const short = Arr.get(viewed.kept, index).pipe(Option.getOrElse(() => false)) && shares.hits(unit) >= SESSION_SHARE && Option.match(row, { onNone: () => true, onSome: (each) => shares.shown(each) < shares.hits(unit) })
        if (!short) return yield* step(index + 1, [...views, row])
        const topped = yield* topUp(shares, unit, 0, [])
        const merged = Option.map(Option.liftPredicate(topped.found, Arr.isReadonlyArrayNonEmpty), shares.merge)
        // Out of budget before a visible match was read: what the ranked page showed, or a stop when it showed none.
        const best = Option.orElse(merged, () => Option.filter(row, () => topped.out))
        if (Option.isNone(best) && topped.out) return { views, stop: Option.some(index) }
        return yield* step(index + 1, [...views, best])
      })
    return yield* step(0, [])
  })
