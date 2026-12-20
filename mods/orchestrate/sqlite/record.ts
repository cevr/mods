// The commitment record over one SQLite file per repository per host (bun:sqlite), beside the memory mod's file and by
// its pattern: `$XDG_STATE_HOME/opencode-orchestrate/<repo key>.db`. WAL, a busy timeout and one immediate transaction
// per command let every OpenCode server location, subagent session and the CLI write side by side; a busy past the
// timeout is a `RecordFailed` the caller sees. Versions are `PRAGMA user_version` and a forward-only list of additive
// migrations applied in one transaction at open; a file of a newer version opens to read and refuses every write.
// At the first open of a UTC day the file is copied with `VACUUM INTO <dir>/backup/<key>-<date>.db`, the newest 7 kept.
import { Database, type SQLQueryBindings } from "bun:sqlite"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { Array as Arr, Boolean as Bool, Clock, Effect, FileSystem, Layer, Match, Option, Order, Path, Predicate, Result, Schedule, Schema, Stream } from "effect"
import { Digest } from "effect/crypto"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  ACTOR_ROLES,
  type BoundedEvent,
  type Command,
  type Commitment,
  type Context,
  contextForFiling,
  EMPTY,
  fold,
  type HandBack,
  Happening,
  type Invariant,
  isoOf,
  PREREQUISITE_KINDS,
  type Prerequisite,
  RANKS,
  type RecordEvent,
  type RecordRefused,
  replayFiling,
  ROUTINGS,
  type Snapshot,
  SOURCE_KINDS,
  STATES,
  type StoredEvent,
  SUBJECT_KINDS,
  UNREASONED_CLOSES,
  VERDICTS,
  type Word,
  actedKey,
  wordKey,
} from "../record.ts"
import { REASON_CLASSES, type ReasonData, referentOf } from "../reasons.ts"
import { localKey, keyOfOrigin } from "../repo-key.ts"
import { diagnostic, printed, type Printable, printable, printableJson } from "../printable.ts"
import { filingMac } from "../node/platform.ts"
import { CommitmentRecord, RecordFailed } from "../service.ts"
import { decideCommand } from "../standing.ts"

/** How many daily backups are kept. */
export const BACKUPS_KEPT = 7

/**
 * Version 1, the only one: the spec's DDL, with `word`, `notice` and `invariant` subjects, the `word` and `invariant`
 * tables, and each commitment's reason (reasons.ts) and close kind (record.ts `CLOSE_KINDS`). The development versions
 * before the first delivery (the lane's start head, the notice's closer, the lane's workspace) are folded in: no file
 * of them was delivered.
 *
 * A reason is a pair: `reason_class` and its canonical `referent`, both or neither, except the root's `not-asked` close
 * (unit C), whose referent is an `ask/<id>` with no class. A decided row's reason is a guarantee or none. `close_kind`
 * is derived from the row, never written: `guarantee` from the reason, `not-asked` from the `ask/` referent, and a
 * reasonless close from `unreasoned_close` (`placed` by the plugin, `historical` by an import). Every decided row has
 * exactly one kind and no other row has one.
 */
const V1 = [
  `CREATE TABLE commitment (
    id            TEXT PRIMARY KEY,
    run           TEXT NOT NULL,
    title         TEXT NOT NULL,
    source_kind   TEXT NOT NULL CHECK (source_kind IN ('owner-answer','owner-ask','assignment','follow-up','bug','plan-part')),
    source_ref    TEXT NOT NULL,
    quote         TEXT CHECK (quote IS NULL OR length(quote) <= 200),
    plan          TEXT,
    part          TEXT,
    rank          TEXT CHECK (rank IS NULL OR rank IN ('A','B','C','D')),
    owner_lane    TEXT,
    owner_session TEXT,
    state         TEXT NOT NULL CHECK (state IN ('open','landed','decided')),
    started_at    TEXT,
    review_by     TEXT,
    woke_at       TEXT,
    head          TEXT,
    request_path  TEXT,
    landed_commit TEXT,
    decided_why   TEXT,
    notice_until  TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    start_head    TEXT,
    notice_by     TEXT,
    notice_outside_run INTEGER NOT NULL DEFAULT 0 CHECK (notice_outside_run IN (0, 1)),
    lane_path     TEXT,
    reason_class TEXT CHECK (reason_class IN ('guarantee','dependency','measured')),
    referent TEXT CHECK (referent IS NULL OR (length(referent) BETWEEN 1 AND 512 AND trim(referent) = referent)),
    unreasoned_close TEXT CHECK (unreasoned_close IS NULL OR unreasoned_close IN ('placed','historical')),
    close_kind TEXT GENERATED ALWAYS AS (CASE
      WHEN state <> 'decided' THEN NULL
      WHEN reason_class = 'guarantee' THEN 'guarantee'
      WHEN reason_class IS NULL AND substr(referent,1,4) = 'ask/' THEN 'not-asked'
      WHEN reason_class IS NULL AND referent IS NULL THEN unreasoned_close
    END) VIRTUAL,
    CHECK (owner_session IS NULL OR owner_lane IS NOT NULL),
    CHECK (owner_lane IS NULL OR review_by IS NOT NULL OR state <> 'open'),
    CHECK ((state = 'landed') = (landed_commit IS NOT NULL)),
    CHECK ((state = 'decided') = (decided_why IS NOT NULL)),
    CHECK (quote IS NULL OR source_kind IN ('owner-answer','owner-ask')),
    CHECK (
      (reason_class IS NULL AND referent IS NULL)
      OR (reason_class IS NOT NULL AND referent IS NOT NULL)
      OR (state = 'decided' AND reason_class IS NULL AND referent IS NOT NULL
          AND substr(referent,1,4) = 'ask/' AND length(referent) > 4)
    ),
    CHECK (state <> 'decided' OR reason_class IS NULL OR reason_class = 'guarantee'),
    CHECK ((state = 'decided') = (close_kind IS NOT NULL)),
    CHECK (unreasoned_close IS NULL OR (state = 'decided' AND reason_class IS NULL AND referent IS NULL))
  ) STRICT`,
  `CREATE TABLE prerequisite (
    commitment_id TEXT NOT NULL REFERENCES commitment(id),
    kind          TEXT NOT NULL CHECK (kind IN ('commit-on-main','commitment-closed','date','manual')),
    ref           TEXT NOT NULL,
    met_at        TEXT,
    PRIMARY KEY (commitment_id, kind, ref)
  ) STRICT`,
  `CREATE TABLE event (
    seq          INTEGER PRIMARY KEY,
    at           TEXT NOT NULL,
    run          TEXT NOT NULL,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('commitment','hand_back','unit','batch','word','notice','invariant')),
    subject_id   TEXT NOT NULL,
    type         TEXT NOT NULL,
    actor        TEXT NOT NULL,
    actor_role   TEXT NOT NULL CHECK (actor_role IN ('root','worker','plugin','owner','import')),
    from_state   TEXT,
    to_state     TEXT,
    note         TEXT NOT NULL DEFAULT '',
    data         TEXT NOT NULL DEFAULT '{}'
  ) STRICT`,
  "CREATE INDEX event_subject ON event (subject_kind, subject_id, seq DESC)",
  `CREATE TABLE hand_back (
    id         INTEGER PRIMARY KEY,
    run        TEXT NOT NULL,
    owner_lane TEXT NOT NULL,
    role       TEXT NOT NULL,
    round      INTEGER,
    session    TEXT NOT NULL,
    verdict    TEXT NOT NULL CHECK (verdict IN ('ready','blocked','accepted','changes','stuck','done')),
    head       TEXT,
    file       TEXT,
    at         TEXT NOT NULL,
    routing    TEXT NOT NULL DEFAULT 'unrouted' CHECK (routing IN ('unrouted','routed','rejected')),
    routed_at  TEXT,
    routed_by  TEXT
  ) STRICT`,
  `CREATE TABLE lane_session (
    lane    TEXT PRIMARY KEY,
    session TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE word (
    run      TEXT NOT NULL,
    word     TEXT NOT NULL,
    given_at TEXT NOT NULL,
    given_by TEXT NOT NULL,
    PRIMARY KEY (run, word)
  ) STRICT`,
  `CREATE TABLE invariant (
    id          TEXT PRIMARY KEY,
    doc_path    TEXT NOT NULL,
    anchor      TEXT NOT NULL,
    blob        TEXT NOT NULL,
    commit_sha  TEXT NOT NULL,
    declared_at TEXT NOT NULL,
    declared_by TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX commitment_owner_state ON commitment (owner_lane, state)",
  "CREATE INDEX hand_back_routing ON hand_back (routing, at)",
]

/** Each version's statements, in order: forward-only and additive (a non-additive change is the owner's). */
const V2 = [
  "CREATE TABLE filing_key (id INTEGER PRIMARY KEY CHECK (id = 1), key BLOB NOT NULL CHECK (length(key) = 32)) STRICT",
  "INSERT INTO filing_key (id, key) VALUES (1, randomblob(32))",
  // V1 always appended an event before touching its folded rows. Its INSERT omits this column; reject it
  // even if that old code predates the transaction's version check. Existing V1 events are not rewritten.
  "ALTER TABLE event ADD COLUMN writer_version INTEGER NOT NULL DEFAULT 1",
  `CREATE TRIGGER event_writer_version BEFORE INSERT ON event
     WHEN NEW.writer_version <> (SELECT user_version FROM pragma_user_version)
     BEGIN SELECT RAISE(ABORT, 'record: event writer format does not match the file'); END`,
  `CREATE TRIGGER event_follow_up_identity BEFORE INSERT ON event
     WHEN NEW.writer_version = (SELECT user_version FROM pragma_user_version) AND NEW.type = 'promised' AND
       CASE WHEN NOT json_valid(NEW.data) THEN 1
         WHEN json_extract(NEW.data, '$._tag') IS NOT 'promised' THEN 1
         WHEN coalesce(json_type(NEW.data, '$.sourceKind'), '') <> 'text' THEN 1
         WHEN json_extract(NEW.data, '$.sourceKind') IS NOT 'follow-up' THEN 0
         ELSE NOT (
           coalesce(json_type(NEW.data, '$.filing.source'), '') = 'text'
           AND length(json_extract(NEW.data, '$.filing.source')) = 64
           AND json_extract(NEW.data, '$.filing.source') NOT GLOB '*[^0-9a-f]*'
           AND coalesce(json_type(NEW.data, '$.filing.payload'), '') = 'text'
           AND length(json_extract(NEW.data, '$.filing.payload')) = 64
           AND json_extract(NEW.data, '$.filing.payload') NOT GLOB '*[^0-9a-f]*'
         )
       END
     BEGIN SELECT RAISE(ABORT, 'record: follow-up promise needs its filing identity'); END`,
]
/** Additive secondary indexes for O(1) targeted lookups and O(open) active scans (safe on V2 files). */
export const INDEXES: ReadonlyArray<string> = [
  "CREATE INDEX IF NOT EXISTS commitment_state ON commitment (state)",
  "CREATE INDEX IF NOT EXISTS commitment_notice ON commitment (notice_until) WHERE notice_until IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS commitment_unreadable_reason ON commitment (id) WHERE reason_class IS NULL AND referent IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS commitment_run_owner ON commitment (run, owner_lane)",
  "CREATE INDEX IF NOT EXISTS hand_back_run_owner ON hand_back (run, owner_lane)",
  "CREATE INDEX IF NOT EXISTS event_actor_run ON event (actor, run)",
  "CREATE INDEX IF NOT EXISTS event_promised ON event (subject_kind, type, seq) WHERE subject_kind = 'commitment' AND type = 'promised'",
]

export const MIGRATIONS: ReadonlyArray<ReadonlyArray<string>> = [V1, [...V2, ...INDEXES]]

/** The schema version this code writes: one per migration, so the two cannot disagree. */
export const VERSION = MIGRATIONS.length

// ── Where the file is ──

/** What finding and opening the file needs of the host: its files, paths, git and a digest. */
export type Platform = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Digest.Digest

/** The record files' directory: `<stateHome>/opencode-orchestrate` (`$XDG_STATE_HOME`), `~/.local/state` when unset or empty. */
export const stateDir = (stateHome: Option.Option<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    return path.join(Option.getOrElse(Option.filter(stateHome, (dir) => dir !== ""), () => path.join(TuiDirs.dirs().home, ".local/state")), "opencode-orchestrate")
  })

/** The record file of the repository `key`. */
export const pathOf = (stateHome: Option.Option<string>, key: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    return path.join(yield* stateDir(stateHome), `${key}.db`)
  })

/** What git prints for `args` in `checkout`, trimmed, when it exits 0 and prints something; else none. */
export const gitOut = (checkout: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make("git", ["-C", checkout, ...args], { stdin: "ignore", stderr: "ignore", forceKillAfter: "3 seconds" }))
      const [code, out] = yield* Effect.all([handle.exitCode, handle.stdout.pipe(Stream.decodeText(), Stream.mkString)], { concurrency: 2 })
      return Option.filter(Option.some(out.trim()), (text) => Number(code) === 0 && text !== "")
    }),
  ).pipe(Effect.orElseSucceed(() => Option.none<string>()))

/**
 * The checkout a workspace was made from, when `top` is laid out as `work` lays one (`<parent>/.work/<repo>/<name>`,
 * or Rift's older `<parent>/.rifts/<repo>/<name>`) and `<parent>/<repo>` is a git checkout; else `top` itself.
 */
export const baseOf = (top: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const parts = top.split(path.sep)
    const laid = Option.map(Option.liftPredicate(parts, (each) => each.length > 3 && [".work", ".rifts"].includes(each.at(-3) ?? "")), (each) => [...each.slice(0, -3), each.at(-2) ?? ""].join(path.sep))
    if (Option.isNone(laid)) return top
    const checked = yield* gitOut(laid.value, ["rev-parse", "--git-common-dir"])
    return Option.getOrElse(Option.as(checked, laid.value), () => top)
  })

/**
 * The repository key of the checkout at `checkout`: its origin's (repo-key.ts); else `local-` and the real path of
 * its repository's common git directory hashed, read from the checkout's base (`baseOf`) when it is a workspace, so
 * a workspace, a worktree and their base share one record, and two repositories never do.
 */
export const keyOfCheckout = (checkout: string) =>
  Effect.gen(function* () {
    const origin = Option.flatMap(yield* gitOut(checkout, ["config", "--get", "remote.origin.url"]), keyOfOrigin)
    if (Option.isSome(origin)) return origin.value
    const fs = yield* FileSystem.FileSystem
    const top = Option.getOrElse(yield* gitOut(checkout, ["rev-parse", "--show-toplevel"]), () => checkout)
    const common = Option.getOrElse(yield* gitOut(yield* baseOf(yield* fs.realPath(top)), ["rev-parse", "--path-format=absolute", "--git-common-dir"]), () => top)
    const digest = yield* Digest.Digest
    return localKey(yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(yield* fs.realPath(common))))
  })

// ── Rows ──

type Raw = Readonly<Record<string, SQLQueryBindings>>

const textOf = (row: Raw, column: string): Option.Option<string> => Option.liftPredicate(row[column], Predicate.isString)
const intOf = (row: Raw, column: string): Option.Option<number> => Option.liftPredicate(row[column], Predicate.isNumber)
const textIn = (row: Raw, column: string): string => Option.getOrElse(textOf(row, column), () => "")
const literalOf =
  <A extends string>(values: ReadonlyArray<A>, fallback: A) =>
  (row: Raw, column: string): A =>
    Option.getOrElse(
      Option.flatMap(textOf(row, column), (text) => Arr.findFirst(values, (value) => value === text)),
      () => fallback,
    )
const optLiteral =
  <A extends string>(values: ReadonlyArray<A>) =>
  (row: Raw, column: string): Option.Option<A> =>
    Option.flatMap(textOf(row, column), (text) => Arr.findFirst(values, (value) => value === text))

const prerequisiteOf = (row: Raw): Prerequisite => ({ kind: literalOf(PREREQUISITE_KINDS, "manual")(row, "kind"), ref: textIn(row, "ref"), metAt: textOf(row, "met_at") })

/**
 * A row's reason, decoded strictly: none for the null pair, the class and a canonical pointer for a full one, and why
 * not for anything else (a referent the grammar does not take, a class with no referent; unit C's `ask/` close).
 */
const reasonRead = (row: Raw): Result.Result<Option.Option<ReasonData>, string> => {
  const reasonClass = optLiteral(REASON_CLASSES)(row, "reason_class")
  const referent = textOf(row, "referent")
  if (Option.isNone(reasonClass) && Option.isNone(referent) && Option.isNone(textOf(row, "reason_class"))) return Result.succeed(Option.none())
  return Option.match(Option.all([reasonClass, Option.filter(referent, (pointer) => Option.isSome(referentOf(pointer)))]), {
    onNone: () => Result.fail(`commitment ${printable(textIn(row, "id"))}: its reason is not one this code reads (a class and a canonical referent)`),
    onSome: ([each, pointer]) => Result.succeed(Option.some({ reasonClass: each, referent: pointer })),
  })
}

const commitmentOf = (row: Raw, after: ReadonlyArray<Prerequisite>, reason: Option.Option<ReasonData>): Commitment => ({
  id: textIn(row, "id"),
  run: textIn(row, "run"),
  title: textIn(row, "title"),
  sourceKind: literalOf(SOURCE_KINDS, "follow-up")(row, "source_kind"),
  sourceRef: textIn(row, "source_ref"),
  quote: textOf(row, "quote"),
  plan: textOf(row, "plan"),
  part: textOf(row, "part"),
  rank: optLiteral(RANKS)(row, "rank"),
  ownerLane: textOf(row, "owner_lane"),
  ownerSession: textOf(row, "owner_session"),
  state: literalOf(STATES, "open")(row, "state"),
  startedAt: textOf(row, "started_at"),
  reviewBy: textOf(row, "review_by"),
  wokeAt: textOf(row, "woke_at"),
  head: textOf(row, "head"),
  requestPath: textOf(row, "request_path"),
  landedCommit: textOf(row, "landed_commit"),
  decidedWhy: textOf(row, "decided_why"),
  noticeUntil: textOf(row, "notice_until"),
  startHead: textOf(row, "start_head"),
  lanePath: textOf(row, "lane_path"),
  noticeBy: textOf(row, "notice_by"),
  noticeOutsideRun: Option.contains(intOf(row, "notice_outside_run"), 1),
  reason,
  unreasonedClose: optLiteral(UNREASONED_CLOSES)(row, "unreasoned_close"),
  createdAt: textIn(row, "created_at"),
  updatedAt: textIn(row, "updated_at"),
  after,
})

const handBackOf = (row: Raw): HandBack => ({
  id: Option.getOrElse(intOf(row, "id"), () => 0),
  run: textIn(row, "run"),
  ownerLane: textIn(row, "owner_lane"),
  role: textIn(row, "role"),
  round: intOf(row, "round"),
  session: textIn(row, "session"),
  verdict: literalOf(VERDICTS, "done")(row, "verdict"),
  head: textOf(row, "head"),
  file: textOf(row, "file"),
  at: textIn(row, "at"),
  routing: literalOf(ROUTINGS, "unrouted")(row, "routing"),
  routedAt: textOf(row, "routed_at"),
  routedBy: textOf(row, "routed_by"),
})

const wordOf = (row: Raw): Word => ({ run: textIn(row, "run"), word: textIn(row, "word"), givenAt: textIn(row, "given_at"), givenBy: textIn(row, "given_by") })

const invariantOf = (row: Raw): Invariant => ({
  id: textIn(row, "id"),
  docPath: textIn(row, "doc_path"),
  anchor: textIn(row, "anchor"),
  blob: textIn(row, "blob"),
  commit: textIn(row, "commit_sha"),
  declaredAt: textIn(row, "declared_at"),
  declaredBy: textIn(row, "declared_by"),
})

/** The rows as they stand, or why a row does not read (a reason this code does not decode). */
const filingsOf = (db: Database) =>
  Result.map(eventsOf(db.query<Raw, []>("SELECT * FROM event WHERE subject_kind = 'commitment' AND type = 'promised' ORDER BY seq").all()), (promises) => fold(EMPTY, promises).filings)

const decodeCommitmentRow = (row: Raw, after: ReadonlyMap<string, ReadonlyArray<Prerequisite>>) =>
  Result.map(reasonRead(row), (reason) => [textIn(row, "id"), commitmentOf(row, after.get(textIn(row, "id")) ?? [], reason)] as const)

const prerequisitesForIds = (db: Database, ids: ReadonlyArray<string>): Map<string, Array<Prerequisite>> => {
  const after = new Map<string, Array<Prerequisite>>()
  const unique = Arr.dedupe(ids)
  if (unique.length === 0) return after
  const placeholders = unique.map(() => "?").join(", ")
  for (const row of db.query<Raw, Array<SQLQueryBindings>>(`SELECT * FROM prerequisite WHERE commitment_id IN (${placeholders}) ORDER BY rowid`).all(...unique)) {
    const id = textIn(row, "commitment_id")
    after.set(id, [...(after.get(id) ?? []), prerequisiteOf(row)])
  }
  return after
}

const commitmentsByIds = (db: Database, ids: ReadonlyArray<string>): Result.Result<Map<string, Commitment>, string> => {
  const unique = Arr.dedupe(ids)
  if (unique.length === 0) return Result.succeed(new Map())
  const placeholders = unique.map(() => "?").join(", ")
  const rawRows = db.query<Raw, Array<SQLQueryBindings>>(`SELECT * FROM commitment WHERE id IN (${placeholders})`).all(...unique)
  if (rawRows.length === 0) return Result.succeed(new Map())
  const after = prerequisitesForIds(db, rawRows.map((row) => textIn(row, "id")))
  return Result.map(Result.all(rawRows.map((row) => decodeCommitmentRow(row, after))), (pairs) => new Map(pairs))
}

const openByOwner = (db: Database, ownerLane: string): Result.Result<Map<string, Commitment>, string> => {
  const rawRows = db.query<Raw, [string]>("SELECT * FROM commitment WHERE owner_lane = ? AND state = 'open'").all(ownerLane)
  if (rawRows.length === 0) return Result.succeed(new Map())
  const after = prerequisitesForIds(db, rawRows.map((row) => textIn(row, "id")))
  return Result.map(Result.all(rawRows.map((row) => decodeCommitmentRow(row, after))), (pairs) => new Map(pairs))
}

/** O(1) check against the partial index for any row with a newer-format reason this code refuses to write past. */
const checkUnreadableReasons = (db: Database): Result.Result<void, string> => {
  return Option.match(
    Option.fromNullishOr(db.query<Raw, []>("SELECT id, reason_class, referent FROM commitment WHERE reason_class IS NULL AND referent IS NOT NULL LIMIT 1").get()),
    { onNone: () => Result.void, onSome: (bad) => Result.map(reasonRead(bad), () => { return }) },
  )
}

const actedFor = (db: Database, actor: string, run: string): Set<string> => {
  return Option.match(
    Option.fromNullishOr(db.query<Raw, [string, string]>("SELECT 1 AS ok FROM event WHERE actor = ? AND run = ? LIMIT 1").get(actor, run)),
    { onNone: () => new Set(), onSome: () => new Set([actedKey(actor, run)]) },
  )
}

const invariantById = (db: Database, id: string): Map<string, Invariant> => {
  return Option.match(
    Option.fromNullishOr(db.query<Raw, [string]>("SELECT * FROM invariant WHERE id = ?").get(id)),
    { onNone: () => new Map(), onSome: (row) => new Map([[textIn(row, "id"), invariantOf(row)]]) },
  )
}

const wordsByKeys = (db: Database, run: string, names: ReadonlyArray<string>): Map<string, Word> => {
  const unique = Arr.dedupe(names)
  if (unique.length === 0) return new Map()
  const placeholders = unique.map(() => "?").join(", ")
  const rows = db.query<Raw, Array<SQLQueryBindings>>(`SELECT * FROM word WHERE run = ? AND word IN (${placeholders})`).all(run, ...unique)
  return new Map(rows.map((row) => [wordKey(textIn(row, "run"), textIn(row, "word")), wordOf(row)] as const))
}

/** Loads a commitment and any dependency chain starting from `startId` (for cycle/open checks in `defer`). */
const dependencyChainOf = (db: Database, startId: string, loaded: Map<string, Commitment>): Result.Result<void, string> => {
  const seen = new Set<string>()
  let cursor: Option.Option<string> = Option.some(startId)
  while (Option.isSome(cursor)) {
    const id = cursor.value
    if (seen.has(id)) break
    seen.add(id)
    let row = Option.fromUndefinedOr(loaded.get(id))
    if (Option.isNone(row)) {
      const fetched = commitmentsByIds(db, [id])
      if (Result.isFailure(fetched)) return Result.fail(fetched.failure)
      for (const [k, v] of fetched.success) loaded.set(k, v)
      row = Option.fromUndefinedOr(loaded.get(id))
    }
    if (Option.isNone(row)) break
    cursor = Option.flatMap(row.value.reason, (reason) =>
      Option.map(
        Option.liftPredicate(reason.referent, (ref) => reason.reasonClass === "dependency" && ref.startsWith("commitment/")),
        (ref) => ref.slice("commitment/".length),
      ),
    )
  }
  return Result.void
}

/** O(open) snapshot: open commitments, their prerequisite targets, active notices, and unrouted hand-backs. */
const activeSnapshotOf = (db: Database): Result.Result<Snapshot, string> => {
  const openRaw = db.query<Raw, []>("SELECT * FROM commitment WHERE state = 'open'").all()
  const noticeRaw = db.query<Raw, []>("SELECT * FROM commitment WHERE notice_until IS NOT NULL AND state <> 'open'").all()
  const combinedRaw = [...openRaw, ...noticeRaw]
  const combinedIds = combinedRaw.map((row) => textIn(row, "id"))
  const after = prerequisitesForIds(db, combinedIds)
  const decoded = Result.all(combinedRaw.map((row) => decodeCommitmentRow(row, after)))
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure)
  const commitments = new Map<string, Commitment>(decoded.success)
  const missingPrereqs = Arr.dedupe(
    [...after.values()].flatMap((list) =>
      list.filter((p) => p.kind === "commitment-closed" && !commitments.has(p.ref)).map((p) => p.ref),
    ),
  )
  const prereqTargets = commitmentsByIds(db, missingPrereqs)
  if (Result.isFailure(prereqTargets)) return Result.fail(prereqTargets.failure)
  for (const [k, v] of prereqTargets.success) commitments.set(k, v)
  const handBacks = new Map(
    db.query<Raw, []>("SELECT * FROM hand_back WHERE routing = 'unrouted'").all().map((row) => [Option.getOrElse(intOf(row, "id"), () => 0), handBackOf(row)] as const),
  )
  return Result.succeed({ commitments, handBacks, words: new Map(), acted: new Set(), invariants: new Map(), filings: new Map() })
}

const emptySnapshot = (): Snapshot => ({ commitments: new Map(), handBacks: new Map(), words: new Map(), acted: new Set(), invariants: new Map(), filings: new Map() })

const invariantForReferent = (db: Database, referent: string): Map<string, Invariant> =>
  Bool.match(referent.startsWith("invariant/"), {
    onFalse: () => new Map(),
    onTrue: () => invariantById(db, referent.slice("invariant/".length)),
  })

const singleHandBack = (row: Option.Option<Raw>): Map<number, HandBack> =>
  Option.match(row, {
    onNone: () => new Map(),
    onSome: (found) => new Map([[Option.getOrElse(intOf(found, "id"), () => 0), handBackOf(found)]]),
  })

/** O(1) witness that `unit` belongs to `run` (a commitment or hand-back owned by `unit` in `run`, never `root`). */
const unitProofForReferent = (
  db: Database,
  run: string,
  referent: string,
  commitments: Map<string, Commitment>,
): Result.Result<Map<number, HandBack>, string> => {
  if (!referent.startsWith("unit/")) return Result.succeed(new Map())
  const unit = referent.slice("unit/".length)
  if (unit === "root") return Result.succeed(new Map())
  const owned = Option.fromNullishOr(
    db.query<Raw, [string, string]>("SELECT * FROM commitment WHERE run = ? AND owner_lane = ? LIMIT 1").get(run, unit),
  )
  if (Option.isSome(owned)) {
    const id = textIn(owned.value, "id")
    if (commitments.has(id)) return Result.succeed(new Map())
    const after = prerequisitesForIds(db, [id])
    return Result.map(decodeCommitmentRow(owned.value, after), ([, row]) => {
      commitments.set(id, row)
      return new Map<number, HandBack>()
    })
  }
  return Result.succeed(
    singleHandBack(
      Option.fromNullishOr(
        db.query<Raw, [string, string]>("SELECT * FROM hand_back WHERE run = ? AND owner_lane = ? LIMIT 1").get(run, unit),
      ),
    ),
  )
}

const snapshotForLane = (db: Database, unit: string): Result.Result<Snapshot, string> =>
  Result.flatMap(commitmentsByIds(db, [unit]), (target) =>
    Result.map(openByOwner(db, unit), (owned) => ({ ...emptySnapshot(), commitments: new Map([...owned, ...target]) })),
  )

const snapshotForDecide = (db: Database, command: Extract<Command, { readonly _tag: "decide" }>, context: Context): Result.Result<Snapshot, string> =>
  Result.flatMap(
    commitmentsByIds(db, [
      command.id,
      ...Option.toArray(
        Option.map(
          Option.liftPredicate(command.reason.referent, (ref) => ref.startsWith("commitment/")),
          (ref) => ref.slice("commitment/".length),
        ),
      ),
    ]),
    (target) => {
      const commitments = new Map(target)
      const row = Option.fromUndefinedOr(commitments.get(command.id))
      const acted = Option.match(row, { onNone: () => new Set<string>(), onSome: (each) => actedFor(db, context.actor.id, each.run) })
      const handBacks = Option.match(row, {
        onNone: () => Result.succeed(new Map<number, HandBack>()),
        onSome: (each) => unitProofForReferent(db, each.run, command.reason.referent, commitments),
      })
      return Result.map(handBacks, (hb) => ({ ...emptySnapshot(), commitments, handBacks: hb, acted, invariants: invariantForReferent(db, command.reason.referent) }))
    },
  )

const snapshotForDefer = (db: Database, command: Extract<Command, { readonly _tag: "defer" }>): Result.Result<Snapshot, string> =>
  Result.flatMap(commitmentsByIds(db, [command.id]), (target) => {
    const commitments = new Map(target)
    const dep = Bool.match(command.reason.referent.startsWith("commitment/"), {
      onFalse: () => Result.void,
      onTrue: () => dependencyChainOf(db, command.reason.referent.slice("commitment/".length), commitments),
    })
    const row = Option.fromUndefinedOr(commitments.get(command.id))
    const handBacks = Option.match(row, {
      onNone: () => Result.succeed(new Map<number, HandBack>()),
      onSome: (each) => unitProofForReferent(db, each.run, command.reason.referent, commitments),
    })
    return Result.flatMap(dep, () => Result.map(handBacks, (hb) => ({ ...emptySnapshot(), commitments, handBacks: hb, invariants: invariantForReferent(db, command.reason.referent) })))
  })

const snapshotForAssign = (db: Database, command: Extract<Command, { readonly _tag: "assign" }>): Result.Result<Snapshot, string> => {
  const refs = [command.id, ...command.after.filter((a) => a.kind === "commitment-closed").map((a) => a.ref)]
  const manualWords = command.after.filter((a) => a.kind === "manual").map((a) => a.ref)
  return Result.map(commitmentsByIds(db, refs), (commitments) => {
    const words = Option.match(Option.fromUndefinedOr(commitments.get(command.id)), { onNone: () => new Map<string, Word>(), onSome: (each) => wordsByKeys(db, each.run, manualWords) })
    return { ...emptySnapshot(), commitments, words }
  })
}

const snapshotForWord = (db: Database, command: Extract<Command, { readonly _tag: "word" }>): Result.Result<Snapshot, string> => {
  const words = Option.match(Option.fromNullishOr(db.query<Raw, [string, string]>("SELECT * FROM word WHERE run = ? AND word = ?").get(command.run, command.word)), {
    onNone: () => new Map<string, Word>(),
    onSome: (row) => new Map([[wordKey(textIn(row, "run"), textIn(row, "word")), wordOf(row)]]),
  })
  const waitingIds = db
    .query<Raw, [string, string]>(
      "SELECT DISTINCT p.commitment_id AS id FROM prerequisite p JOIN commitment c ON c.id = p.commitment_id WHERE c.run = ? AND c.state = 'open' AND p.kind = 'manual' AND p.ref = ? AND p.met_at IS NULL",
    )
    .all(command.run, command.word)
    .map((r) => textIn(r, "id"))
  return Result.map(commitmentsByIds(db, waitingIds), (commitments) => ({ ...emptySnapshot(), commitments, words }))
}

const snapshotForAdd = (db: Database, command: Extract<Command, { readonly _tag: "add" }>): Result.Result<Snapshot, string> => {
  if (command.sourceKind === "follow-up") return snapshotOf(db)
  const ids = [
    ...command.parts.map((p) => p.id),
    ...command.parts.flatMap((p) => Option.getOrElse(p.after, () => []).filter((a) => a.kind === "commitment-closed").map((a) => a.ref)),
    ...Option.toArray(command.plan),
  ]
  return Result.flatMap(commitmentsByIds(db, ids), (target) => {
    const commitments = new Map(target)
    const ref = Option.map(command.reason, (r) => r.referent)
    const dep = Option.match(Option.filter(ref, (r) => r.startsWith("commitment/")), {
      onNone: () => Result.void,
      onSome: (r) => dependencyChainOf(db, r.slice("commitment/".length), commitments),
    })
    const handBacks = Option.match(ref, {
      onNone: () => Result.succeed(new Map<number, HandBack>()),
      onSome: (r) => unitProofForReferent(db, command.run, r, commitments),
    })
    const invariants = Option.match(ref, { onNone: () => new Map<string, Invariant>(), onSome: (r) => invariantForReferent(db, r) })
    const manualWords = command.parts.flatMap((p) => Option.getOrElse(p.after, () => []).filter((a) => a.kind === "manual").map((a) => a.ref))
    return Result.flatMap(dep, () => Result.map(handBacks, (hb) => ({ ...emptySnapshot(), commitments, handBacks: hb, invariants, words: wordsByKeys(db, command.run, manualWords) })))
  })
}

/** Loads only the minimal rows `decideCommand` needs for `command`, preserving exact equivalence to `snapshotOf`. */
const snapshotForCommand = (db: Database, command: Command, context: Context): Result.Result<Snapshot, string> =>
  Result.flatMap(checkUnreadableReasons(db), () =>
    Match.valueTags(command, {
      lane: (cmd) => snapshotForLane(db, cmd.unit),
      decide: (cmd) => snapshotForDecide(db, cmd, context),
      defer: (cmd) => snapshotForDefer(db, cmd),
      reopen: (cmd) =>
        Result.map(commitmentsByIds(db, [cmd.id]), (commitments) => {
          const acted = Option.match(Option.fromUndefinedOr(commitments.get(cmd.id)), { onNone: () => new Set<string>(), onSome: (each) => actedFor(db, context.actor.id, each.run) })
          return { ...emptySnapshot(), commitments, acted }
        }),
      seen: (cmd) => Result.map(commitmentsByIds(db, [cmd.id]), (commitments) => ({ ...emptySnapshot(), commitments })),
      release: (cmd) => Result.map(commitmentsByIds(db, [cmd.id]), (commitments) => ({ ...emptySnapshot(), commitments })),
      assign: (cmd) => snapshotForAssign(db, cmd),
      order: (cmd) =>
        Result.flatMap(commitmentsByIds(db, cmd.ids), (target) =>
          Result.map(openByOwner(db, cmd.ownerLane), (owned) => ({ ...emptySnapshot(), commitments: new Map([...owned, ...target]) })),
        ),
      word: (cmd) => snapshotForWord(db, cmd),
      invariant: (cmd) => Result.succeed({ ...emptySnapshot(), invariants: invariantById(db, cmd.id) }),
      route: (cmd) => Result.succeed({ ...emptySnapshot(), handBacks: singleHandBack(Option.fromNullishOr(db.query<Raw, [number]>("SELECT * FROM hand_back WHERE id = ?").get(cmd.handBack))) }),
      hand_back: (cmd) =>
        Result.map(commitmentsByIds(db, cmd.claims), (commitments) => ({
          ...emptySnapshot(),
          commitments,
          handBacks: singleHandBack(Option.fromNullishOr(db.query<Raw, []>("SELECT * FROM hand_back ORDER BY id DESC LIMIT 1").get())),
        })),
      pass: () => activeSnapshotOf(db),
      add: (cmd) => snapshotForAdd(db, cmd),
      import: () => snapshotOf(db),
    }),
  )

const snapshotOf = (db: Database): Result.Result<Snapshot, string> => {
  const after = new Map<string, Array<Prerequisite>>()
  for (const row of db.query<Raw, []>("SELECT * FROM prerequisite ORDER BY rowid").all()) {
    const id = textIn(row, "commitment_id")
    after.set(id, [...(after.get(id) ?? []), prerequisiteOf(row)])
  }
  const rows = Result.all(db.query<Raw, []>("SELECT * FROM commitment").all().map((row) => Result.map(reasonRead(row), (reason) => [textIn(row, "id"), commitmentOf(row, after.get(textIn(row, "id")) ?? [], reason)] as const)))
  const handBacks = new Map(db.query<Raw, []>("SELECT * FROM hand_back").all().map((row) => [Option.getOrElse(intOf(row, "id"), () => 0), handBackOf(row)] as const))
  const words = new Map(db.query<Raw, []>("SELECT * FROM word").all().map((row) => [wordKey(textIn(row, "run"), textIn(row, "word")), wordOf(row)] as const))
  const acted = new Set(db.query<Raw, []>("SELECT DISTINCT actor, run FROM event").all().map((row) => actedKey(textIn(row, "actor"), textIn(row, "run"))))
  const invariants = new Map(db.query<Raw, []>("SELECT * FROM invariant").all().map((row) => [textIn(row, "id"), invariantOf(row)] as const))
  return Result.map(Result.all([rows, filingsOf(db)]), ([each, filings]): Snapshot => ({ commitments: new Map(each), handBacks, words, acted, invariants, filings }))
}

const DataCodec = Schema.fromJsonString(Happening)
const encodeData = Schema.encodeSync(DataCodec)
const decodeData = Schema.decodeUnknownResult(DataCodec)

const nullable = <A>(value: Option.Option<A>) => Option.getOrNull(value)

const COMMITMENT_COLUMNS = [
  "id", "run", "title", "source_kind", "source_ref", "quote", "plan", "part", "rank", "owner_lane", "owner_session", "state", "started_at",
  "review_by", "woke_at", "head", "request_path", "landed_commit", "decided_why", "notice_until", "created_at", "updated_at",
  "start_head", "notice_by", "notice_outside_run", "lane_path", "reason_class", "referent", "unreasoned_close",
]

const UPSERT_COMMITMENT = `INSERT INTO commitment (${COMMITMENT_COLUMNS.join(", ")}) VALUES (${COMMITMENT_COLUMNS.map(() => "?").join(", ")})
  ON CONFLICT (id) DO UPDATE SET ${COMMITMENT_COLUMNS.slice(1).map((column) => `${column} = excluded.${column}`).join(", ")}`

const commitmentValues = (row: Commitment): ReadonlyArray<SQLQueryBindings> => [
  row.id, row.run, row.title, row.sourceKind, row.sourceRef, nullable(row.quote), nullable(row.plan), nullable(row.part), nullable(row.rank),
  nullable(row.ownerLane), nullable(row.ownerSession), row.state, nullable(row.startedAt), nullable(row.reviewBy), nullable(row.wokeAt),
  nullable(row.head), nullable(row.requestPath), nullable(row.landedCommit), nullable(row.decidedWhy), nullable(row.noticeUntil), row.createdAt, row.updatedAt,
  nullable(row.startHead), nullable(row.noticeBy), Number(row.noticeOutsideRun), nullable(row.lanePath),
  nullable(Option.map(row.reason, (each) => each.reasonClass)), nullable(Option.map(row.reason, (each) => each.referent)), nullable(row.unreasonedClose),
]

const writeCommitment = (db: Database, row: Commitment): void => {
  db.query<Raw, Array<SQLQueryBindings>>(UPSERT_COMMITMENT).run(...commitmentValues(row))
  db.query<Raw, [string]>("DELETE FROM prerequisite WHERE commitment_id = ?").run(row.id)
  for (const each of row.after) db.query<Raw, Array<SQLQueryBindings>>("INSERT INTO prerequisite (commitment_id, kind, ref, met_at) VALUES (?, ?, ?, ?)").run(row.id, each.kind, each.ref, nullable(each.metAt))
}

const writeHandBack = (db: Database, row: HandBack): void => {
  db.query<Raw, Array<SQLQueryBindings>>(
    `INSERT INTO hand_back (id, run, owner_lane, role, round, session, verdict, head, file, at, routing, routed_at, routed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET routing = excluded.routing, routed_at = excluded.routed_at, routed_by = excluded.routed_by`,
  ).run(row.id, row.run, row.ownerLane, row.role, nullable(row.round), row.session, row.verdict, nullable(row.head), nullable(row.file), row.at, row.routing, nullable(row.routedAt), nullable(row.routedBy))
}

const writeWord = (db: Database, row: Word): void => {
  db.query<Raw, Array<SQLQueryBindings>>("INSERT OR IGNORE INTO word (run, word, given_at, given_by) VALUES (?, ?, ?, ?)").run(row.run, row.word, row.givenAt, row.givenBy)
}

const writeInvariant = (db: Database, row: Invariant): void => {
  db.query<Raw, Array<SQLQueryBindings>>("INSERT OR IGNORE INTO invariant (id, doc_path, anchor, blob, commit_sha, declared_at, declared_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    row.id, row.docPath, row.anchor, row.blob, row.commit, row.declaredAt, row.declaredBy,
  )
}

const writeEvent = (db: Database, event: BoundedEvent): void => {
  db.query<Raw, Array<SQLQueryBindings>>(
    "INSERT INTO event (at, run, subject_kind, subject_id, type, actor, actor_role, from_state, to_state, note, data, writer_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(event.at, event.run, event.subjectKind, event.subjectId, event.happening._tag, event.actor.id, event.actor.role, nullable(event.fromState), nullable(event.toState), event.note, encodeData(event.happening), VERSION)
}

/** Each row the fold changed: a row object is replaced only when an event touched it. */
const changed = <K, V>(before: ReadonlyMap<K, V>, after: ReadonlyMap<K, V>): ReadonlyArray<V> =>
  [...after].flatMap(([key, value]) => Arr.filter([value], () => before.get(key) !== value))

const write = (db: Database, before: Snapshot, events: ReadonlyArray<BoundedEvent>): Snapshot => {
  const after = fold(before, events)
  for (const event of events) writeEvent(db, event)
  for (const row of changed(before.commitments, after.commitments)) writeCommitment(db, row)
  for (const row of changed(before.handBacks, after.handBacks)) writeHandBack(db, row)
  for (const row of changed(before.words, after.words)) writeWord(db, row)
  for (const row of changed(before.invariants, after.invariants)) writeInvariant(db, row)
  return after
}

const eventOf = (row: Raw): Result.Result<StoredEvent, string> =>
  Result.map(
    Result.mapError(decodeData(textIn(row, "data")), () => `event ${Option.getOrElse(intOf(row, "seq"), () => 0)}: unsupported event data (record/event-data)`),
    (happening): StoredEvent => ({
      seq: Option.getOrElse(intOf(row, "seq"), () => 0),
      at: textIn(row, "at"),
      run: textIn(row, "run"),
      subjectKind: literalOf(SUBJECT_KINDS, "commitment")(row, "subject_kind"),
      subjectId: textIn(row, "subject_id"),
      actor: { id: textIn(row, "actor"), role: literalOf(ACTOR_ROLES, "plugin")(row, "actor_role") },
      fromState: textOf(row, "from_state"),
      toState: textOf(row, "to_state"),
      note: textIn(row, "note"),
      happening,
    }),
  )

const eventsOf = (rows: ReadonlyArray<Raw>): Result.Result<ReadonlyArray<StoredEvent>, string> => Result.all(rows.map(eventOf))

const filingKeyOf = (db: Database) =>
  Option.flatMap(Option.fromNullishOr(db.query<Raw, []>("SELECT key FROM filing_key WHERE id = 1").get()), (row) =>
    Option.liftPredicate(row.key, (key): key is Uint8Array => key instanceof Uint8Array && key.byteLength === 32),
  )

const signedContext = (db: Database, command: Command, context: Context): Context => {
  const unsigned = { actor: context.actor, now: context.now }
  if (command._tag !== "add" || command.sourceKind !== "follow-up") return unsigned
  return Option.getOrElse(Option.map(filingKeyOf(db), (key) => contextForFiling(unsigned, command, filingMac(key))), () => unsigned)
}

/** A native read-only handle carries its refusal. A writable handle checks its format under the write lock. */
export const make = (db: Database, refusal: Option.Option<Printable>): CommitmentRecord["Service"] => {
  const attempt = <A>(name: string, body: () => A) => Effect.try({ try: body, catch: (cause) => new RecordFailed({ message: printed`record ${printable(name)}: ${diagnostic(cause)}` }) })
  const decoded = <A>(name: string, result: Result.Result<A, string>) =>
    Result.match(result, { onFailure: (message) => Effect.fail(new RecordFailed({ message: printed`record ${printable(name)}: ${printable(message)}` })), onSuccess: (value) => Effect.succeed(value) })
  const checked = <A>(work: () => Result.Result<Result.Result<A, RecordRefused>, string>) => {
    const version = versionOf(db)
    if (version !== VERSION) return Result.succeed(Result.fail(new RecordFailed({ message: wrongFormat(db.filename, version) })))
    return work()
  }
  const decided = <A>(name: string, work: () => Result.Result<Result.Result<A, RecordRefused | RecordFailed>, string>) =>
    Option.match(refusal, {
      onSome: (why) => Effect.fail(new RecordFailed({ message: why })),
      onNone: () => attempt(name, work).pipe(
        Effect.flatMap((reply) => decoded(name, reply)),
        Effect.flatMap((reply) => Result.match(reply, { onFailure: Effect.fail, onSuccess: Effect.succeed })),
      ),
    })
  return CommitmentRecord.of({
    run: (command, context) =>
      decided(command._tag, () => db.transaction(() => checked(() =>
        // A file whose version or rows this code cannot read refuses the whole write.
        Result.map(snapshotForCommand(db, command, context), (before) =>
          Result.map(decideCommand(before, command, signedContext(db, command, context)), (events) => ({ events, snapshot: write(db, before, events) }))),
      )).immediate()),
    replayed: (command, context) =>
      decided("replay", () => db.transaction(() => checked(() =>
        Result.map(filingsOf(db), (filings) => replayFiling(filings, command, signedContext(db, command, context))),
      )).deferred()),
    read: attempt("read", () => db.transaction(() => snapshotOf(db)).deferred()).pipe(Effect.flatMap((read) => decoded("read", read))),
    get: (id) =>
      attempt("get", () => db.transaction(() => commitmentsByIds(db, [id])).deferred()).pipe(
        Effect.flatMap((got) => decoded("get", got)),
        Effect.map((map) => Option.fromUndefinedOr(map.get(id))),
      ),
    active: attempt("active", () => db.transaction(() => activeSnapshotOf(db)).deferred()).pipe(Effect.flatMap((read) => decoded("active", read))),
    actors: attempt("actors", () =>
      db.query<Raw, []>("SELECT DISTINCT actor FROM event").all().map((row) => textIn(row, "actor")).filter((id) => id !== ""),
    ),
    hasActor: (actorId) =>
      attempt("hasActor", () => Option.isSome(Option.fromNullishOr(db.query<Raw, [string]>("SELECT 1 AS ok FROM event WHERE actor = ? LIMIT 1").get(actorId)))),
    openLanePaths: attempt("openLanePaths", () =>
      db.query<Raw, []>("SELECT DISTINCT lane_path FROM commitment WHERE state = 'open' AND lane_path IS NOT NULL").all().map((row) => textIn(row, "lane_path")).filter((p) => p !== ""),
    ),
    history: (subjectKind, subjectId) =>
      attempt("history", () => db.query<Raw, [string, string]>("SELECT * FROM event WHERE subject_kind = ? AND subject_id = ? ORDER BY seq").all(subjectKind, subjectId)).pipe(
        Effect.flatMap((rows) => decoded("history", eventsOf(rows))),
      ),
    events: attempt("events", () => db.query<Raw, []>("SELECT * FROM event ORDER BY seq").all()).pipe(Effect.flatMap((rows) => decoded("events", eventsOf(rows)))),
  })
}

// ── Opening ──

const versionOf = (db: Database): number => Option.getOrElse(intOf(db.query<Raw, []>("PRAGMA user_version").get() ?? {}, "user_version"), () => 0)
const wrongFormat = (path: string, version: number): Printable => {
  let advice = "migrate it before writing"
  if (version > VERSION) advice = "update it to write"
  return printed`record: ${printable(path)} is version ${printable(String(version))}; this code writes version ${printable(String(VERSION))}: ${printable(advice)}`
}

/** Every migration past the file's version, in one immediate transaction; none when another writer did them first. */
const migrate = (db: Database): number =>
  db
    .transaction(() => {
      const from = versionOf(db)
      for (const statements of MIGRATIONS.slice(from)) for (const statement of statements) db.run(statement)
      if (from < MIGRATIONS.length) db.run(`PRAGMA user_version = ${MIGRATIONS.length}`)
      // Ensure additive secondary indexes exist on existing V2 files opened after this change.
      if (from === MIGRATIONS.length) for (const index of INDEXES) db.run(index)
      return Math.max(from, MIGRATIONS.length)
    })
    .immediate()

/** A name no other process picks: SQLite's own random bytes, as hex. */
const ownSuffix = (db: Database): string => String(db.query<Raw, []>("SELECT lower(hex(randomblob(8))) AS own").get()?.["own"] ?? "")

/** The day's backup beside the file, once a UTC day, the newest `BACKUPS_KEPT` kept. */
export const backup = (db: Database, file: string, now: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = path.join(path.dirname(file), "backup")
    const key = path.basename(file, ".db")
    const day = path.join(dir, `${key}-${isoOf(now).slice(0, 10)}.db`)
    if (yield* fs.exists(day)) return
    yield* fs.makeDirectory(dir, { recursive: true })
    // Into a file of this process's own, then renamed: two processes opening at once each write whole copies, never one file.
    const own = `${day}.${ownSuffix(db)}.tmp`
    yield* Effect.try({ try: () => db.query<Raw, [string]>("VACUUM INTO ?").run(own), catch: (cause) => new RecordFailed({ message: printed`record: backup ${printable(day)}: ${diagnostic(cause)}` }) })
    yield* fs.rename(own, day)
    const days = Arr.sort(
      (yield* fs.readDirectory(dir)).filter((name) => name.startsWith(`${key}-`) && name.endsWith(".db") && name.length === key.length + 14),
      Order.String,
    )
    yield* Effect.forEach(days.slice(0, Math.max(0, days.length - BACKUPS_KEPT)), (name) => fs.remove(path.join(dir, name)))
  })

export interface OpenOptions {
  /** Open to read only (`mode=ro`): the CLI's reads. */
  readonly readonly: boolean
  /** Now, epoch ms: the day of the backup. */
  readonly now: number
}

/** How long a writer waits on another's lock, ms: SQLite's busy timeout, and the open's own retries. */
const BUSY_MS = 5000
/** The pause between the open's retries while another writer holds the file. */
const BUSY_PAUSE_MS = 20
const PRAGMAS = [`PRAGMA busy_timeout = ${BUSY_MS}`, "PRAGMA foreign_keys = ON"]

const isBusy = (cause: unknown): boolean => cause instanceof Error && "code" in cause && cause.code === "SQLITE_BUSY"

/** `work`, retried every 20 ms while SQLite answers SQLITE_BUSY, for as long as the busy timeout; its last try's failure else. */
const settled = <A>(work: () => A) =>
  Effect.try({ try: work, catch: (cause) => cause }).pipe(Effect.retry({ while: isBusy, schedule: Schedule.spaced(`${BUSY_PAUSE_MS} millis`), times: BUSY_MS / BUSY_PAUSE_MS }))

/** An open database, and why its writes are refused when they are. */
interface Connected {
  readonly db: Database
  readonly refusal: Option.Option<Printable>
}

/** The database at `path`, existing, attached with the record's pragmas: no migration, no backup (`connect` does both). */
const attached = (path: string, readonly: boolean): Database => {
  const db = new Database(path, { readonly, create: !readonly, strict: true })
  for (const pragma of PRAGMAS.slice(0, 2 - Number(readonly))) db.run(pragma)
  return db
}

/** The database at `path` opened, created and migrated (or read-only), and why its writes are refused when they are. */
const connect = (path: string, options: OpenOptions) =>
  Effect.gen(function* () {
    if (options.readonly) return { db: attached(path, true), refusal: Option.some(printed`record: ${printable(path)} is open to read only`) }
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    yield* fs.makeDirectory(paths.dirname(path), { recursive: true })
    const db = attached(path, false)
    const version = yield* settled(() => migrate(db))
    if (version === VERSION) {
      // Switching journal modes can report SQLITE_BUSY without waiting for the busy timeout.
      yield* settled(() => db.run("PRAGMA journal_mode = WAL"))
      db.run("PRAGMA synchronous = NORMAL")
      yield* backup(db, path, options.now)
    }
    return { db, refusal: Option.none() }
  }).pipe(Effect.mapError((cause) => new RecordFailed({ message: printed`record: open ${printable(path)}: ${diagnostic(cause)}` })))

/** The record at `path`, open for the scope's life. */
export const open = (path: string, options: OpenOptions) => Effect.acquireRelease(connect(path, options), (opened: Connected) => Effect.sync(() => opened.db.close()))

/** The store on the file at `path` outside a scope, for a script that runs commands one after another (a writer process, a test); `close` ends it. */
export const connected = (path: string, options: OpenOptions) => Effect.map(connect(path, options), (each) => ({ store: make(each.db, each.refusal), close: () => each.db.close() }))

/** The record at `path` as the layer's store. A file that cannot be opened is a defect at setup, naming why. */
export const layer = (path: string, options: OpenOptions) => Layer.effect(CommitmentRecord, Effect.map(open(path, options), (each) => make(each.db, each.refusal)))

/** A store that refuses every call with `failed`: the record whose file did not open, so its callers say why and go on. */
export const failedStore = (failed: RecordFailed): CommitmentRecord["Service"] =>
  CommitmentRecord.of({ run: () => Effect.fail(failed), replayed: () => Effect.fail(failed), read: Effect.fail(failed), history: () => Effect.fail(failed), events: Effect.fail(failed) })

/** The record at `path`, opened at the layer's build with now's backup; a file that does not open gives `failedStore`, never a dead plugin. */
export const layerOrFailed = (path: Effect.Effect<string, unknown, Platform>) =>
  Layer.effect(
    CommitmentRecord,
    Effect.gen(function* () {
      const file = yield* Effect.mapError(path, (cause) => new RecordFailed({ message: printed`record: no file: ${diagnostic(cause)}` }))
      const now = yield* Clock.currentTimeMillis
      return yield* open(file, { readonly: false, now })
    }).pipe(
      Effect.map((each) => make(each.db, each.refusal)),
      Effect.catch((failed) => Effect.succeed(failedStore(failed))),
    ),
  )

/** Every TEXT column of the file's tables, as `<table>.<column>`: what the boundary's column map (record.ts `COLUMNS`) must name. */
export const textColumnsOf = (db: Database): ReadonlyArray<string> =>
  db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .flatMap((table) => db.query<{ name: string; type: string }, []>(`PRAGMA table_info(${table.name})`).all().flatMap((column) => Arr.filter([`${table.name}.${column.name}`], () => column.type === "TEXT")))

/**
 * The record at `path` in an existing folder, opened and migrated with SQLite alone: no backup, no folder made, no
 * wait on another writer. A test's or the simulated host's scratch file (`options.record`), opened where nothing may
 * wait on the platform; the plugin OpenCode loads opens through `layerOrFailed`.
 */
export const layerScratch = (path: string) =>
  Layer.effect(
    CommitmentRecord,
    Effect.try({
      try: () => {
        const db = attached(path, false)
        if (migrate(db) === VERSION) {
          db.run("PRAGMA journal_mode = WAL")
          db.run("PRAGMA synchronous = NORMAL")
        }
        return make(db, Option.none())
      },
      catch: (cause) => new RecordFailed({ message: printed`record: open ${printable(path)}: ${diagnostic(cause)}` }),
    }).pipe(Effect.catch((failed) => Effect.succeed(failedStore(failed)))),
  )

/**
 * The store on a file `open` made and migrated, attached again outside a scope (a restart in the model run: a new
 * connection and store on the same file); `close` ends it.
 */
export const reattached = (path: string) => {
  const db = attached(path, false)
  return { store: make(db, Option.none()), close: () => db.close() }
}


/** The replay law's read: the rows the events fold to from an empty record. */
export const replayed = (events: ReadonlyArray<RecordEvent>): Snapshot => fold(EMPTY, events)

const encodeHappening = Schema.encodeSync(Happening)

/** Per-store replay authenticators are internal, not interchange data. */
const exportedData = (happening: Happening) => {
  const encoded = encodeHappening(happening)
  if (encoded._tag !== "promised") return encoded
  const { filing: _, ...publicFields } = encoded
  return publicFields
}

/** One event as the CLI's `export` writes it: a JSON line with the event table's columns, `data` its fields. */
export const exportLine = (event: StoredEvent): Printable =>
  printableJson({
    seq: event.seq,
    at: event.at,
    run: event.run,
    subject_kind: event.subjectKind,
    subject_id: event.subjectId,
    type: event.happening._tag,
    actor: event.actor.id,
    actor_role: event.actor.role,
    from_state: nullable(event.fromState),
    to_state: nullable(event.toState),
    note: event.note,
    data: exportedData(event.happening),
  })
