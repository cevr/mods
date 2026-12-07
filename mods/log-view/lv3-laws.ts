// LV-3 contracts (mods/log-view/SPEC.md, section LV-3): the cache is rebuilt from the session log through the
// installed full read path.
//
// Declares, as types only, the entry points row LV-3 adds, each looked up on a module that exists today so the
// checkout typechecks before the product is written:
// - mods/log-view/cache.ts (which may re-export them from scanner.ts):
//   - scanLog(store, reader): one scan. It reads each session of the project from its stored cursor through the
//     plugin-side raw read, folds the records with foldStores and commits by compare-and-set; it answers
//     { ok: false, reason: "cannot rebuild ..." } and writes nothing when the read path gives no metadata.
//   - cachedStores(store): the cache as its readers take it: the cursors and the stores, none when there is no cache.
//   - archiveSession(store, sessionID): what the session.deleted subscriber and the retention sweep call for a
//     session that is, or is about to be, removed: its live units are kept in a tombstone.
// - cmd/memory/recall.ts: RAW, the internal RPC { id, methods: { sessionReadRaw, sessionSearchRaw } } over the fork's
//   own read and search handles, uncut and unmasked (lv3-world.ts reads it).
// While an entry point is absent its observer here answers "absent" (no scan, no cache, no tombstone), so each law
// reaches its assertion and fails there.
//
// Also here, each a STAND-IN or an ORACLE, never product: the fork's session log (its read at pin a315cb00: pages
// after a cursor, at most 50 turns, a call's and a message's metadata on a full read; its listing search), the host's
// key-value storage under the real compare-and-set store (mods/kernel/opencode/shared.ts), generated histories of
// LogRecord v1 entries, and the oracle every law compares with: foldStores over the records the log holds.
import { Array as Arr, Boolean as Bool, DateTime, Deferred, Effect, Fiber, Option, Order, Predicate, Result, Schema } from "effect"
import * as Shared from "../kernel/opencode/shared.ts"
import * as Cache from "./cache.ts"
import { withRecords } from "./envelope.ts"
import { foldStores } from "./fold.ts"
import { bytesOf } from "./lv2b-laws.ts"
import type { StoresFromLog } from "./stores-fold.ts"

// ── The expected entry points ──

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

/** The plugin-side raw read as the scanner takes it: cmd/memory's RAW methods, each answering the fork's own output. */
export interface RawReader {
  readonly sessionReadRaw: (input: RawReadInput) => Effect.Effect<Schema.Json, unknown>
  readonly sessionSearchRaw: (input: RawSearchInput) => Effect.Effect<Schema.Json, unknown>
}

/** What one scan answers: whether the cache is the fold of the log now; if not, why (a fork without the read patch: "cannot rebuild"). */
export interface ScanOutcome {
  readonly ok: boolean
  readonly reason?: string
}

/** The cache as a reader takes it: each session's cursor (the last message folded) and the stores as foldStores gives them. */
export interface CachedStores {
  readonly cursors: Readonly<Record<string, string>>
  readonly stores: StoresFromLog
}

type ScanLog = (store: Cache.SharedStore, reader: RawReader) => Effect.Effect<ScanOutcome>
type CachedStoresOf = (store: Cache.SharedStore) => Effect.Effect<Option.Option<CachedStores>>
type ArchiveSession = (store: Cache.SharedStore, sessionID: string) => Effect.Effect<unknown>

const functionOf = <F>() => Schema.declare((candidate): candidate is F => Predicate.isFunction(candidate))
const decodeScan = Schema.decodeUnknownOption(Schema.Struct({ scanLog: functionOf<ScanLog>() }))
const decodeCached = Schema.decodeUnknownOption(Schema.Struct({ cachedStores: functionOf<CachedStoresOf>() }))
const decodeArchive = Schema.decodeUnknownOption(Schema.Struct({ archiveSession: functionOf<ArchiveSession>() }))

/** Why a law that needs an entry point fails while it is absent. */
export const ABSENT = "mods/log-view/cache.ts does not export it yet"

/** One scan by the product's scanLog; while it is absent, a scan that did nothing. */
export const scanObserved = (store: Cache.SharedStore, reader: RawReader): Effect.Effect<ScanOutcome> =>
  Option.match(decodeScan(Cache), { onNone: () => Effect.succeed({ ok: false, reason: "scanLog: " + ABSENT }), onSome: (mod) => mod.scanLog(store, reader) })

/** The cache by the product's cachedStores; while it is absent, none. */
export const cachedObserved = (store: Cache.SharedStore): Effect.Effect<Option.Option<CachedStores>> =>
  Option.match(decodeCached(Cache), { onNone: () => Effect.succeedNone, onSome: (mod) => mod.cachedStores(store) })

/** The product's archiveSession; while it is absent, nothing. */
export const archiveObserved = (store: Cache.SharedStore, sessionID: string): Effect.Effect<void> =>
  Option.match(decodeArchive(Cache), { onNone: () => Effect.void, onSome: (mod) => Effect.asVoid(mod.archiveSession(store, sessionID)) })

// ── The host's key-value storage, under the real compare-and-set store ──

const Envelope = Schema.Struct({ rev: Schema.Number, value: Schema.Json })
const decodeEnvelope = Schema.decodeUnknownOption(Envelope)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const clone = (value: Schema.Json): Schema.Json => decodeJson(encodeJson(value))

/** The project every law's store is scoped to. */
export const PROJECT = "proj-lv3"

/** A key-value storage in memory with the host's compare-and-set, and the product's SharedStore over it. */
export const makeStore = (entries: Map<string, Schema.Json> = new Map()) => {
  const storage: Shared.SharedStorage = {
    get: (key) => Effect.sync(() => Option.map(Option.fromUndefinedOr(entries.get(key)), clone)),
    setIf: (key, value, expectedRev) =>
      Effect.sync(() => {
        const current = Option.flatMap(Option.fromUndefinedOr(entries.get(key)), (raw) => Option.map(decodeEnvelope(raw), (envelope) => envelope.rev))
        const matches = Option.match(expectedRev, { onNone: () => Option.isNone(current), onSome: (want) => Option.contains(current, want) })
        if (matches) entries.set(key, clone(value))
        return matches
      }),
    scan: (prefix, limit) => Effect.sync(() => [...entries.entries()].filter(([key]) => key.startsWith(prefix)).slice(0, limit).map(([key, value]): Shared.StorageRow => ({ key, value: clone(value) }))),
    remove: (key) => Effect.sync(() => void entries.delete(key)),
  }
  return { entries, store: Shared.make(storage, PROJECT) }
}

/** The storage keys of the cache (run CACHE_RUN), never a tombstone's. */
const cacheKeys = (entries: ReadonlyMap<string, Schema.Json>): ReadonlyArray<string> =>
  Arr.sort([...entries.keys()].filter((key) => key.includes(":" + Cache.CACHE_RUN + ":")), Order.String)

/** The cache keys wiped, as a lost key-value row is; tombstones stay. How many went. */
export const wipeCache = (entries: Map<string, Schema.Json>): number => {
  const keys = cacheKeys(entries)
  for (const key of keys) entries.delete(key)
  return keys.length
}

/**
 * The cache's bytes: every cache key with its stored value, keys in order. The store's own write counter (the
 * envelope's rev) is left out: whether a rebuilt key must read at the rev it had is the open question LV-2b named.
 */
export const cacheBytes = (entries: ReadonlyMap<string, Schema.Json>): string =>
  bytesOf(cacheKeys(entries).map((key) => [key, Option.getOrElse(Option.map(Option.flatMap(Option.fromUndefinedOr(entries.get(key)), decodeEnvelope), (envelope) => envelope.value), () => "undecoded")]))

/** The SHA-256 of text, hex. */
export const hashOf = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex")

/** The bytes one tombstone takes in storage (its stored value as JSON, UTF-8); 0 when the session has none. */
export const tombstoneBytes = (entries: ReadonlyMap<string, Schema.Json>, sessionID: string): number =>
  [...entries.entries()].filter(([key]) => key.includes(":" + Cache.TOMBSTONE_RUN + ":") && key.endsWith(":" + sessionID)).reduce((sum, [, value]) => sum + new TextEncoder().encode(encodeJson(value)).length, 0)

/** store with a hook run before each of its calls (a scheduler's gate, a counter). */
export const gated = (store: Cache.SharedStore, gate: Effect.Effect<void>): Cache.SharedStore => ({
  get: (run, key) => Effect.andThen(gate, store.get(run, key)),
  setIf: (run, key, value, expectedRev) => Effect.andThen(gate, store.setIf(run, key, value, expectedRev)),
  list: (run) => Effect.andThen(gate, store.list(run)),
  remove: (run, key) => Effect.andThen(gate, store.remove(run, key)),
})

/** Where a scan is cut: at its write number at (from 1), before the store takes it or after (the write stands, its answer is never seen). */
export interface Crash {
  readonly at: number
  readonly when: "before" | "after"
}

/**
 * store whose crash.at-th compare-and-set stops the fiber that made it, as a killed server stops a scan: interrupted
 * before the write, or after it. writes counts the compare-and-sets asked for.
 */
export const crashing = (store: Cache.SharedStore, crash: Option.Option<Crash>) => {
  const count = { writes: 0 }
  const cut: Cache.SharedStore = {
    ...store,
    setIf: (run, key, value, expectedRev) =>
      Effect.suspend(() => {
        count.writes += 1
        const here = Option.filter(crash, (each) => each.at === count.writes)
        return Option.match(here, {
          onNone: () => store.setIf(run, key, value, expectedRev),
          onSome: (each) => Effect.andThen(Effect.when(store.setIf(run, key, value, expectedRev), Effect.succeed(each.when === "after")), Effect.interrupt),
        })
      }),
  }
  return { store: cut, count }
}

// ── The fork's session log (a stand-in for the installed read path) ──

/** A tool call of a turn, as the log holds it. */
export interface LogCall {
  readonly name: string
  readonly status: string
  readonly input: string
  readonly output: string
  readonly metadata: Readonly<Record<string, Schema.Json>>
}

/** A turn of a session's log, as the fork holds it. */
export interface LogMessage {
  readonly messageID: string
  readonly type: string
  readonly time: string
  readonly text: string
  readonly calls: ReadonlyArray<LogCall>
  readonly metadata: Readonly<Record<string, Schema.Json>>
  /** The LogRecord entries this message carries, in the order written (the oracle's input). */
  readonly records: ReadonlyArray<Schema.Json>
}

interface LogSession {
  readonly sessionID: string
  readonly parentID: Option.Option<string>
  readonly messages: Array<LogMessage>
}

/** The most turns one read answers (core session/search.ts: clamp(limit ?? 7, 1, 50)). */
export const PAGE_MAX = 50
const PAGE_DEFAULT = 7
const LIST_DEFAULT = 20
const LIST_MAX = 100

/** 2026-12-07T12:00:00Z, epoch ms: tick 0 of every generated record. */
const EPOCH = 1_796_644_800_000

const isoAt = (tick: number): string => DateTime.formatIso(DateTime.makeUnsafe(EPOCH + tick * 1000))

const nonEmpty = (metadata: Readonly<Record<string, Schema.Json>>): Option.Option<Readonly<Record<string, Schema.Json>>> => Option.liftPredicate(metadata, (each) => Object.keys(each).length > 0)

/** A call as a full read gives it: its metadata only on a fork with the read patch, and only when it has any. */
const callOut = (call: LogCall, patched: boolean): Schema.Json => ({
  name: call.name,
  status: call.status,
  input: call.input,
  output: call.output,
  ...Option.match(Option.filter(nonEmpty(call.metadata), () => patched), { onNone: () => ({}), onSome: (metadata) => ({ metadata }) }),
})

/** A turn as a read gives it: summaries without full; with it the calls whole, and the metadata the fork's patch adds. */
const messageOut = (message: LogMessage, full: boolean, patched: boolean): Schema.Json => ({
  messageID: message.messageID,
  type: message.type,
  time: message.time,
  ...Option.match(Option.liftPredicate(message.text, (text) => text !== ""), { onNone: () => ({}), onSome: (text) => ({ text }) }),
  ...Option.match(Option.liftPredicate(message.calls, (calls) => calls.length > 0), {
    onNone: () => ({}),
    onSome: (calls) => ({ calls: calls.map((call): Schema.Json => Bool.match(full, { onTrue: () => callOut(call, patched), onFalse: () => call.name + " " + call.status })) }),
  }),
  ...Option.match(Option.filter(nonEmpty(message.metadata), () => full && patched), { onNone: () => ({}), onSome: (metadata) => ({ metadata }) }),
})

interface Window {
  readonly rows: ReadonlyArray<LogMessage>
  readonly older: Option.Option<string>
  readonly newer: Option.Option<string>
}

/** The fork's window over a session's turns (core session/search.ts read): after or before an anchor, or the newest. */
const windowOf = (messages: ReadonlyArray<LogMessage>, anchor: Option.Option<number>, direction: string, limit: number): Window => {
  const idAt = (at: number) => Option.map(Arr.get(messages, at), (message) => message.messageID)
  if (direction === "after") {
    const start = Option.match(anchor, { onNone: () => 0, onSome: (at) => at + 1 })
    const rows = messages.slice(start, start + limit)
    return {
      rows,
      older: Option.flatMap(anchor, (at) => Option.orElse(idAt(start), () => idAt(at))),
      newer: Option.flatMap(Option.liftPredicate(start + limit, (end) => end < messages.length), (end) => idAt(end - 1)),
    }
  }
  const end = Option.getOrElse(anchor, () => messages.length)
  const start = Math.max(0, end - limit)
  return { rows: messages.slice(start, end), older: Option.flatMap(Option.liftPredicate(start, (at) => at > 0), idAt), newer: Option.flatMap(anchor, idAt) }
}

/** The failures the fork's read gives: a session it does not have, an anchor that is not a turn of the session. */
const SessionNotFound = Schema.TaggedStruct("Session.NotFoundError", { sessionID: Schema.String })
const MessageNotFound = Schema.TaggedStruct("Session.MessageNotFoundError", { sessionID: Schema.String })

/** A read's answer and the turns it gave, or the failure the fork gives for an anchor that is not a turn of the session. */
export type ReadAnswer = Result.Result<{ readonly out: Schema.Json; readonly rows: number }, typeof MessageNotFound.Type>

/**
 * The fork's read over a session's turns (core session/search.ts read at pin a315cb00): the window after or before
 * the anchor (at most PAGE_MAX turns), its older and newer cursors, and each turn as messageOut gives it. summary:
 * the session as the read's answer names it.
 */
export const readAnswer = (summary: Schema.Json, messages: ReadonlyArray<LogMessage>, input: RawReadInput, patched: boolean): ReadAnswer => {
  const anchor = Option.map(Option.fromUndefinedOr(input.messageID), (messageID) => messages.findIndex((message) => message.messageID === messageID))
  if (Option.contains(anchor, -1)) return Result.fail(MessageNotFound.make({ sessionID: input.sessionID }))
  const limit = Math.min(PAGE_MAX, Math.max(1, Option.getOrElse(Option.fromUndefinedOr(input.limit), () => PAGE_DEFAULT)))
  const window = windowOf(messages, anchor, Option.getOrElse(Option.fromUndefinedOr(input.direction), () => "around"), limit)
  return Result.succeed({
    rows: window.rows.length,
    out: {
      session: summary,
      ...Option.match(window.older, { onNone: () => ({}), onSome: (older) => ({ older }) }),
      ...Option.match(window.newer, { onNone: () => ({}), onSome: (newer) => ({ newer }) }),
      messages: window.rows.map((message) => messageOut(message, input.full === true, patched)),
    },
  })
}

/** The records a call's or a message's metadata carries: record, then records (mods/log-view/envelope.ts withRecords; a kernel call's records). */
export const recordsIn = (metadata: Readonly<Record<string, Schema.Json>>): ReadonlyArray<Schema.Json> => [
  ...Option.toArray(Option.fromUndefinedOr(metadata["record"])),
  ...Option.getOrElse(Option.filter(Option.fromUndefinedOr(metadata["records"]), (each): each is ReadonlyArray<Schema.Json> => Array.isArray(each)), (): ReadonlyArray<Schema.Json> => []),
]

/** What the reads of a scan cost: read calls, the turns they answered (message bodies), and listing searches. */
export interface ReadCost {
  reads: number
  rows: number
  searches: number
}

/**
 * The fork's session log, in memory. patched: whether its full read gives metadata (the read patch, LV-0); a fork
 * without it answers the same turns with no metadata anywhere. A compaction is one more turn: the read crosses it.
 */
export const makeForkLog = (options: { readonly patched: boolean } = { patched: true }) => {
  const sessions = new Map<string, LogSession>()
  const state = { patched: options.patched, tick: 0, minted: 0 }
  const cost: ReadCost = { reads: 0, rows: 0, searches: 0 }
  const mint = () => {
    state.minted += 1
    return "msg_" + String(state.minted).padStart(8, "0")
  }
  const add = (sessionID: string, message: Omit<LogMessage, "messageID" | "time">): string => {
    state.tick += 1
    const messageID = mint()
    Option.map(Option.fromUndefinedOr(sessions.get(sessionID)), (session) => session.messages.push({ ...message, messageID, time: isoAt(state.tick) }))
    return messageID
  }
  const summaryOf = (session: LogSession): Schema.Json => ({
    sessionID: session.sessionID,
    title: "LV-3 " + session.sessionID,
    directory: "/scratch/lv3",
    created: isoAt(0),
    updated: Option.getOrElse(Option.map(Arr.last(session.messages), (message) => message.time), () => isoAt(0)),
    ...Option.match(session.parentID, { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }),
  })
  const read = Effect.fn("Lv3ForkLog.read")(function* (input: RawReadInput) {
    cost.reads += 1
    const session = Option.fromUndefinedOr(sessions.get(input.sessionID))
    if (Option.isNone(session)) return yield* Effect.fail(SessionNotFound.make({ sessionID: input.sessionID }))
    const answer = yield* Effect.fromResult(readAnswer(summaryOf(session.value), session.value.messages, input, state.patched))
    cost.rows += answer.rows
    return answer.out
  })
  const search = Effect.fn("Lv3ForkLog.search")(function* (input: RawSearchInput) {
    cost.searches += 1
    // No law searches by a query: the scanner lists sessions.
    if (Predicate.isNotUndefined(input.query)) return yield* Effect.succeed<Schema.Json>({ results: [] })
    const listed = [...sessions.values()].filter((session) => input.subagents === true || Option.isNone(session.parentID))
    const limit = Math.min(LIST_MAX, Math.max(1, Option.getOrElse(Option.fromUndefinedOr(input.limit), () => LIST_DEFAULT)))
    const offset = Option.getOrElse(Option.fromUndefinedOr(input.offset), () => 0)
    const out: Schema.Json = { sessions: listed.slice(offset, offset + limit).map(summaryOf), next: Option.getOrNull(Option.liftPredicate(offset + limit, (next) => next < listed.length)) }
    return out
  })
  const reader: RawReader = { sessionReadRaw: read, sessionSearchRaw: search }
  const heldBy = (sessionID: string): ReadonlyArray<LogMessage> => Option.match(Option.fromUndefinedOr(sessions.get(sessionID)), { onNone: () => [], onSome: (session) => session.messages })
  return {
    reader,
    cost,
    /** Whether the fork has the read patch, from now on. */
    patch: (patched: boolean) => void (state.patched = patched),
    /** A new session: a root, or a subagent of parentID. */
    open: (sessionID: string, parentID: Option.Option<string> = Option.none()) => void sessions.set(sessionID, { sessionID, parentID, messages: [] }),
    /** The session is removed (the owner's delete, retention's sweep): its log goes with it. */
    remove: (sessionID: string) => void sessions.delete(sessionID),
    sessionIDs: (): ReadonlyArray<string> => [...sessions.keys()],
    /** A turn with no record: the owner's prompt. */
    say: (sessionID: string, text: string) => add(sessionID, { type: "user", text, calls: [], metadata: {}, records: [] }),
    /** A completed call of a tool that keeps no state: metadata, but no record. */
    plainCall: (sessionID: string, name: string) => add(sessionID, { type: "assistant", text: "", calls: [{ name, status: "completed", input: "{}", output: "ok", metadata: { exit: 0 } }], metadata: {}, records: [] }),
    /** A completed call of a state-carrying tool: its records on the call's metadata, as mods/log-view/envelope.ts withRecords carries them. */
    call: (sessionID: string, name: string, records: ReadonlyArray<Schema.Json>) =>
      add(sessionID, { type: "assistant", text: "", calls: [{ name, status: "completed", input: "{}", output: "ok", metadata: withRecords({ title: name }, records) }], metadata: {}, records }),
    /** A kernel cell whose tools wrote records: all of them on the kernel call's metadata.records (mods/kernel/operations.ts). */
    cell: (sessionID: string, records: ReadonlyArray<Schema.Json>) =>
      add(sessionID, { type: "assistant", text: "", calls: [{ name: "kernel", status: "completed", input: "{}", output: "ok", metadata: { operations: [], records: [...records] } }], metadata: {}, records }),
    /** A synthetic message (a job's end, an answer's letter): its records on the message's metadata. */
    synthetic: (sessionID: string, records: ReadonlyArray<Schema.Json>) => add(sessionID, { type: "synthetic", text: "notice", calls: [], metadata: withRecords({ source: "lv3" }, records), records }),
    /** A compaction (/compact): one more turn; every turn before it stays readable. */
    compact: (sessionID: string) => add(sessionID, { type: "compaction", text: "Summary of the turns above.", calls: [], metadata: {}, records: [] }),
    /** How many turns the log holds, every session's. */
    turns: (): number => [...sessions.values()].reduce((sum, session) => sum + session.messages.length, 0),
    /** The last turn of a session, none when it has none or is gone. */
    last: (sessionID: string): Option.Option<string> => Option.map(Arr.last(heldBy(sessionID)), (message) => message.messageID),
    /** ORACLE input: every record the log holds now, each session's in the order written. */
    records: (): ReadonlyArray<Schema.Json> => [...sessions.values()].flatMap((session) => session.messages.flatMap((message) => message.records)),
    /** ORACLE input: the records of one session. */
    recordsOf: (sessionID: string): ReadonlyArray<Schema.Json> => heldBy(sessionID).flatMap((message) => message.records),
  }
}

export type ForkLog = ReturnType<typeof makeForkLog>

/** ORACLE: the cursors a finished scan leaves: each session's last turn (a session with no turn has none). */
export const cursorsAtEnd = (log: ForkLog): Readonly<Record<string, string>> =>
  Object.fromEntries(Arr.sort(log.sessionIDs(), Order.String).flatMap((sessionID) => Option.toArray(Option.map(log.last(sessionID), (last) => [sessionID, last] as const))))

/** ORACLE: the stores the log folds to, as bytes. */
export const foldBytes = (records: ReadonlyArray<Schema.Json>): string => bytesOf(foldStores(records))

/** What a scan left, as a law compares it: the scan's answer, the stores' bytes and the cursors (absent: no cache). */
export const observed = Effect.fn("Lv3Laws.observed")(function* (store: Cache.SharedStore) {
  const cached = yield* cachedObserved(store)
  return Option.match(cached, {
    onNone: () => ({ stores: "no cache", cursors: "no cache" }),
    onSome: (each) => ({ stores: bytesOf(each.stores), cursors: bytesOf(each.cursors) }),
  })
})

/** What the oracle expects of a cache over the whole of log. */
export const expected = (log: ForkLog) => ({ stores: foldBytes(log.records()), cursors: bytesOf(cursorsAtEnd(log)) })

// ── Generated histories ──

/** The repository every generated unit row is filed under. */
export const REPO = "/scratch/lv3"
const RUN = "run-lv3"

/** A unit row as the ledger wrote it (mods/log-view/record.ts UnitRowRecord). */
export const unitRow = (unit: string, status: string, phase: string, round: number, at: string): Schema.Json => ({
  repo: REPO,
  run: RUN,
  id: unit,
  status,
  phase,
  round,
  head: Option.getOrNull(Option.liftPredicate("head-" + unit + "-" + round, () => round > 0)),
  landed: Option.getOrNull(Option.liftPredicate("landed-" + unit, () => status === "landed")),
  lane: "/scratch/.work/lv3/" + unit,
  branch: "unit/" + unit,
  updatedAt: at,
})

/** The envelope of a record: its id, its place in its session (seq) and its time, tick seconds on. */
export interface Head {
  readonly v: 1
  readonly id: string
  readonly seq: number
  readonly sessionID: string
  readonly at: string
}

export const headOf = (id: string, seq: number, sessionID: string, tick: number): Head => ({ v: 1, id, seq, sessionID, at: isoAt(tick) })

/** A lane: a new unit, open (unit.lane with the row the ledger wrote). */
export const laneRecord = (head: Head, unit: string): Schema.Json => ({ ...head, t: "unit.lane", run: RUN, unit, branch: "unit/" + unit, path: "/scratch/.work/lv3/" + unit, rows: [unitRow(unit, "open", "new", 0, head.at)] })

/** A unit's move: its row as the ledger has it after (unit.rows). */
export const rowsRecord = (head: Head, unit: string, status: string, phase: string, round: number): Schema.Json => ({ ...head, t: "unit.rows", rows: [unitRow(unit, status, phase, round, head.at)] })

/** A queue as stored after a set (queue.set). */
export const queueRecord = (head: Head, rev: number, states: ReadonlyArray<string>): Schema.Json => ({
  ...head,
  t: "queue.set",
  rev,
  items: states.map((state, at) => ({ id: "item-" + at, title: "Item " + at + " at rev " + rev, state })),
})

/** A job's end (job.end). */
export const jobRecord = (head: Head, jobID: string, exit: number): Schema.Json => ({ ...head, t: "job.end", jobID, command: "bun test", exit, status: "exited" })

const QUEUE_STATES = ["running", "waiting", "done"] as const
const PHASES = ["implement", "verify", "stuck"] as const

/**
 * A writer of generated activity into log: state-carrying calls (a lane, a unit's moves, queue sets, job ends) whose
 * records carry seq and an id as LV-2 writes them, turns with no record, compactions, cells with several records, and
 * retried calls (the same record in the log twice). Every record is a valid LogRecord v1.
 */
export const makeWriter = (log: ForkLog, seed: number, sessionIDs: ReadonlyArray<string>) => {
  const state = { random: (seed + 1) >>> 0, clock: 0, minted: 0, last: Option.none<{ readonly sessionID: string; readonly record: Schema.Json }>() }
  const seqs = new Map<string, number>()
  const revs = new Map<string, number>()
  const units: Array<{ readonly unit: string; round: number }> = []
  const below = (bound: number): number => {
    state.random = (Math.imul(state.random, 1_664_525) + 1_013_904_223) >>> 0
    return state.random % bound
  }
  const pick = <A>(from: ReadonlyArray<A>, otherwise: A): A => Option.getOrElse(Arr.get(from, below(Math.max(1, from.length))), () => otherwise)
  /** The envelope of the next record of a session: several records may share a second, and seq orders them. */
  const envelope = (sessionID: string): Head => {
    state.minted += 1
    state.clock += below(2)
    const seq = Option.getOrElse(Option.fromUndefinedOr(seqs.get(sessionID)), () => 0) + 1
    seqs.set(sessionID, seq)
    return headOf("rec-" + seed + "-" + state.minted, seq, sessionID, state.clock)
  }
  /** The record into the log, on one of its three carriers: a tool's call, a kernel cell, a synthetic message. */
  const write = (sessionID: string, name: string, record: Schema.Json) => {
    state.last = Option.some({ sessionID, record })
    const carrier = below(3)
    if (carrier === 0) return log.synthetic(sessionID, [record])
    if (carrier === 1) return log.cell(sessionID, [record])
    return log.call(sessionID, name, [record])
  }
  /** A lane: a new unit, open, held by sessionID. */
  const lane = (sessionID: string, unit: string) => {
    units.push({ unit, round: 0 })
    return write(sessionID, "orchestrate", laneRecord(envelope(sessionID), unit))
  }
  /** A unit's move, written by sessionID: its row as the ledger has it after. */
  const move = (sessionID: string, unit: string, status: string, phase: string, round: number) => write(sessionID, "orchestrate", rowsRecord(envelope(sessionID), unit, status, phase, round))
  const queue = (sessionID: string) => {
    const rev = Option.getOrElse(Option.fromUndefinedOr(revs.get(sessionID)), () => 0) + 1
    revs.set(sessionID, rev)
    return write(sessionID, "queue", queueRecord(envelope(sessionID), rev, Arr.makeBy(1 + below(3), () => pick(QUEUE_STATES, "running"))))
  }
  const job = (sessionID: string) => write(sessionID, "kernel", jobRecord(envelope(sessionID), "job-" + seed + "-" + state.minted, below(2)))
  /** One step of generated activity. */
  const step = (): void => {
    const sessionID = pick(sessionIDs, "")
    const kind = below(10)
    if (kind === 0) return void lane(sessionID, "unit-" + seed + "-" + units.length)
    if (kind === 1)
      return void Option.map(Arr.get(units, below(Math.max(1, units.length))), (unit) => {
        unit.round += 1
        return move(sessionID, unit.unit, "open", pick(PHASES, "implement"), unit.round)
      })
    if (kind === 2 || kind === 3) return void queue(sessionID)
    if (kind === 4) return void job(sessionID)
    if (kind === 5) return void log.compact(sessionID)
    // A retried call: the record it wrote is in the log a second time, under the same id.
    if (kind === 6) return void Option.map(state.last, (last) => log.call(last.sessionID, "queue", [last.record]))
    if (kind === 7) return void log.plainCall(sessionID, "shell")
    return void log.say(sessionID, "Carry on.")
  }
  return { lane, move, queue, job, step, more: (steps: number) => Arr.makeBy(steps, step).length }
}

/** A log of sessions sessionIDs with a lane, a queue and a compaction in each, then steps drawn steps: every law's start. */
export const generated = (seed: number, sessionIDs: ReadonlyArray<string>, steps: number) => {
  const log = makeForkLog()
  for (const sessionID of sessionIDs) log.open(sessionID)
  const writer = makeWriter(log, seed, sessionIDs)
  for (const sessionID of sessionIDs) {
    writer.lane(sessionID, "first-" + sessionID)
    writer.queue(sessionID)
    log.compact(sessionID)
  }
  writer.more(steps)
  return { log, writer }
}

// ── Interleavings ──

interface Waiting {
  readonly actor: number
  readonly turn: Deferred.Deferred<void>
}

/** The most turns of the scheduler's own loop spent waiting for the actors to reach their gates: past it the run is stopped. */
const SPINS = 5_000_000

/**
 * Runs actors together, one step at a time in an order made from seed: each actor stops at its gate before every
 * store and log call, and the scheduler lets one through at a time. Of three seeds one draws every step at random;
 * the other two let one actor take its first seed/3 steps, then the other run to its end, then the first finish:
 * the orders in which a writer that read early writes late. The answers, in the actors' order.
 */
export const interleaved = Effect.fn("Lv3Laws.interleaved")(function* <A>(seed: number, actors: ReadonlyArray<(gate: Effect.Effect<void>) => Effect.Effect<A>>) {
  const state = { random: (seed + 7) >>> 0, finished: 0, spins: 0, steps: 0 }
  const waiting: Array<Waiting> = []
  const gateOf = (actor: number) =>
    Effect.gen(function* () {
      const turn = yield* Deferred.make<void>()
      waiting.push({ actor, turn })
      yield* Deferred.await(turn)
    })
  const first = (seed % 3) - 1
  const head = Math.floor(seed / 3)
  /** Which waiting actor goes next. */
  const next = (): number => {
    state.random = (Math.imul(state.random, 1_664_525) + 1_013_904_223) >>> 0
    const drawn = state.random % Math.max(1, waiting.length)
    if (first < 0) return drawn
    const wanted = Bool.match(state.steps < head, { onTrue: () => first, onFalse: () => 1 - first })
    return Math.max(0, Option.getOrElse(Option.liftPredicate(waiting.findIndex((each) => each.actor === wanted), (at) => at >= 0), () => drawn))
  }
  const fibers = yield* Effect.forEach(actors, (actor, at) => Effect.forkChild(Effect.ensuring(actor(gateOf(at)), Effect.sync(() => void (state.finished += 1)))))
  while (state.finished < actors.length && state.spins < SPINS) {
    // Every actor not finished is at its gate before the next one is let through.
    while (waiting.length + state.finished < actors.length && state.spins < SPINS) {
      state.spins += 1
      yield* Effect.yieldNow
    }
    const through = waiting.splice(next(), 1)
    state.steps += through.filter((each) => each.actor === Math.max(0, first)).length
    yield* Effect.forEach(through, (each) => Deferred.succeed(each.turn, void 0), { discard: true })
  }
  if (state.finished < actors.length) yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true })
  return yield* Effect.forEach(fibers, Fiber.join)
})

/** reader with a hook run before each of its calls. */
export const gatedReader = (reader: RawReader, gate: Effect.Effect<void>): RawReader => ({
  sessionReadRaw: (input) => Effect.andThen(gate, reader.sessionReadRaw(input)),
  sessionSearchRaw: (input) => Effect.andThen(gate, reader.sessionSearchRaw(input)),
})
