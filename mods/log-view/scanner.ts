// LV-3: the cache rebuilt from the session log (mods/log-view/SPEC.md, section LV-3; plan 7.3, 7.4 i and ii).
//
// One scan lists the project's sessions through the memory plugin's raw read (cmd/memory/recall.ts RAW), reads each
// from the cursor the cache holds for it (its last turn folded) with direction "after" and full, takes the LogRecord v1
// entries every settled call's and message's metadata carries, and commits the result by compare-and-set: each
// session's cursor and records move together in one write, so a scan cut anywhere neither loses nor doubles a record,
// and a scan that lost the compare-and-set starts again from what the winner wrote. The records of a session are kept
// once per retry key (the key every fold drops a retry by), so folding them again changes nothing, and only those its
// fold still reads (stores-fold.ts liveRecords): a queue or question sheet written whole again leaves its older copies,
// so the cache stays the size of the stores, not of how often they were rewritten.
//
// What the cache answers (cachedStores) is foldStores over every session's records and every tombstone's units. A
// session the log no longer holds leaves the cache at the next scan; archiveSession keeps its live units first, in a
// tombstone of its own key (run tombstone, key the session id) that no scan or wipe removes.
//
// A fork without the read patch answers a full read with no metadata on any call or message: a scan that read settled
// calls and met no metadata at all answers "cannot rebuild" and writes nothing, so a cache is never emptied by it.
import { Array as Arr, Cause, Data, Effect, Option, Order, Result, Schema } from "effect"
import type { SharedStore } from "./cache.ts"
import { orderedLogRecords, retryKeyOf } from "./lv2-fold.ts"
import * as RecordMod from "./record.ts"
import { foldStores, liveRecords, type StoresFromLog } from "./stores-fold.ts"

/** The shared store's run of the cache, and its key: one value, so a scan's cursors and records commit together. */
export const SCAN_RUN = "logview"
export const SCAN_KEY = "log"
/** The run of the tombstones: one key per removed session, its id. */
export const TOMBSTONE_SCAN_RUN = "tombstone"

/** The most turns one read answers (the fork's read clamps limit to 50). */
const PAGE = 50
/** The most sessions one listing answers (the fork's search clamps limit to 100). */
const LIST_PAGE = 100
/** The most listing pages a scan reads: 100,000 sessions. */
const LIST_PAGES = 1000
/** The most pages a scan reads of one session in one go: 5,000,000 turns. */
const READ_PAGES = 100_000
/** How often a scan starts again after it lost the compare-and-set to another scan. */
const ATTEMPTS = 16
/** The statuses of a unit still live: the ledger's open and accepted (cmd/orchestrate/checkpoint-rows.ts). */
const LIVE: ReadonlyArray<string> = ["open", "accepted"]
/** The statuses of a call that will not change any more: its metadata is final. */
const SETTLED: ReadonlyArray<string> = ["completed", "error"]

// ── The plugin-side raw read ──

/** The fork's read input (core session/search.ts ReadInput). */
export interface RawReadInput {
  readonly sessionID: string
  readonly messageID?: string
  readonly direction?: "around" | "before" | "after"
  readonly limit?: number
  readonly full?: boolean
}

/** The fork's search input (core tool/plugin/session-search.ts SearchInput): no query lists sessions. */
export interface RawSearchInput {
  readonly query?: string
  readonly scope?: "project" | "all"
  readonly subagents?: boolean
  readonly limit?: number
  readonly offset?: number
}

/** The plugin-side raw read: cmd/memory's RAW methods, each answering the fork's own output. */
export interface RawReader {
  readonly sessionReadRaw: (input: RawReadInput) => Effect.Effect<Schema.Json, unknown>
  readonly sessionSearchRaw: (input: RawSearchInput) => Effect.Effect<Schema.Json, unknown>
}

const JsonSchema = { type: "object" } as const

/**
 * The memory plugin's raw read (cmd/memory/recall.ts keeps the same definition as `RAW`): the fork's session read and
 * search, uncut and unmasked, for any session. An RPC between plugins, never a tool. A read of a session the fork does
 * not hold fails "session.not_found"; one whose anchor is no turn of the session, "message.not_found".
 */
export const RAW = {
  id: "dotfiles-opencode.memory.raw",
  methods: {
    sessionReadRaw: { input: JsonSchema, output: JsonSchema, errors: { "session.not_found": JsonSchema, "message.not_found": JsonSchema, "read.failed": JsonSchema } },
    sessionSearchRaw: { input: JsonSchema, output: JsonSchema, errors: { "read.failed": JsonSchema } },
  },
  events: {},
} as const

/** Orchestrate's archive, for the retention sweep: a session about to be removed keeps its live units first. */
export const ARCHIVE = {
  id: "dotfiles-opencode.orchestrate.archive",
  methods: { archive: { input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] }, output: JsonSchema } },
  events: {},
} as const

// ── The stored shapes ──

const ScanSession = Schema.Struct({
  /** The last turn folded. */
  cursor: Schema.String,
  parentID: Schema.optionalKey(Schema.String),
  /** The LogRecord v1 entries of the session's log up to the cursor, once per retry key, in the order written. */
  records: Schema.Array(Schema.Json),
})
type ScanSession = typeof ScanSession.Type

/** The cache: every session of the log that has a turn, by id. */
export const ScanSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  sessions: Schema.Record(Schema.String, ScanSession),
})
export type ScanSnapshot = typeof ScanSnapshot.Type

const ClosedUnit = Schema.Struct({ id: Schema.String, phase: Schema.String, at: Schema.String })

/**
 * A removed session's tombstone: a unit.rows record per unit of it that was live when it went (its row and time as
 * the log last had them, so a later record that closes the unit wins), and for a swept root the units that were
 * closed (id, final phase, closing time) as a summary nothing folds.
 */
export const SessionTombstone = Schema.Struct({
  version: Schema.Literal(2),
  sessionID: Schema.String,
  units: Schema.Array(Schema.Json),
  closed: Schema.optionalKey(Schema.Array(ClosedUnit)),
})
export type SessionTombstone = typeof SessionTombstone.Type

const decodeSnapshot = Schema.decodeUnknownOption(ScanSnapshot)
const decodeTombstone = Schema.decodeUnknownOption(SessionTombstone)
const asJson = Schema.decodeUnknownSync(Schema.Json)
const encodeSnapshot = (snapshot: ScanSnapshot): Schema.Json => asJson(Schema.encodeSync(ScanSnapshot)(snapshot))
const encodeTombstone = (tombstone: SessionTombstone): Schema.Json => asJson(Schema.encodeSync(SessionTombstone)(tombstone))
const encodeText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

// ── The fork's answers ──

const Listed = Schema.Struct({
  sessions: Schema.Array(Schema.Struct({ sessionID: Schema.String, parentID: Schema.optionalKey(Schema.String) })),
  next: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})
const Metadata = Schema.Record(Schema.String, Schema.Json)
const RawCall = Schema.Struct({ status: Schema.String, metadata: Schema.optionalKey(Metadata) })
const RawTurn = Schema.Struct({ messageID: Schema.String, calls: Schema.optionalKey(Schema.Array(Schema.Unknown)), metadata: Schema.optionalKey(Metadata) })
const RawPage = Schema.Struct({ newer: Schema.optionalKey(Schema.String), messages: Schema.Array(RawTurn) })
const decodeListed = Schema.decodeUnknownOption(Listed)
const decodeCall = Schema.decodeUnknownOption(RawCall)
const decodePage = Schema.decodeUnknownOption(RawPage)
const decodeTagged = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))
const decodeTyped = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }))

/** Why a scan stopped without writing. */
export class ScanStopped extends Data.TaggedError("LogView.ScanStopped")<{ readonly reason: string }> {}

/** What a read failure says of its session: gone, an anchor that is no turn of it, or anything else. */
type Missing = "session" | "message" | "other"

const missingOf = (named: string): Missing => {
  if (named === "Session.MessageNotFoundError" || named === "message.not_found") return "message"
  if (named === "Session.NotFoundError" || named === "session.not_found") return "session"
  return "other"
}

/** What a read's failure is called: its tag, or the type an RPC gives it. */
const namedOf = <F>(failure: F): Option.Option<string> => Option.orElse(Option.map(decodeTagged(failure), (each) => each._tag), () => Option.map(decodeTyped(failure), (each) => each.type))

/** The records a call's or a message's metadata carries: record, then records (envelope.ts withRecords; a kernel cell's records). */
const recordsIn = (metadata: Readonly<Record<string, Schema.Json>>): ReadonlyArray<Schema.Json> => [
  ...Option.toArray(Option.fromUndefinedOr(metadata["record"])),
  ...Option.getOrElse(Option.filter(Option.fromUndefinedOr(metadata["records"]), (each): each is ReadonlyArray<Schema.Json> => Array.isArray(each)), (): ReadonlyArray<Schema.Json> => []),
]

/** What a scan read of one session: its turns' records, the last turn it may stand on, and what tells the read patch. */
interface Read {
  readonly gone: boolean
  /** The read started from the first turn: the cursor was no turn of the session any more. */
  readonly restarted: boolean
  readonly cursor: Option.Option<string>
  readonly records: ReadonlyArray<Schema.Json>
  /** Settled calls read, and how many of them or of the turns carried metadata. */
  readonly calls: number
  readonly tagged: number
}

/** A turn's records and whether it is settled: a turn with a call still running is read again next scan. */
const turnOf = (turn: typeof RawTurn.Type) => {
  const calls = Option.getOrElse(Option.fromUndefinedOr(turn.calls), (): ReadonlyArray<unknown> => []).flatMap((call) => Option.toArray(decodeCall(call)))
  const unsettled = calls.some((call) => !SETTLED.includes(call.status))
  const settled = calls.filter((call) => SETTLED.includes(call.status))
  const metadata = [...settled.flatMap((call) => Option.toArray(Option.fromUndefinedOr(call.metadata))), ...Option.toArray(Option.fromUndefinedOr(turn.metadata))]
  return { unsettled, calls: settled.length, tagged: metadata.length, records: metadata.flatMap(recordsIn) }
}

/** One session read from cursor to its last settled turn, a page of PAGE turns at a time. */
const readSession = Effect.fn("LogViewScan.readSession")(function* (reader: RawReader, sessionID: string, from: Option.Option<string>) {
  const state = { anchor: from, restarted: false, calls: 0, tagged: 0, pages: 0, done: false }
  const records: Array<Schema.Json> = []
  while (!state.done && state.pages < READ_PAGES) {
    state.pages += 1
    const input: RawReadInput = { sessionID, direction: "after", limit: PAGE, full: true, ...Option.match(state.anchor, { onNone: () => ({}), onSome: (messageID) => ({ messageID }) }) }
    const answer = yield* Effect.result(reader.sessionReadRaw(input))
    if (Result.isFailure(answer)) {
      const missing = missingOf(Option.getOrElse(namedOf(answer.failure), () => ""))
      if (missing === "session") return { gone: true, restarted: false, cursor: Option.none(), records: [], calls: 0, tagged: 0 } satisfies Read
      if (missing === "message" && Option.isSome(state.anchor) && !state.restarted) {
        state.anchor = Option.none()
        state.restarted = true
        records.splice(0, records.length)
        continue
      }
      return yield* new ScanStopped({ reason: "the read of " + sessionID + " failed (" + missing + ")" })
    }
    const page = yield* Option.match(decodePage(answer.success), {
      onNone: () => Effect.fail(new ScanStopped({ reason: "the read of " + sessionID + " answered in a form the scan does not read" })),
      onSome: Effect.succeed,
    })
    for (const raw of page.messages) {
      const turn = turnOf(raw)
      if (turn.unsettled) {
        state.done = true
        break
      }
      records.push(...turn.records)
      state.calls += turn.calls
      state.tagged += turn.tagged
      state.anchor = Option.some(raw.messageID)
    }
    if (Option.isNone(Option.fromUndefinedOr(page.newer)) || page.messages.length === 0) state.done = true
  }
  return { gone: false, restarted: state.restarted, cursor: state.anchor, records, calls: state.calls, tagged: state.tagged } satisfies Read
})

/** The metadata of the fork's letter of a subagent's end to its parent (core session/subagent-completion.ts): its child, agent and end state. */
const SubagentLetter = Schema.Struct({ source: Schema.Literal("subagent"), childID: Schema.String, agent: Schema.String, state: Schema.String })
const decodeSubagentLetter = Schema.decodeUnknownOption(SubagentLetter)
/** A digest's metadata: several results the fork gave the parent as one message, each with the metadata it had alone. */
const decodeDigest = Schema.decodeUnknownOption(Schema.Struct({ results: Schema.Array(Schema.Struct({ metadata: Schema.optionalKey(Schema.Json) })) }))
const decodeSynthetic = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal("synthetic"), time: Schema.String, metadata: Schema.Json }))
const decodeEnd = Schema.decodeUnknownOption(Schema.Struct({ t: Schema.Literal("subagent.end"), childID: Schema.String }))
/** The child a subagent.end record ends; none for any other record. */
const endedChild = (record: Schema.Json): string => Option.getOrElse(Option.map(decodeEnd(record), (end) => end.childID), () => "")
const decodeMessages = Schema.decodeUnknownOption(Schema.Struct({ messages: Schema.Array(Schema.Json) }))

/**
 * The subagents' ends a message holds: the fork's letter to the parent IS the end (it is sent once the child is
 * completed, failed or cancelled), so it reads as the subagent.end it is; nothing is written. A digest holds one per
 * letter among its results. The message's time has minute precision ("YYYY-MM-DD HH:MM"), so an end stands at the last
 * instant of that minute: after the child's start.
 */
const endsOf = (sessionID: string, raw: Schema.Json): ReadonlyArray<Schema.Json> =>
  Option.toArray(decodeSynthetic(raw)).flatMap((message) => {
    const results = Option.match(decodeDigest(message.metadata), { onNone: (): ReadonlyArray<unknown> => [], onSome: (digest) => digest.results.map((result) => result.metadata) })
    return [message.metadata, ...results].flatMap((metadata) =>
      Option.toArray(
        Option.map(decodeSubagentLetter(metadata), (letter) => ({
          v: 1,
          t: "subagent.end",
          sessionID,
          childID: letter.childID,
          parentID: sessionID,
          agent: letter.agent,
          state: letter.state,
          at: message.time.replace(" ", "T") + ":59.999Z",
        })),
      ),
    )
  })

/** One entry of a session's log and the turn it came in. */
export interface LogEntry {
  readonly turn: string
  readonly record: Schema.Json
}

/** Why a session's log did not read, in one line, and what was missing when that is why. */
export class LogUnread extends Data.TaggedError("LogView.LogUnread")<{ readonly reason: string; readonly missing: Missing }> {}

/** Where a read of a session's log starts and ends. */
export interface LogSpan {
  /** The turn it starts after; none, the first turn. */
  readonly after: Option.Option<string>
  /** The turn it ends with; none, the last turn. */
  readonly until: Option.Option<string>
  /** The most pages it reads. */
  readonly pages: number
}

/** What a read of a session's log answered: its entries, the last turn read, and whether it met its end. */
export interface LogSpanRead {
  readonly entries: ReadonlyArray<LogEntry>
  readonly cursor: Option.Option<string>
  /** It read the turn it was to end with. */
  readonly reached: boolean
  /** The log goes on after the last turn read. */
  readonly more: boolean
}

const UNREADABLE = new LogUnread({ reason: "the raw read answered in a form the checkpoint does not read", missing: "other" })

/**
 * A span of a session's log, oldest first, a page of PAGE turns at a time: each record its turns' settled calls and the
 * turns' own metadata carry, and each subagent's end its letters tell, with the turn it came in. A read that fails is
 * logged with its cause: what the caller shows of it is one line.
 */
export const readSpan = Effect.fn("LogViewScan.readSpan")(function* (reader: RawReader, sessionID: string, span: LogSpan) {
  const state = { anchor: span.after, pages: 0, reached: false, more: true }
  const entries: Array<LogEntry> = []
  while (state.more && !state.reached && state.pages < span.pages) {
    state.pages += 1
    const input: RawReadInput = { sessionID, direction: "after", limit: PAGE, full: true, ...Option.match(state.anchor, { onNone: () => ({}), onSome: (messageID) => ({ messageID }) }) }
    // Suspended: a reader that throws when called (its plugin is not loaded) is a failed read with a cause like any other.
    const answer = yield* Effect.suspend(() => reader.sessionReadRaw(input)).pipe(
      Effect.tapCause((cause) =>
        // An interrupted read is the caller's budget running out, not the read's own failure.
        Effect.when(Effect.logWarning("log-view: the raw read of a session's log failed", { sessionID, page: state.pages, after: Option.getOrElse(state.anchor, () => "the first turn") }, cause), Effect.sync(() => !Cause.hasInterruptsOnly(cause))),
      ),
      Effect.mapError((failure) => {
        const named = namedOf(failure)
        return new LogUnread({ reason: "the raw read of the session failed (" + Option.getOrElse(named, () => "no name") + ")", missing: missingOf(Option.getOrElse(named, () => "")) })
      }),
    )
    const page = yield* Effect.fromOption(decodePage(answer)).pipe(Effect.mapError(() => UNREADABLE))
    const whole = yield* Effect.fromOption(decodeMessages(answer)).pipe(Effect.mapError(() => UNREADABLE))
    for (const [at, raw] of page.messages.entries()) {
      const records = turnOf(raw).records
      // A letter that carries its own subagent.end record (a host that writes one) is read once.
      const ended = Option.getOrElse(Option.map(Arr.get(whole.messages, at), (message) => endsOf(sessionID, message)), () => []).filter((end) => !records.some((record) => endedChild(record) === endedChild(end)))
      entries.push(...[...records, ...ended].map((record) => ({ turn: raw.messageID, record })))
      state.anchor = Option.some(raw.messageID)
      state.reached = Option.contains(span.until, raw.messageID)
      if (state.reached) break
    }
    state.more = Option.isSome(Option.fromUndefinedOr(page.newer)) && page.messages.length > 0
  }
  return { entries, cursor: state.anchor, reached: state.reached, more: state.more } satisfies LogSpanRead
})

/** A session's log after a turn (none: whole), to its end: what a compaction's checkpoint is the view of. */
export const logOf = (reader: RawReader, sessionID: string, after: Option.Option<string> = Option.none()): Effect.Effect<ReadonlyArray<LogEntry>, string> =>
  readSpan(reader, sessionID, { after, until: Option.none(), pages: READ_PAGES }).pipe(
    Effect.map((read) => read.entries),
    Effect.mapError((unread) => unread.reason),
  )

/** Every session the project's log holds, roots and subagents, a listing page at a time. */
const listSessions = Effect.fn("LogViewScan.listSessions")(function* (reader: RawReader) {
  const found = new Map<string, Option.Option<string>>()
  const state = { offset: 0, pages: 0, done: false }
  while (!state.done && state.pages < LIST_PAGES) {
    state.pages += 1
    const answer = yield* Effect.mapError(reader.sessionSearchRaw({ subagents: true, limit: LIST_PAGE, offset: state.offset }), () => new ScanStopped({ reason: "the session listing failed" }))
    const listed = yield* Option.match(decodeListed(answer), {
      onNone: () => Effect.fail(new ScanStopped({ reason: "the session listing answered in a form the scan does not read" })),
      onSome: Effect.succeed,
    })
    for (const session of listed.sessions) found.set(session.sessionID, Option.fromUndefinedOr(session.parentID))
    const next = Option.flatMap(Option.fromUndefinedOr(listed.next), Option.fromNullOr)
    state.done = Option.isNone(next) || listed.sessions.length === 0
    state.offset = Option.getOrElse(next, () => state.offset)
  }
  return found
})

// ── The fold of one session's records ──

/** records with those of more added, each retry key once (the first kept), the entries no fold reads dropped. */
export const mergeRecords = (records: ReadonlyArray<Schema.Json>, more: ReadonlyArray<Schema.Json>): ReadonlyArray<Schema.Json> => {
  const seen = new Set<string>()
  const out: Array<Schema.Json> = []
  for (const raw of [...records, ...more]) {
    const key = retryKeyOf(raw)
    if (Option.isNone(key) || seen.has(key.value)) continue
    seen.add(key.value)
    out.push(raw)
  }
  return out
}

const sessionOf = (base: Option.Option<ScanSession>, read: Read, parentID: Option.Option<string>): Option.Option<ScanSession> => {
  const kept = Option.getOrElse(Option.filter(Option.map(base, (each) => each.records), () => !read.restarted), (): ReadonlyArray<Schema.Json> => [])
  const cursor = Option.orElse(read.cursor, () => Option.filter(Option.map(base, (each) => each.cursor), () => !read.restarted))
  return Option.map(cursor, (at) => ({ cursor: at, ...Option.match(parentID, { onNone: () => ({}), onSome: (parent) => ({ parentID: parent }) }), records: liveRecords(mergeRecords(kept, read.records)) }))
}

// ── One scan ──

interface Loaded {
  readonly found: boolean
  readonly rev: number
  readonly snapshot: Option.Option<ScanSnapshot>
}

const load = Effect.fn("LogViewScan.load")(function* (store: SharedStore) {
  const entry = yield* store.get(SCAN_RUN, SCAN_KEY)
  return { found: entry.found, rev: entry.rev, snapshot: Option.flatMap(entry.value, decodeSnapshot) } satisfies Loaded
})

const sortedSessions = (sessions: ReadonlyMap<string, ScanSession>): Record<string, ScanSession> =>
  Object.fromEntries(Arr.sort([...sessions.entries()], Order.mapInput(Order.String, ([id]: readonly [string, ScanSession]) => id)))

/** The cache the log gives from loaded: every listed session (and every cached one the log still holds) read from its cursor. */
const next = Effect.fn("LogViewScan.next")(function* (reader: RawReader, loaded: Loaded) {
  const listed = yield* listSessions(reader)
  const cached = Option.match(loaded.snapshot, { onNone: (): Record<string, ScanSession> => ({}), onSome: (snapshot) => snapshot.sessions })
  const ids = Arr.sort(Arr.dedupe([...listed.keys(), ...Object.keys(cached)]), Order.String)
  const sessions = new Map<string, ScanSession>()
  const seen = { calls: 0, tagged: 0 }
  const gone: Array<string> = []
  for (const sessionID of ids) {
    const base = Option.fromUndefinedOr(cached[sessionID])
    const read = yield* readSession(reader, sessionID, Option.map(base, (each) => each.cursor))
    seen.calls += read.calls
    seen.tagged += read.tagged
    if (read.gone) {
      if (Option.isSome(base)) gone.push(sessionID)
      continue
    }
    const parentID = Option.orElse(Option.flatten(Option.fromUndefinedOr(listed.get(sessionID))), () => Option.flatMap(base, (each) => Option.fromUndefinedOr(each.parentID)))
    Option.map(sessionOf(base, read, parentID), (session) => sessions.set(sessionID, session))
  }
  if (seen.calls > 0 && seen.tagged === 0) return yield* new ScanStopped({ reason: "cannot rebuild: the session read gives no metadata on any call or message (a fork without the read patch)" })
  return { snapshot: { version: 1, sessions: sortedSessions(sessions) } satisfies ScanSnapshot, gone }
})

const sameSnapshot = (left: ScanSnapshot, right: ScanSnapshot): boolean => encodeText(encodeSnapshot(left)) === encodeText(encodeSnapshot(right))

/** What one scan answers: whether the cache is the fold of the log now, and if not, why. */
export interface ScanOutcome {
  readonly ok: boolean
  readonly reason?: string
}

/**
 * One scan: the cache advanced from its cursors to the end of the log and committed by compare-and-set. A scan that
 * lost the compare-and-set reads again from what the winner wrote. "cannot rebuild" (no metadata anywhere) and any
 * failed read write nothing.
 */
export const scanLog = Effect.fn("LogViewScan.scanLog")(
  function* (store: SharedStore, reader: RawReader) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const loaded = yield* load(store)
      const { snapshot, gone } = yield* next(reader, loaded)
      // A session the log no longer holds leaves the cache with this write: its live units are kept first, whenever
      // and however it went (an owner's delete heard late, or not at all).
      yield* Effect.forEach(Option.toArray(loaded.snapshot), (stored) => Effect.forEach(gone, (sessionID) => archiveFrom(store, stored, sessionID, false), { discard: true }), { discard: true })
      const unchanged = loaded.found && Option.exists(loaded.snapshot, (stored) => sameSnapshot(stored, snapshot))
      if (unchanged) return { ok: true } satisfies ScanOutcome
      const wrote = yield* store.setIf(SCAN_RUN, SCAN_KEY, encodeSnapshot(snapshot), loaded.rev)
      if (wrote.ok) return { ok: true } satisfies ScanOutcome
    }
    return { ok: false, reason: "another scan won the compare-and-set " + ATTEMPTS + " times" } satisfies ScanOutcome
  },
  Effect.catchTag("LogView.ScanStopped", (stopped): Effect.Effect<ScanOutcome> => Effect.succeed({ ok: false, reason: stopped.reason })),
)

// ── Tombstones ──

const tombstonesOf = Effect.fn("LogViewScan.tombstones")(function* (store: SharedStore) {
  const keys = Arr.sort(yield* store.list(TOMBSTONE_SCAN_RUN), Order.String)
  const found = yield* Effect.forEach(keys, (key) => Effect.map(store.get(TOMBSTONE_SCAN_RUN, key), (entry) => Option.flatMap(entry.value, decodeTombstone)), { concurrency: 8 })
  return found.flatMap(Option.toArray)
})

const recordsOfSnapshot = (snapshot: ScanSnapshot): ReadonlyArray<Schema.Json> => Object.values(snapshot.sessions).flatMap((session) => session.records)

/** The cache as a reader takes it: each session's cursor, and the stores foldStores gives of its records and the tombstones' units. */
export interface CachedStores {
  readonly cursors: Readonly<Record<string, string>>
  readonly stores: StoresFromLog
}

/** The cache as its readers take it; none when there is no cache. */
export const cachedStores = Effect.fn("LogViewScan.cachedStores")(function* (store: SharedStore) {
  const loaded = yield* load(store)
  if (Option.isNone(loaded.snapshot)) return Option.none<CachedStores>()
  const tombstones = yield* tombstonesOf(store)
  const snapshot = loaded.snapshot.value
  const cursors = Object.fromEntries(Object.entries(snapshot.sessions).map(([sessionID, session]) => [sessionID, session.cursor]))
  return Option.some<CachedStores>({ cursors, stores: foldStores([...recordsOfSnapshot(snapshot), ...tombstones.flatMap((each) => each.units)]) })
})

type UnitRow = typeof RecordMod.UnitRowRecord.Type

/** A unit's latest row, the record time it was written at and that record's place. */
interface Latest {
  readonly row: UnitRow
  readonly at: string
  readonly seq: Option.Option<number>
}

const unitKeyOf = (row: UnitRow): string => row.repo + "\u0000" + row.run + "\u0000" + row.id

const decodeRows = Schema.decodeUnknownOption(Schema.Struct({ rows: Schema.Array(RecordMod.UnitRowRecord) }))
const decodeSeq = Schema.decodeUnknownOption(Schema.Struct({ seq: Schema.Number }))

/** The rows a record carries (stores-fold.ts rowsOf: every record with rows). */
const rowsOfRecord = (record: RecordMod.LogRecord): ReadonlyArray<UnitRow> => Option.getOrElse(Option.map(decodeRows(record), (each) => each.rows), (): ReadonlyArray<UnitRow> => [])

/** Each unit's latest row over records, in the fold's order. */
const latestRows = (records: ReadonlyArray<Schema.Json>): ReadonlyMap<string, Latest> => {
  const latest = new Map<string, Latest>()
  for (const record of orderedLogRecords(records)) {
    for (const row of rowsOfRecord(record)) latest.set(unitKeyOf(row), { row, at: Option.getOrElse(Option.fromUndefinedOr(record.at), () => row.updatedAt), seq: Option.map(decodeSeq(record), (each) => each.seq) })
  }
  return latest
}

/** The units the records of sessionIDs name. */
const namedUnits = (records: ReadonlyArray<Schema.Json>): ReadonlySet<string> => new Set(orderedLogRecords(records).flatMap((record) => rowsOfRecord(record).map(unitKeyOf)))

/** A tombstone's record of a live unit: its row and time as the log last had them, so a later record wins. */
const unitRecordOf = (sessionID: string, latest: Latest): Schema.Json =>
  asJson({
    v: 1,
    t: "unit.rows",
    id: "tombstone:" + sessionID + ":" + unitKeyOf(latest.row),
    ...Option.match(latest.seq, { onNone: () => ({}), onSome: (seq) => ({ seq }) }),
    rows: [latest.row],
    at: latest.at,
  })

/** The sessions of the cache under sessionID, it first: a removed root takes its subagents with it. */
const treeOf = (snapshot: ScanSnapshot, sessionID: string): ReadonlyArray<string> => {
  const tree = [sessionID]
  for (let at = 0; at < tree.length; at += 1) {
    const parent = tree[at]
    for (const [id, session] of Object.entries(snapshot.sessions)) if (session.parentID === parent && !tree.includes(id)) tree.push(id)
  }
  return tree
}

/** How the session goes: removed by its owner (the cache is all that is left of it), or swept by retention. */
export interface ArchiveOptions {
  /** A reader to scan with first, while the log can still be read. */
  readonly reader?: RawReader
  /** Retention sweeps it: the units of it that were closed are kept as a summary too. */
  readonly swept?: boolean
}

const tombstoneWrite = Effect.fn("LogViewScan.tombstoneWrite")(function* (store: SharedStore, sessionID: string, made: (current: Option.Option<SessionTombstone>) => Option.Option<SessionTombstone>) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const entry = yield* store.get(TOMBSTONE_SCAN_RUN, sessionID)
    const current = Option.flatMap(entry.value, decodeTombstone)
    const tombstone = made(current)
    if (Option.isNone(tombstone)) return false
    if (Option.exists(current, (each) => encodeText(encodeTombstone(each)) === encodeText(encodeTombstone(tombstone.value)))) return true
    const wrote = yield* store.setIf(TOMBSTONE_SCAN_RUN, sessionID, encodeTombstone(tombstone.value), entry.rev)
    if (wrote.ok) return true
  }
  return false
})

/**
 * Keeps the live units of a session that is, or is about to be, removed: a tombstone under its id holding a unit.rows
 * record for each unit its records (and its subagents') name that is live in the cache, merged with what an earlier
 * archive kept. Never deletes a tombstone. Swept: the closed units are kept too, as a summary.
 */
export const archiveSession = Effect.fn("LogViewScan.archiveSession")(function* (store: SharedStore, sessionID: string, options: ArchiveOptions = {}) {
  const reader = Option.fromUndefinedOr(options.reader)
  // Whether the log of the session can still be read now: then it is scanned first, so what it wrote since the last
  // scan is kept too; once it is gone, the cache is all that is left of it.
  const readable = yield* Option.match(reader, {
    onNone: () => Effect.succeed(false),
    onSome: (each) => Effect.map(Effect.result(each.sessionReadRaw({ sessionID, direction: "before", limit: 1 })), Result.isSuccess),
  })
  if (readable) yield* Effect.forEach(Option.toArray(reader), (each) => scanLog(store, each), { discard: true })
  const loaded = yield* load(store)
  const snapshot = Option.getOrElse(loaded.snapshot, (): ScanSnapshot => ({ version: 1, sessions: {} }))
  const kept = yield* archiveFrom(store, snapshot, sessionID, options.swept === true)
  return { kept, readable }
})

/** The tombstone of sessionID cut from snapshot (and the tombstones kept): its live units, and when swept its closed ones. */
const archiveFrom = Effect.fn("LogViewScan.archiveFrom")(function* (store: SharedStore, snapshot: ScanSnapshot, sessionID: string, swept: boolean) {
  const tombstones = yield* tombstonesOf(store)
  const all = [...recordsOfSnapshot(snapshot), ...tombstones.flatMap((each) => each.units)]
  const latest = latestRows(all)
  const own = treeOf(snapshot, sessionID).flatMap((id) => Option.getOrElse(Option.map(Option.fromUndefinedOr(snapshot.sessions[id]), (session) => session.records), (): ReadonlyArray<Schema.Json> => []))
  const named = [...namedUnits(own)].flatMap((key) => Option.toArray(Option.fromUndefinedOr(latest.get(key))))
  const live = named.filter((each) => LIVE.includes(each.row.status))
  const closed = named.flatMap((each) => Option.toArray(Option.as(Option.liftPredicate(each, (unit) => !LIVE.includes(unit.row.status)), { id: each.row.id, phase: each.row.phase, at: each.at })))
  return yield* tombstoneWrite(store, sessionID, (current) => {
    const units = new Map<string, Schema.Json>()
    for (const kept of Option.match(current, { onNone: (): ReadonlyArray<Schema.Json> => [], onSome: (each) => each.units })) for (const [key] of latestRows([kept])) units.set(key, kept)
    for (const each of live) units.set(unitKeyOf(each.row), unitRecordOf(sessionID, each))
    const before = Option.match(current, { onNone: (): ReadonlyArray<typeof ClosedUnit.Type> => [], onSome: (each) => Option.getOrElse(Option.fromUndefinedOr(each.closed), (): ReadonlyArray<typeof ClosedUnit.Type> => []) })
    const summary = Arr.dedupeWith([...before, ...closed.filter(() => swept)], (left, right) => left.id === right.id)
    if (units.size === 0 && summary.length === 0) return Option.none()
    return Option.some<SessionTombstone>({ version: 2, sessionID, units: Arr.sort([...units.entries()], Order.mapInput(Order.String, ([key]: readonly [string, Schema.Json]) => key)).map(([, unit]) => unit), ...Option.match(Option.liftPredicate(summary, (each) => each.length > 0), { onNone: () => ({}), onSome: (each) => ({ closed: each }) }) })
  })
})

// ── The roots the log protects ──

/** The sessions of the cache whose records name a unit live in the cache: what retention keeps (plan 7.4 ii). */
export const liveSessions = Effect.fn("LogViewScan.liveSessions")(function* (store: SharedStore) {
  const loaded = yield* load(store)
  if (Option.isNone(loaded.snapshot)) return []
  const snapshot = loaded.snapshot.value
  const tombstones = yield* tombstonesOf(store)
  const latest = latestRows([...recordsOfSnapshot(snapshot), ...tombstones.flatMap((each) => each.units)])
  const live = new Set([...latest.entries()].flatMap(([key, each]) => Option.toArray(Option.as(Option.liftPredicate(each, (unit) => LIVE.includes(unit.row.status)), key))))
  return Object.entries(snapshot.sessions).flatMap(([sessionID, session]) => Option.toArray(Option.as(Option.liftPredicate(session, (each) => [...namedUnits(each.records)].some((key) => live.has(key))), sessionID)))
})
