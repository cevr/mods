// LV-2b contracts (mods/log-view/SPEC.md, section LV-2b): the log can rebuild every store, whole.
//
// Declares the expected `foldStores` export of `mods/log-view/fold.ts`: the fold of `LogRecord` v1 entries in the
// stores' OWN read shapes (no projection), beside `foldLogRecords`, which stays the v1 projection. While the export is
// absent the tests read today's projection through `storesObserved`, so each reaches its field assertion and fails on
// the fields the records do not carry, never on a missing module.
//
// Also here: the plain-JSON forms the laws compare in, the records of the sessions that still exist (a deleted
// session's log goes with it), and the v1 reader (the LV-2 fold at `V1_READER`, fetched by `git show` into scratch
// and run in its own process) that the widened records must still fold under.
import { Array as Arr, Effect, FileSystem, Option, Order, Path, Predicate, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { UnitRow } from "../orchestrate/ledger-store.ts"
import type * as Rec from "../orchestrate/record.ts"
import type { Sheet } from "../questions/question.ts"
import type { Snapshot as QueueSnapshot } from "../queue/queue.ts"
import type * as World from "../../sim/world.ts"
import * as Fold from "./fold.ts"
import type { LogCollector, Lv2JobEntry } from "./lv2-laws.ts"

/**
 * Expected: what each store's own read returns, folded from the records alone (type-only declaration).
 * - `queues[sessionID]`: `QueueStore.read` (revision, every field of every item, `touched`);
 * - `questions[sessionID]`: `QuestionStore.read` (`next`, every field of every row, `kept`, `rev`);
 * - `commitments[repo]`: `CommitmentRecord.read`;
 * - `units[repo]`: `LedgerStore.units(repo)`, in the store's order;
 * - `jobs[jobID]`: the job's end as the runner read it (plan 7.2; the whole JobRecord is an open question).
 * A session, repository or job the records do not name is absent.
 */
export interface StoresFromLog {
  readonly queues: Readonly<Record<string, QueueSnapshot>>
  readonly questions: Readonly<Record<string, Sheet>>
  readonly commitments: Readonly<Record<string, Rec.Snapshot>>
  readonly units: Readonly<Record<string, ReadonlyArray<UnitRow>>>
  readonly jobs: Readonly<Record<string, Lv2JobEntry>>
}

type FoldStores = (records: ReadonlyArray<Schema.Json>) => StoresFromLog

const FoldStoresSchema = Schema.declare((candidate): candidate is FoldStores => Predicate.isFunction(candidate))
const decodeFoldModule = Schema.decodeUnknownOption(Schema.Struct({ foldStores: FoldStoresSchema }))

/** Whether `mods/log-view/fold.ts` exports `foldStores` yet. */
export const hasFoldStores = (): boolean => Option.isSome(decodeFoldModule(Fold))

const encodeText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** `value` as the plain JSON it stores as: no undefined field, no class. Both sides of every law go through it. */
export const jsonOf = <A>(value: A): Schema.Json => decodeText(encodeText(value))

const sorted = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(sorted)
  return Option.match(decodeFields(value), {
    onNone: () => value,
    onSome: (fields) =>
      Object.fromEntries(
        Arr.sort(Object.entries(fields), Order.mapInput(Order.String, ([key]: readonly [string, Schema.Json]) => key)).map(([key, each]) => [key, sorted(each)]),
      ),
  })
}

/** `value` as bytes: its plain JSON, keys in order. Two reads are byte-equal when these are equal. */
export const bytesOf = <A>(value: A): string => encodeText(sorted(jsonOf(value)))

/** The fields `keys` of a JSON object, those it has; anything else is empty. */
export const fieldsOf = (value: Schema.Json, keys: ReadonlyArray<string>): Readonly<Record<string, Schema.Json>> =>
  Option.match(decodeFields(value), {
    onNone: (): Readonly<Record<string, Schema.Json>> => ({}),
    onSome: (fields) => Object.fromEntries(Object.entries(fields).filter(([key]) => keys.includes(key))),
  })

/** The stores as folded from the records, each in plain JSON; `from` says which fold answered. */
export interface StoresObserved {
  readonly from: "foldStores" | "foldLogRecords"
  readonly queues: Readonly<Record<string, Schema.Json>>
  readonly questions: Readonly<Record<string, Schema.Json>>
  readonly commitments: Readonly<Record<string, Rec.Snapshot>>
  readonly units: Readonly<Record<string, Schema.Json>>
  readonly jobs: Readonly<Record<string, Schema.Json>>
}

const eachJson = <A>(entries: Readonly<Record<string, A>>): Readonly<Record<string, Schema.Json>> =>
  Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, jsonOf(value)]))

/** A status table's rows as far as its text says them: the unit, its phase and its round. */
const unitsOfTable = (table: Fold.RunTable): ReadonlyArray<Schema.Json> =>
  table.table
    .split("\n")
    .slice(2)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const cells = line.split("|").map((cell) => cell.trim())
      return {
        run: table.name,
        id: Option.getOrElse(Arr.get(cells, 1), () => ""),
        phase: Option.getOrElse(Arr.get(cells, 2), () => ""),
        round: Number(Option.getOrElse(Arr.get(cells, 3), () => "0")),
      }
    })

/** Today's v1 projection put into the stores' shapes as far as it goes: what the records carry now, nothing added. */
const projectionObserved = (records: ReadonlyArray<Schema.Json>, repo: string): StoresObserved => {
  const state = Fold.foldLogRecords(records)
  return {
    from: "foldLogRecords",
    queues: eachJson(state.queues),
    questions: eachJson(Object.fromEntries(Object.entries(state.questions).map(([sessionID, sheet]) => [sessionID, { rows: sheet.open }]))),
    commitments: state.commitments,
    units: { [repo]: state.statusTables.flatMap(unitsOfTable) },
    jobs: eachJson(state.jobs),
  }
}

/**
 * The stores folded from `records`: by `foldStores` once `mods/log-view/fold.ts` exports it, else by today's
 * `foldLogRecords` projection (its unit rows filed under `repo`), so a law fails on the fields that are missing.
 */
export const storesObserved = (records: ReadonlyArray<Schema.Json>, repo = "world"): StoresObserved =>
  Option.match(decodeFoldModule(Fold), {
    onNone: () => projectionObserved(records, repo),
    onSome: (mod) => {
      const stores = mod.foldStores(records)
      return {
        from: "foldStores",
        queues: eachJson(stores.queues),
        questions: eachJson(stores.questions),
        commitments: stores.commitments,
        units: eachJson(stores.units),
        jobs: eachJson(stores.jobs),
      }
    },
  })

/** The entry of `key`, or `empty` when the records name none (a store reads a session it does not hold as empty). */
export const entryOf = (entries: Readonly<Record<string, Schema.Json>>, key: string, empty: Schema.Json): Schema.Json =>
  Option.getOrElse(Option.fromUndefinedOr(entries[key]), () => empty)

/** The records in the logs of the sessions `world` still has: a removed session's log, and its records, are gone. */
export const liveRecordsIn = (collector: LogCollector, world: World.World): ReadonlyArray<Schema.Json> => {
  const gone = new Set(
    collector
      .toolEmissions()
      .filter((emission) => !world.sessions.has(emission.sessionID))
      .flatMap((emission) => emission.records),
  )
  return collector.recordsIn(world).filter((record) => !gone.has(record))
}

/** The commit whose LV-2 fold is the v1 reader: mods origin/main when LV-2b was specified. */
export const V1_READER = "a60a3276c53ed0e537950ff5afd24bcfb5832596"

/** The v1 reader's own files; what they import of `mods/orchestrate` and `effect` is the checkout's. */
const V1_FILES: ReadonlyArray<string> = ["lv2-fold.ts", "record.ts"]

const READER = [
  'import { foldLogRecords } from "./log-view/lv2-fold.ts"',
  "const records = await Bun.file(process.argv[2]).json()",
  "const state = foldLogRecords(records)",
  "console.log(JSON.stringify({ queues: state.queues, questions: state.questions, jobs: state.jobs }))",
  "",
].join("\n")

const V1Folded = Schema.Struct({
  queues: Schema.Record(Schema.String, Schema.Json),
  questions: Schema.Record(Schema.String, Schema.Json),
  jobs: Schema.Record(Schema.String, Schema.Json),
})
const decodeV1Folded = Schema.decodeUnknownEffect(Schema.fromJsonString(V1Folded))

const output = Effect.fn("Lv2bLaws.output")(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.string(ChildProcess.make(command, [...args], { cwd, extendEnv: true, forceKillAfter: "5 seconds" }))
})

/**
 * `records` folded by the v1 reader: `mods/log-view/lv2-fold.ts` and `record.ts` as `git show <V1_READER>:<file>` gives
 * them, in a scratch directory, run by their own `bun`. It fails when a record breaks the reader.
 */
export const foldAtV1 = Effect.fn("Lv2bLaws.foldAtV1")(function* (records: ReadonlyArray<Schema.Json>) {
  const files = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const scratch = yield* files.makeTempDirectoryScoped({ prefix: "lv2b-v1-reader-" })
  const root = (yield* output("git", ["rev-parse", "--show-toplevel"], ".")).trim()
  yield* files.makeDirectory(paths.join(scratch, "log-view"), { recursive: true })
  yield* Effect.forEach(
    V1_FILES,
    (name) =>
      Effect.flatMap(output("git", ["show", `${V1_READER}:mods/log-view/${name}`], root), (source) =>
        files.writeFileString(paths.join(scratch, "log-view", name), source),
      ),
    { discard: true, concurrency: 1 },
  )
  yield* files.symlink(paths.join(root, "mods", "orchestrate"), paths.join(scratch, "orchestrate"))
  yield* files.symlink(paths.join(root, "node_modules"), paths.join(scratch, "node_modules"))
  yield* files.writeFileString(paths.join(scratch, "reader.ts"), READER)
  yield* files.writeFileString(paths.join(scratch, "records.json"), encodeText(records))
  const printed = yield* output("bun", ["reader.ts", "records.json"], scratch)
  return yield* decodeV1Folded(printed.trim())
})
