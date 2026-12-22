// What a session was already shown, so a long run of lines it reads again is one line in the new answer. History is
// never edited (that keeps the cached prefix whole): only the answer being made changes. A run is replaced at most
// once; printed again after that it is whole, so a reader who no longer has the lines gets them with one more call.
// The record is hashes in memory, bounded. A lost record means only that text is shown again.
// The order of an answer and a reset is Shown.tla.
import { Option } from "effect"

/** The fewest lines and characters a run is replaced from. */
export const RUN_LINES = 10
export const RUN_CHARS = 500
/** The most lines a session's record holds; past it the oldest answers go first. */
export const MAX_SHOWN_LINES = 20_000
/** The earlier answers a run is looked for in, newest first, when several hold its first lines. */
const CANDIDATES = 4

/** One answer as the session read it: each line's hash, and each `RUN_LINES` lines from there on as one hash. */
interface Page {
  readonly lines: ReadonlyArray<number>
  readonly windows: ReadonlyArray<number>
}

/** What a session was shown since its last reset. */
export interface Shown {
  /** Its answers, oldest first. */
  readonly pages: ReadonlyArray<Page>
  /** The windows of the runs already replaced: a line in one of them is always shown. */
  readonly spent: ReadonlySet<number>
}

export const nothingShown: Shown = { pages: [], spent: new Set() }

/** A run of the text's lines that one line stands for: `from` up to, not with, `to`. */
export interface Run {
  readonly from: number
  readonly to: number
}

/** A 53-bit hash of `text` (cyrb53). */
const hashOf = (text: string): number => {
  let high = 0xdeadbeef
  let low = 0x41c6ce57
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    high = Math.imul(high ^ code, 2654435761)
    low = Math.imul(low ^ code, 1597334677)
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909)
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909)
  return 4294967296 * (2097151 & low) + (high >>> 0)
}

const pageOf = (text: ReadonlyArray<string>): Page => {
  const lines = text.map(hashOf)
  const windows: Array<number> = []
  for (let at = 0; at + RUN_LINES <= lines.length; at++) windows.push(hashOf(lines.slice(at, at + RUN_LINES).join(",")))
  return { lines, windows }
}

/** The line that stands for a run: its first and last line, and how many it was. */
export const shownNote = (first: string, last: string, count: number): string =>
  `${first} … ${last} [${count} lines, shown earlier in this session; print them again to see them]`

/** A place in an earlier answer. */
interface Place {
  readonly page: Page
  readonly at: number
}

/** Where each window of `page` was shown: its first place in each of the newest answers that hold it. */
const placesOf = (pages: ReadonlyArray<Page>, page: Page) => {
  const places = new Map<number, Array<Place>>(page.windows.map((window) => [window, []]))
  for (const earlier of pages.toReversed()) {
    earlier.windows.forEach((window, at) => {
      for (const found of Option.toArray(Option.fromUndefinedOr(places.get(window)))) {
        if (found.length < CANDIDATES && found.at(-1)?.page !== earlier) found.push({ page: earlier, at })
      }
    })
  }
  return places
}

/** The end of the longest run from line `from` of `page` that one of `places` holds, none of its lines in `whole`; `from` when none does. */
const longestFrom = (page: Page, from: number, places: ReadonlyArray<Place>, whole: ReadonlySet<number>): number => {
  let to = from
  for (const place of places) {
    let end = from
    while (end < page.lines.length && !whole.has(end) && page.lines[end] === place.page.lines[place.at + end - from]) end++
    to = Math.max(to, end)
  }
  return to
}

/** A text as the session is to read it, the runs one line now stands for, and the record that knows they were replaced. */
export interface Once {
  readonly text: string
  readonly runs: ReadonlyArray<Run>
  readonly shown: Shown
}

/**
 * `text` with each long run of lines the session was shown, in one earlier answer and not replaced since, as one line
 * (`shownNote`); the runs it replaced; and the record that knows they were. The answer itself is recorded with
 * `showed`, once it is cut to what the session reads.
 */
export const showOnce = (shown: Shown, text: string): Once => {
  const lines = text.split("\n")
  if (shown.pages.length === 0 || lines.length < RUN_LINES || text.length < RUN_CHARS) return { text, runs: [], shown }
  const page = pageOf(lines)
  const places = placesOf(shown.pages, page)
  const spent = new Set(shown.spent)
  // The lines of a run replaced before: they are shown, whatever stands around them now.
  const whole = new Set<number>()
  const keepWhole = (from: number) => {
    for (let at = from; at < page.windows.length; at++) {
      if (spent.has(page.windows[at]!)) for (let line = at; line < at + RUN_LINES; line++) whole.add(line)
    }
  }
  keepWhole(0)
  /** Where each line starts in the text, and past the end: `chars` reads a run's length from it. */
  const starts = [0]
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1)
  const chars = (from: number, to: number) => starts[to]! - starts[from]! - 1

  const runs: Array<Run> = []
  const out: Array<string> = []
  /** The end of the shortest run from the line that is long enough. */
  let least = 0
  let at = 0
  while (at < lines.length) {
    least = Math.max(least, at + RUN_LINES)
    while (least < lines.length && chars(at, least) < RUN_CHARS) least++
    // From here on no run is long enough.
    if (least > lines.length || chars(at, least) < RUN_CHARS) break
    const to = longestFrom(page, at, places.get(page.windows[at]!) ?? [], whole)
    const note = shownNote(lines[at]!, lines[Math.max(at, to - 1)]!, to - at)
    // A run that would be spent past the bound is shown: only a remembered replacement keeps "at most once".
    if (to < least || note.length >= chars(at, to) || spent.size + to - at > MAX_SHOWN_LINES) {
      out.push(lines[at]!)
      at++
      continue
    }
    for (let window = at; window + RUN_LINES <= to; window++) spent.add(page.windows[window]!)
    keepWhole(at + 1)
    out.push(note)
    runs.push({ from: at, to })
    at = to
  }
  if (runs.length === 0) return { text, runs, shown }
  return { text: [...out, ...lines.slice(at)].join("\n"), runs, shown: { pages: shown.pages, spent } }
}

/** The record with an answer as the session read it: the oldest answers go when it is past `MAX_SHOWN_LINES`. */
export const showed = (shown: Shown, text: string): Shown => {
  const pages = [...shown.pages, pageOf(text.split("\n"))]
  let held = pages.reduce((sum, page) => sum + page.lines.length, 0)
  let dropped = 0
  while (held > MAX_SHOWN_LINES) {
    held -= pages[dropped]!.lines.length
    dropped++
  }
  return { pages: pages.slice(dropped), spent: shown.spent }
}
