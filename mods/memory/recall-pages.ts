// A search's pages over the fork's ranked pages (its paging contract: `offset` counts ranked units, sessions, or one
// session's matches when it is searched alone; `next` is there only while more units exist). What the caller may
// not see is dropped after the fork ranked it (the scope rule, the withhold rule), so a fork page can hold no visible
// unit at all: a search keeps asking for the fork's next page until its own page is full or the ranking ends, at most
// MAX_FORK_PAGES pages a call. Its cursor is the fork's offset of a page and how many of that page's units it took,
// so walking its cursors gives every visible unit once and none twice. When the bound ends a call, the answer says
// more may match and gives the cursor, never a silent empty; and it never counts what it dropped.
import { Array as Arr, Effect, Option, Schema } from "effect"

/** The fork's page size this walk asks for; constant, so a cursor's offset and count name the same units again. */
export const FORK_PAGE = 20

/** The most fork pages one call reads. */
export const MAX_FORK_PAGES = 5

/** Where a search goes on: the fork's offset of a page, and how many of that page's units were taken from it. */
export interface Cursor {
  readonly offset: number
  readonly taken: number
}

export const START: Cursor = { offset: 0, taken: 0 }

const CursorText = Schema.TemplateLiteralParser([Schema.Int, ".", Schema.Int])

/** A cursor as the answer gives it: `<offset>.<taken>`. */
export const cursorText = (cursor: Cursor): string => `${cursor.offset}.${cursor.taken}`

/** A cursor the caller passed back; none when it is not one this walk wrote. */
export const parseCursor = (text: string): Option.Option<Cursor> =>
  Option.filter(
    Option.map(Schema.decodeUnknownOption(CursorText)(text), ([offset, , taken]) => ({ offset, taken })),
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
  visible: (units: ReadonlyArray<U>) => Effect.Effect<ReadonlyArray<Option.Option<V>>, E, R>,
): Effect.Effect<Walked<V>, E, R> => {
  const step = (at: Cursor, taken: ReadonlyArray<Taken<V>>, pages: number): Effect.Effect<Walked<V>, E, R> =>
    Effect.gen(function* () {
      if (pages >= MAX_FORK_PAGES) return { taken, rest: Option.some(at), bounded: taken.length < want, pages }
      const answer = yield* page(at.offset, FORK_PAGE)
      const units = answer.units.slice(at.taken)
      const shown = yield* visible(units)
      const kept = shown.flatMap((view, index) => Option.toArray(Option.map(view, (each): Taken<V> => ({ view: each, at: { offset: at.offset, taken: at.taken + index + 1 } }))))
      const all = [...taken, ...kept]
      const after = Option.map(answer.next, (offset): Cursor => ({ offset, taken: 0 }))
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
