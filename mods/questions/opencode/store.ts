// The sheets in the plugin's storage, one key per session: `session:<id>`.
// `layer` reads them through a plain view of the storage, so the laws run it
// over a stand-in; `fromContext` takes the view from the plugin context.
//
// Where it lives, in the fork: `ctx.storage` (packages/plugin/src/effect/storage.ts)
// is the global database's key-value table under a namespace made from the
// plugin id (packages/core/src/plugin/host.ts:688 `storage`), so the sheets
// outlive a restart and every directory's server reads the same ones. Its
// get, set, setIf, remove and scan never fail; `scan` pages by `next`. A sheet
// is written only through `setIf` (the fork's KV.setIf: one statement, atomic
// across connections and server processes), keyed on the `rev` kept in the
// sheet, so the tray's copy and the page's, or two servers on one host, never
// both close a question. A fork without `setIf` cannot run this plugin: its
// start fails and says so, rather than write racily.
//
// Each row's `lastAskedAt` and `asks` live in an additive sibling key
// `reask:<id>` (never inline in `session:<id>`), because the installed questions
// plugin (mods aeea1644) rewrites `session:<id>` without those fields and scans
// only `session:`. When no row has either field, `reask:<id>` is removed.
//
// ONE reading rule:
// - If `session:<id>` is absent, read EMPTY (a removed session never comes back
//   from `reask:<id>`).
// - When `reask:<id>` exists, it is the sole authority for `lastAskedAt` and
//   `asks` on every row present in `session:<id>` whose immutable `askedAt`
//   matches: closed/removed rows never come back, a fresh question after a
//   session remove never inherits stale counts, and any stale inline fields are
//   ignored because the candidate writes them only to `reask:<id>`.
// - When `reask:<id>` is absent, any inline `lastAskedAt` / `asks` on
//   `session:<id>` (from a pre-sidecar candidate store) is kept; an
//   installed-only sheet has neither and reads unchanged.
//
// `sheets` answers from memory. Every write of a sheet also counts itself in the
// key `changes`, which names the last RECENT sessions written, so a reader of
// every sheet (the tray, twice a second in each terminal) reads that one key, and
// then only the sheets written since it last looked, whoever wrote them (another
// directory's copy, another server), and those with a question open. `read` stays a read of the stored sheet: a
// decision is made on that.
import type { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Layer, Match, Option, Predicate, Record as Rec, Schema, Semaphore } from "effect"
import type { Ancestry } from "../ancestry.ts"
import { EMPTY, type Kept, openOf, type Row, Sheet } from "../question.ts"
import { QuestionStore, QuestionsUnreadable } from "../service.ts"

/** The plugin's storage, as the plugin context provides it. `set` is optional for older stand-ins. */
export interface Storage {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set?: (key: string, value: Schema.Json) => Effect.Effect<void>
  readonly setIf: (key: string, value: Schema.Json, rev?: number) => Effect.Effect<boolean>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (options: {
    readonly prefix: string
    readonly after?: string
    readonly limit?: number
  }) => Effect.Effect<{ readonly entries: ReadonlyArray<{ readonly key: string }>; readonly next?: string }>
}

export const PREFIX = "session:"
export const REASK_PREFIX = "reask:"
/** How many keys one scan asks for. */
export const PAGE = 200

/** The count of the sheets' writes, and the sessions of the last RECENT of them, the newest last. */
export const CHANGES = "changes"
const RECENT = 32
const Changes = Schema.Struct({ rev: Schema.Number, recent: Schema.Array(Schema.String) })

export const keyOf = (sessionID: string) => `${PREFIX}${sessionID}`
export const reaskKeyOf = (sessionID: string) => `${REASK_PREFIX}${sessionID}`

const ReaskEntry = Schema.Struct({
  askedAt: Schema.Number,
  lastAskedAt: Schema.optionalKey(Schema.Number),
  asks: Schema.optionalKey(Schema.Number),
})
type ReaskEntry = typeof ReaskEntry.Type

const ReaskSidecar = Schema.Struct({
  rev: Schema.Number,
  rows: Schema.Record(Schema.String, ReaskEntry),
})
type ReaskSidecar = typeof ReaskSidecar.Type

const decode = Schema.decodeUnknownEffect(Sheet)
const decodeReask = Schema.decodeUnknownEffect(ReaskSidecar)
const decodeChanges = Schema.decodeUnknownOption(Changes)
const NEVER: typeof Changes.Type = { rev: 0, recent: [] }
const decodeRev = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Number }))

/** An ancestry's JSON, with no `undefined` left in. */
const ancestryJson = (ancestry: Ancestry): Schema.Json => ({
  depth: ancestry.depth,
  chain: ancestry.chain.map(
    (link): Schema.Json => ({
      sessionID: link.sessionID,
      description: link.description,
      state: link.state,
      ...Option.match(Option.fromUndefinedOr(link.agent), { onNone: () => ({}), onSome: (agent) => ({ agent }) }),
    }),
  ),
  task: ancestry.task,
  line: ancestry.line,
})

/** The JSON a row is stored as in `session:<id>`: installed-compatible fields only, with no `undefined` left in. */
const rowJson = (row: Row): Schema.Json => {
  const json: Record<string, Schema.Json> = { id: row.id, sessionID: row.sessionID, question: row.question, assume: row.assume, askedAt: row.askedAt }
  if (row.header !== undefined) json.header = row.header
  if (row.options !== undefined)
    json.options = row.options.map((option): Schema.Json => ({
      label: option.label,
      ...Rec.getSomes({ description: Option.fromUndefinedOr(option.description) }),
      ...Rec.getSomes({ closes: Option.fromUndefinedOr(option.closes) }),
    }))
  Option.map(Option.fromUndefinedOr(row.commitment), (commitment) => (json.commitment = commitment))
  if (row.from !== undefined) json.from = { plugin: row.from.plugin, key: row.from.key }
  if (row.answered !== undefined) {
    // A question dismissed beside answers keeps its mark, so its message names it as dismissed, not answered.
    const { dismissed, ...kept } = row.answered
    json.answered = Option.match(Option.fromNullishOr(dismissed), { onNone: () => kept, onSome: (mark) => ({ ...kept, dismissed: mark }) })
  }
  // A question put to a session keeps whom, and its letter.
  Option.map(Option.fromNullishOr(row.to), (to) => (json.to = to))
  Option.map(Option.fromNullishOr(row.letter), (letter) => (json.letter = { delivery: letter.delivery, sent: letter.sent, nudge: letter.nudge }))
  // And where its asker stood in its tree (ancestry.ts); a server before it reads past the key.
  Option.map(Option.fromNullishOr(row.ancestry), (ancestry) => (json.ancestry = ancestryJson(ancestry)))
  return json
}

/** The re-ask entry for one row, or none when the row has neither `lastAskedAt` nor `asks`. */
const reaskEntryJson = (row: Row): Option.Option<ReaskEntry> => {
  const lastAskedAt = Option.fromUndefinedOr(row.lastAskedAt)
  const asks = Option.fromUndefinedOr(row.asks)
  if (Option.isNone(lastAskedAt) && Option.isNone(asks)) return Option.none()
  const withLast: ReaskEntry = Option.match(lastAskedAt, {
    onNone: (): ReaskEntry => ({ askedAt: row.askedAt }),
    onSome: (at): ReaskEntry => ({ askedAt: row.askedAt, lastAskedAt: at }),
  })
  return Option.some(
    Option.match(asks, {
      onNone: (): ReaskEntry => withLast,
      onSome: (count): ReaskEntry => ({ ...withLast, asks: count }),
    }),
  )
}

/** The map of re-ask entries for `sheet`, or none when no row has `lastAskedAt` or `asks`. */
const reaskRowsOf = (sheet: Sheet): Option.Option<Readonly<Record<string, ReaskEntry>>> => {
  const entries = sheet.rows.flatMap((row) =>
    Option.toArray(Option.map(reaskEntryJson(row), (entry): readonly [string, ReaskEntry] => [row.id, entry])),
  )
  return Option.map(Option.liftPredicate(entries, Arr.isReadonlyArrayNonEmpty), Object.fromEntries)
}

/** Strip inline `lastAskedAt` and `asks` and attach the sidecar's entry when present and matching `askedAt`. */
const applyReask = (row: Row, sidecar: ReaskSidecar): Row => {
  const { lastAskedAt: _inlineLast, asks: _inlineAsks, ...base } = row
  const entry = Option.filter(Rec.get(sidecar.rows, row.id), (each) => each.askedAt === row.askedAt)
  return Option.match(entry, {
    onNone: () => base,
    onSome: (each) => {
      const withLast = Option.match(Option.fromUndefinedOr(each.lastAskedAt), {
        onNone: () => base,
        onSome: (lastAskedAt): Row => ({ ...base, lastAskedAt }),
      })
      return Option.match(Option.fromUndefinedOr(each.asks), {
        onNone: () => withLast,
        onSome: (asks): Row => ({ ...withLast, asks }),
      })
    },
  })
}

/** Persist `reask:<sessionID>` (using `storage.set` when present, else CAS through `setIf`). */
const writeReask = (storage: Storage, sessionID: string, rows: Option.Option<Readonly<Record<string, ReaskEntry>>>): Effect.Effect<void> => {
  const key = reaskKeyOf(sessionID)
  return Option.match(rows, {
    onNone: () => storage.remove(key),
    onSome: (entries) =>
      Option.match(Option.fromUndefinedOr(storage.set), {
        onSome: (set) => set(key, { rev: 1, rows: entries }),
        onNone: () =>
          Effect.gen(function* () {
            for (let attempt = 0; attempt < 16; attempt++) {
              const current = yield* storage.get(key)
              const existing = Option.fromUndefinedOr(current)
              if (Option.isNone(existing)) {
                if (yield* storage.setIf(key, { rev: 1, rows: entries })) return
              } else {
                const decodedRev = decodeRev(existing.value)
                const storedRev = Option.getOrElse(Option.map(decodedRev, (each) => each.rev), () => 0)
                if (yield* storage.setIf(key, { rev: storedRev + 1, rows: entries }, storedRev)) return
                if (Option.isNone(decodedRev)) yield* storage.remove(key)
              }
            }
          }),
      }),
  })
}

/** Read `reask:<sessionID>` and merge it into `sheet` by the one reading rule. */
const withReask = (storage: Storage, sessionID: string, sheet: Sheet): Effect.Effect<Sheet, QuestionsUnreadable> =>
  storage.get(reaskKeyOf(sessionID)).pipe(
    Effect.flatMap((raw) =>
      Option.match(Option.fromUndefinedOr(raw), {
        onNone: () => Effect.succeed(sheet),
        onSome: (value) =>
          decodeReask(value).pipe(
            Effect.map((sidecar) => ({ ...sheet, rows: sheet.rows.map((row) => applyReask(row, sidecar)) })),
            Effect.mapError((error) => new QuestionsUnreadable({ message: `the re-ask state of ${sessionID} does not read: ${error.message}` })),
          ),
      }),
    ),
  )

/** The JSON a kept answer is stored as: its id, question, answer and time, and its commitment and closing pick when it has them. */
const keptJson = (kept: Kept): Schema.Json => ({
  id: kept.id,
  question: kept.question,
  answer: kept.answer,
  at: kept.at,
  ...Rec.getSomes({ commitment: Option.fromUndefinedOr(kept.commitment) }),
  ...Rec.getSomes({ closes: Option.fromUndefinedOr(kept.closes) }),
})

/** The sheet's JSON: its counter, rows and rev, and its kept answers when it has any. */
const jsonOf = (sheet: Sheet, rev: number): Schema.Json => {
  const base = { next: sheet.next, rows: sheet.rows.map(rowJson), rev }
  return Option.match(Option.filter(Option.fromUndefinedOr(sheet.kept), Arr.isReadonlyArrayNonEmpty), {
    onNone: () => base,
    onSome: (kept) => ({ ...base, kept: kept.map(keptJson) }),
  })
}

export const layer = (storage: Storage) => {
  /** The kept count; none before the first write. */
  const changes = Effect.map(storage.get(CHANGES), (value) =>
    Option.map(Option.fromUndefinedOr(value), (stored) => Option.getOrElse(decodeChanges(stored), () => NEVER)))
  /** Count a write of `sessionID`'s sheet, after it: a reader that sees the count sees the write. */
  const changed = (sessionID: string) =>
    Effect.gen(function* () {
      while (true) {
        const before = yield* changes
        const { rev, recent } = Option.getOrElse(before, () => NEVER)
        const next = { rev: rev + 1, recent: [...recent, sessionID].slice(-RECENT) }
        if (yield* Option.match(before, { onNone: () => storage.setIf(CHANGES, next), onSome: () => storage.setIf(CHANGES, next, rev) })) return
        yield* Effect.yieldNow
      }
    })
  const sessions = Effect.gen(function* () {
    const found: Array<string> = []
    let after = Option.none<string>()
    do {
      const page = yield* storage.scan({ prefix: PREFIX, ...Option.match(after, { onNone: () => ({}), onSome: (key) => ({ after: key }) }), limit: PAGE })
      for (const entry of page.entries) found.push(entry.key.slice(PREFIX.length))
      after = Option.fromUndefinedOr(page.next)
    } while (Option.isSome(after))
    return found
  })
  const read = (sessionID: string): Effect.Effect<Sheet, QuestionsUnreadable> =>
      storage.get(keyOf(sessionID)).pipe(
        Effect.flatMap((value) =>
          value === undefined
            ? Effect.succeed(EMPTY)
            : decode(value).pipe(
                Effect.map((sheet) => ({ ...sheet, rev: Option.getOrElse(Option.fromUndefinedOr(sheet.rev), () => 0) })),
                Effect.mapError((error) => new QuestionsUnreadable({ message: `the questions of ${sessionID} do not read: ${error.message}` })),
                Effect.flatMap((sheet) => withReask(storage, sessionID, sheet)),
              ),
        ),
      )
  /** The sheets that read, by session, as of the write counted `rev`; -1: none read yet. */
  const seen = { rev: -1, sheets: new Map<string, Sheet>() }
  const looking = Semaphore.makeUnsafe(1)
  return Layer.succeed(QuestionStore, QuestionStore.of({
    read,
    writeIf: (sessionID, sheet, rev) =>
      Effect.gen(function* () {
        const wrote = yield* Option.match(rev, {
          onNone: () => storage.setIf(keyOf(sessionID), jsonOf(sheet, 1)),
          onSome: (read) => storage.setIf(keyOf(sessionID), jsonOf(sheet, read + 1), read),
        })
        if (!wrote) return false
        yield* writeReask(storage, sessionID, reaskRowsOf(sheet))
        yield* changed(sessionID)
        return true
      }).pipe(Effect.uninterruptible),
    replace: (sessionID, sheet) =>
      Effect.gen(function* () {
        const key = keyOf(sessionID)
        const current = yield* storage.get(key)
        // Past both the rev stored and the one the sheet was read at, so a rev read before a wipe never matches the rebuild.
        const stored = Option.match(Option.flatMap(Option.fromUndefinedOr(current), decodeRev), { onNone: () => 0, onSome: (each) => each.rev })
        const nextRev = Math.max(stored, Option.getOrElse(Option.fromUndefinedOr(sheet.rev), () => 0)) + 1
        const payload = jsonOf(sheet, nextRev)
        yield* Option.match(Option.fromUndefinedOr(storage.set), {
          onSome: (set) => set(key, payload),
          onNone: () => Effect.andThen(storage.remove(key), storage.setIf(key, payload)),
        })
        yield* writeReask(storage, sessionID, reaskRowsOf(sheet))
        yield* changed(sessionID)
      }).pipe(Effect.uninterruptible),
    remove: (sessionID) =>
      storage.remove(keyOf(sessionID)).pipe(Effect.andThen(storage.remove(reaskKeyOf(sessionID))), Effect.andThen(changed(sessionID)), Effect.uninterruptible),
    sessions,
    sheets: Semaphore.withPermit(
      looking,
      Effect.gen(function* () {
        const now = Option.getOrElse(yield* changes, () => NEVER)
        const since = now.rev - seen.rev
        const listed = seen.rev < 0 || since < 0 || since > now.recent.length
        // A sheet with a question still open is read each time, and they are few: an older build that shares the storage
        // answers it, or asks beside it, and counts nothing.
        const open = [...seen.sheets].flatMap(([sessionID, sheet]) => Arr.filter([sessionID], () => openOf(sheet.rows).length > 0))
        const written = yield* Match.value(listed).pipe(
          Match.when(true, () => sessions),
          Match.orElse(() => Effect.succeed(Arr.dedupe([...open, ...now.recent.slice(now.recent.length - since)]))),
        )
        const found = yield* Effect.forEach(written, (sessionID) => Effect.map(Effect.option(read(sessionID)), (sheet) => [sessionID, sheet] as const))
        if (listed) seen.sheets.clear()
        for (const [sessionID, sheet] of found)
          Option.match(Option.filter(sheet, (each) => each !== EMPTY), {
            onNone: () => void seen.sheets.delete(sessionID),
            onSome: (each) => void seen.sheets.set(sessionID, each),
          })
        seen.rev = now.rev
        return [...seen.sheets]
      }),
    ),
  }))
}

/** A fork whose storage has no `setIf` (older than this plugin): the plugin does not start, and says why. */
export class NoConditionalWrite extends Schema.TaggedError<NoConditionalWrite>()("NoConditionalWrite", { message: Schema.String }) {}

/** The sheets in the plugin context's storage; a fork without `storage.setIf` fails the plugin's start. */
export const fromContext = (ctx: Plugin.Context): Layer.Layer<QuestionStore, NoConditionalWrite> =>
  // The types say it is there; an older fork's storage, loaded under them, has none.
  Option.match(Option.liftPredicate(ctx.storage, (storage) => Predicate.isFunction(storage.setIf)), {
    onSome: layer,
    onNone: () =>
      Layer.effect(
        QuestionStore,
        Effect.fail(new NoConditionalWrite({ message: "questions: this OpenCode build has no storage.setIf, so an answer cannot close its question once; install the fork built with the dotfiles that need it" })),
      ),
  })
