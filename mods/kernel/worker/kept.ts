/**
 * The session's bindings as its worker keeps them: in a SQLite file of the session's own, which the worker process
 * reads at a restore and writes at each snapshot, so the server's loop never encodes, writes, reads or parses them.
 *
 * - One row per binding (a name bound twice, as bare imports are, by its occurrence), its value the codec's encoding
 *   as JSON text, with its order, its size and a hash of the text.
 * - A snapshot writes, in one transaction, only the rows whose text changed, deletes the ones gone and moves the
 *   ones whose order changed: a cell that changes nothing writes no binding data. A restore reads one snapshot whole:
 *   a crash mid-write leaves the last one, never a mix of two (KeptBindings.tla `FileNoMix`).
 * - The worker that opens the file takes it over (`owner`): an earlier worker of the session, killed but not yet
 *   gone, writes nothing after that (KeptBindings.tla `NoKeptCellLost`).
 * - The directory is the host's to make (opencode/snapshots.ts); the file, the worker's.
 *
 * @module
 */
import { Database } from "bun:sqlite"
import { Effect, Exit, FileSystem, Option, Random, Schema } from "effect"
import type { KeptReport, SnapshotBinding } from "../frame.ts"

/** The file of `session` under `dir`. */
export const keptFile = (dir: string, session: string): string => `${dir}/${session}.sqlite`

/** Removes the file of `session` under `dir`, with its journal: the session's bindings are gone. */
export const removeKept = (dir: string, session: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = keptFile(dir, session)
    yield* Effect.forEach([file, `${file}-wal`, `${file}-shm`], (each) => fs.remove(each, { force: true }), { discard: true })
  })

/** How many of the largest bindings a report names. */
const LARGEST = 3

/** The file could not be opened, read or written. */
export class KeptFailed extends Schema.TaggedError<KeptFailed>()("KeptFailed", { message: Schema.String }) {}

/** A later worker of the session took the file over: this one writes nothing more. */
export class Superseded extends Schema.TaggedError<Superseded>()("Superseded", {}) {
  override get message() {
    return "another worker of this session took its bindings over"
  }
}

interface Row {
  readonly ord: number
  readonly hash: string
  readonly bytes: number
}

/** One row as SQLite binds and reads it (a type, so it is a record of bindable values). */
type Stored = {
  readonly slot: string
  readonly ord: number
  readonly name: string
  readonly hash: string
  readonly bytes: number
  readonly value: string
}

const jsonText = Schema.fromJsonString(Schema.Json)
const encodeText = Schema.encodeEffect(jsonText)
const decodeText = Schema.decodeEffect(jsonText)

const hashOf = (text: string): string => Bun.hash(text).toString(36)

/** A name's slot: the name, and its occurrence after the first when the name is bound more than once. */
const slotOf = (name: string, occurrence: number): string => {
  if (occurrence === 0) return name
  return `${name}\u0000${occurrence}`
}

/** The name of a slot. */
const nameOf = (slot: string): string => slot.split("\u0000")[0] ?? slot

/** Each binding by its slot, in its order. */
const slotted = (bindings: ReadonlyArray<SnapshotBinding>) => {
  const seen = new Map<string, number>()
  return bindings.map((binding, ord) => {
    const occurrence = Option.getOrElse(Option.fromUndefinedOr(seen.get(binding.name)), () => 0)
    seen.set(binding.name, occurrence + 1)
    return { slot: slotOf(binding.name, occurrence), ord, binding }
  })
}

const failed = (cause: unknown) => new KeptFailed({ message: String(cause) })

export interface Kept {
  /** The bindings the file held when it was opened, in their order; none when no snapshot was written to it yet. */
  readonly held: Option.Option<ReadonlyArray<SnapshotBinding>>
  /** Stores `bindings` as the session's snapshot, writing only what changed; refused past a takeover. */
  readonly write: (bindings: ReadonlyArray<SnapshotBinding>) => Effect.Effect<KeptReport, Superseded | KeptFailed>
}

/** Opens (or makes) the file at `path`, in a directory that exists, and takes it over for this worker. */
export const openKept = Effect.fnUntraced(function* (path: string) {
  const db = yield* Effect.try({ try: () => new Database(path, { create: true, strict: true }), catch: failed })
  const sql = (statement: string) => Effect.try({ try: () => void db.run(statement), catch: failed })
  yield* sql("PRAGMA journal_mode = WAL")
  yield* sql("PRAGMA busy_timeout = 10000")
  yield* sql("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  yield* sql("CREATE TABLE IF NOT EXISTS binding (slot TEXT PRIMARY KEY, ord INTEGER NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, value TEXT NOT NULL)")
  const owner = `${yield* Random.nextInt}-${yield* Random.nextInt}`
  const setMeta = db.query("INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
  const getMeta = (key: string) =>
    Effect.try({ try: () => db.query<{ value: string }, { key: string }>("SELECT value FROM meta WHERE key = $key").all({ key }), catch: failed }).pipe(
      Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), (row) => row.value)),
    )
  const upsert = db.query(
    "INSERT INTO binding (slot, ord, name, hash, bytes, value) VALUES ($slot, $ord, $name, $hash, $bytes, $value) ON CONFLICT(slot) DO UPDATE SET ord = excluded.ord, name = excluded.name, hash = excluded.hash, bytes = excluded.bytes, value = excluded.value",
  )
  const reorder = db.query("UPDATE binding SET ord = $ord WHERE slot = $slot")
  const remove = db.query("DELETE FROM binding WHERE slot = $slot")

  /** `body` in one write transaction: committed when it succeeds, else rolled back. */
  const transaction = <A, E>(body: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      sql("BEGIN IMMEDIATE"),
      () => Effect.tap(body, () => sql("COMMIT")),
      (_, exit) =>
        Exit.match(exit, {
          onSuccess: () => Effect.void,
          onFailure: () => Effect.ignore(sql("ROLLBACK")),
        }),
    )

  /** What the file holds, as this worker last read or wrote it. */
  const rows = new Map<string, Row>()
  // Taken over and read in one transaction: what an earlier worker committed before is read, nothing it writes after.
  const held = yield* transaction(
    Effect.gen(function* () {
      yield* Effect.try({ try: () => void setMeta.run({ key: "owner", value: owner }), catch: failed })
      if (Option.isNone(yield* getMeta("written"))) return Option.none<ReadonlyArray<SnapshotBinding>>()
      const read = yield* Effect.try({ try: () => db.query<Stored, []>("SELECT slot, ord, name, hash, bytes, value FROM binding ORDER BY ord").all(), catch: failed })
      for (const row of read) rows.set(row.slot, { ord: row.ord, hash: row.hash, bytes: row.bytes })
      const bindings = yield* Effect.forEach(read, (row) =>
        decodeText(row.value).pipe(
          Effect.map((value): SnapshotBinding => ({ name: row.name, value })),
          Effect.mapError(failed),
        ),
      )
      return Option.some<ReadonlyArray<SnapshotBinding>>(bindings)
    }),
  )
  /** Whether the file holds a snapshot: one was written to it, by this worker or an earlier one. */
  let marked = Option.isSome(held)

  const report = (written: number): KeptReport => {
    let total = 0
    const sizes: Array<{ name: string; bytes: number }> = []
    for (const [slot, row] of rows) {
      total += row.bytes
      sizes.push({ name: nameOf(slot), bytes: row.bytes })
    }
    sizes.sort((left, right) => right.bytes - left.bytes)
    return { held: total, written, count: rows.size, largest: sizes.filter((each) => each.name !== "").slice(0, LARGEST) }
  }

  const write = (bindings: ReadonlyArray<SnapshotBinding>) =>
    Effect.gen(function* () {
      const next = new Map<string, Row>()
      const changed: Array<Stored> = []
      const moved: Array<{ slot: string; ord: number }> = []
      for (const { slot, ord, binding } of slotted(bindings)) {
        const value = yield* encodeText(binding.value).pipe(Effect.mapError(failed))
        const hash = hashOf(value)
        const before = Option.filter(Option.fromUndefinedOr(rows.get(slot)), (row) => row.hash === hash)
        if (Option.isSome(before)) {
          next.set(slot, { ord, hash, bytes: before.value.bytes })
          if (before.value.ord !== ord) moved.push({ slot, ord })
          continue
        }
        const bytes = Buffer.byteLength(value)
        next.set(slot, { ord, hash, bytes })
        changed.push({ slot, ord, name: binding.name, hash, bytes, value })
      }
      const gone = [...rows.keys()].filter((slot) => !next.has(slot))
      yield* transaction(
        Effect.gen(function* () {
          const current = yield* getMeta("owner")
          if (!Option.contains(current, owner)) return yield* new Superseded()
          yield* Effect.try({
            try: () => {
              for (const row of changed) upsert.run(row)
              for (const row of moved) reorder.run(row)
              for (const slot of gone) remove.run({ slot })
              if (!marked) setMeta.run({ key: "written", value: "1" })
            },
            catch: failed,
          })
        }),
      )
      marked = true
      rows.clear()
      for (const [slot, row] of next) rows.set(slot, row)
      return report(changed.reduce((sum, row) => sum + row.bytes, 0))
    })

  return { held, write } satisfies Kept
})
