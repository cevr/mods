// The session's log as a compaction's checkpoint reads it, at a cost that does not grow with the session.
//
// A checkpoint needs two things of the log: what ended since the checkpoint before, and what is open now, which any
// turn of the session may have opened. The first is read from that checkpoint on. For the second, each session keeps
// what its log up to a checkpoint left open (checkpoint.ts carriedOf) in the shared store, with the turn it stands at;
// the log after that turn, put behind it, gives the state sections the whole log gives. It is a cache of the log and
// of nothing else: a session with none, or one whose turn was reverted, is read from its first turn.
//
// advance moves it to a checkpoint, a batch of pages at a time, each batch written by compare-and-set: a long session
// met for the first time is read once, outside any compaction, and a cut keeps the batches written.
import { Effect, Fiber, Option, Result, Schema, type Scope } from "effect"
import type { SharedStore } from "./cache.ts"
import { carriedOf } from "./checkpoint.ts"
import { logOf, type LogEntry, type LogUnread, type RawReader, readSpan } from "./scanner.ts"

/** The shared store's run of what each session's log left open: one key per session, its id. */
export const CARRIED_RUN = "logcarried"

/** The pages one write of advance covers: 1,000 turns. */
const BATCH_PAGES = 20
const EVERY_PAGE = Number.POSITIVE_INFINITY

const Carried = Schema.Struct({
  version: Schema.Literal(1),
  /** The last turn it covers. */
  cursor: Schema.String,
  entries: Schema.Array(Schema.Struct({ turn: Schema.String, record: Schema.Json })),
})
const decodeCarried = Schema.decodeUnknownOption(Carried)
const encodeCarried = Schema.encodeSync(Carried)

interface Base {
  readonly rev: number
  readonly cursor: Option.Option<string>
  readonly entries: ReadonlyArray<LogEntry>
}

const load = (store: SharedStore, sessionID: string): Effect.Effect<Base> =>
  Effect.map(store.get(CARRIED_RUN, sessionID), (entry) =>
    Option.match(Option.flatMap(entry.value, decodeCarried), {
      onNone: (): Base => ({ rev: entry.rev, cursor: Option.none(), entries: [] }),
      onSome: (carried): Base => ({ rev: entry.rev, cursor: Option.some(carried.cursor), entries: carried.entries }),
    }),
  )

const fromStart = (base: Base): Base => ({ ...base, cursor: Option.none(), entries: [] })

/** Whether a read failed because base stands at a turn the session no longer has. */
const reverted = (base: Base, unread: LogUnread): boolean => unread.missing === "message" && Option.isSome(base.cursor)

/**
 * Moves what sessionID's log left open to the checkpoint until (the id of its compaction), from where it stands. The
 * turns before a completed compaction are settled, so none is read again. An until the log does not hold is never
 * written past: the batch that meets the log's end without it is dropped.
 */
export const advance = Effect.fn("SessionLog.advance")(function* (store: SharedStore, reader: RawReader, sessionID: string, until: string) {
  const state = { base: yield* load(store, sessionID), done: false }
  while (!state.done && !Option.contains(state.base.cursor, until)) {
    const base = state.base
    const read = yield* Effect.result(readSpan(reader, sessionID, { after: base.cursor, until: Option.some(until), pages: BATCH_PAGES }))
    if (Result.isFailure(read)) {
      if (!reverted(base, read.failure)) return yield* read.failure
      state.base = fromStart(base)
      continue
    }
    const { cursor, entries, more, reached } = read.success
    if (Option.isNone(cursor) || (!reached && !more)) {
      state.done = true
      continue
    }
    const next = { version: 1 as const, cursor: cursor.value, entries: carriedOf(sessionID, [...base.entries, ...entries]) }
    const wrote = yield* store.setIf(CARRIED_RUN, sessionID, encodeCarried(next), base.rev)
    // A write that lost to another's goes on from what that one wrote.
    state.base = { rev: wrote.rev, cursor, entries: next.entries }
    if (!wrote.ok) state.base = yield* load(store, sessionID)
  }
})

/** Drops what is kept of a removed session. */
export const forget = (store: SharedStore, sessionID: string): Effect.Effect<void> => store.remove(CARRIED_RUN, sessionID)

/** A session's log, being read. */
export interface SessionLog {
  /** What the log left open at the turn it is kept at, and every entry since: enough for the state sections. */
  readonly records: Effect.Effect<ReadonlyArray<LogEntry>, string>
  /** Every entry after the checkpoint before (none: the whole log). */
  readonly since: (previous: Option.Option<string>) => Effect.Effect<ReadonlyArray<LogEntry>, string>
}

const sameTurn = Option.makeEquivalence((left: string, right: string) => left === right)

/**
 * Starts reading sessionID's log from where it is kept, in the scope given. With the kept turn at the checkpoint
 * before, as advance leaves it, both answers are the one read after it.
 */
export const open = Effect.fn("SessionLog.open")(function* (store: SharedStore, reader: RawReader, sessionID: string): Effect.fn.Return<SessionLog, never, Scope.Scope> {
  const kept = yield* Effect.forkScoped(load(store, sessionID))
  const reading = yield* Effect.forkScoped(
    Effect.gen(function* () {
      const base = yield* Fiber.join(kept)
      const tailOf = (from: Base) => Effect.map(readSpan(reader, sessionID, { after: from.cursor, until: Option.none(), pages: EVERY_PAGE }), (read) => ({ base: from, tail: read.entries }))
      return yield* Effect.catchIf(tailOf(base), (unread) => reverted(base, unread), () => tailOf(fromStart(base)))
    }).pipe(Effect.mapError((unread) => unread.reason)),
  )
  return {
    records: Effect.map(Fiber.join(reading), ({ base, tail }) => [...base.entries, ...tail]),
    since: (previous) =>
      Effect.flatMap(Fiber.join(kept), (base) => {
        if (sameTurn(base.cursor, previous)) return Effect.map(Fiber.join(reading), (read) => read.tail)
        return logOf(reader, sessionID, previous)
      }),
  }
})
