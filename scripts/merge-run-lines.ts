// The files a merge queue's run (mods/orchestrate/MergeQueue.tla) and its check (`gate.ts --merge <base>`) hand each
// other. The runner names both in the check's environment, beside RIFT_LAND_BASE:
// - RIFT_LAND_LINES, read here: the units' laws (`RunLines`). Absent: no unit's law is run.
// - RIFT_LAND_RESULT, written here: every line the check ran, with its exit (`RunResult`). It is written whole, green
//   or red, and one an earlier run left is removed first: a file that is missing or does not decode says the run did
//   not finish, never that it was green.
// These schemas are the one definition of both files. What the check prints is for people; no code reads it.
import { Array as Arr, Data, Effect, FileSystem, Option, Path, Schema } from "effect"
import type { LegSpec } from "./merge-check.ts"

/** The variable that names the file of the units' laws. */
export const LINES_ENV = "RIFT_LAND_LINES"
/** The variable that names the file the check writes its lines to. */
export const RESULT_ENV = "RIFT_LAND_RESULT"

/** A unit's own law: the command its request names. */
export const UnitLaw = Schema.Struct({ unit: Schema.String, command: Schema.String })
export type UnitLaw = typeof UnitLaw.Type

/** What the runner gives the check. */
export const RunLines = Schema.Struct({ laws: Schema.Array(UnitLaw) })
export type RunLines = typeof RunLines.Type

/** One line of a run. */
export const RunLine = Schema.Struct({
  /** A leg's name, or a law's command. */
  name: Schema.String,
  exit: Schema.Int,
  seconds: Schema.Finite,
  /** The units whose law the line is; none for a leg of the check. */
  units: Schema.Array(Schema.String),
  /** A red line's changed paths, those it reads; none when it is green or none can be named. */
  paths: Schema.Array(Schema.String),
  /** The file of its output. */
  log: Schema.String,
})
export type RunLine = typeof RunLine.Type

/** What the check gives the runner: the commit it ran on and each line once. */
export const RunResult = Schema.Struct({ head: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)), lines: Schema.Array(RunLine) })
export type RunResult = typeof RunResult.Type

const LinesJson = Schema.fromJsonString(RunLines)
const ResultJson = Schema.fromJsonString(RunResult)
export const encodeRunLines = Schema.encodeSync(LinesJson)
export const decodeRunLines = Schema.decodeUnknownOption(LinesJson)
export const encodeRunResult = Schema.encodeSync(ResultJson)
export const decodeRunResult = Schema.decodeUnknownOption(ResultJson)

/** The runner named a file of laws that cannot be read: the check runs nothing, since it could not say what it left out. */
export class LawsUnread extends Data.TaggedError("LawsUnread")<{ readonly file: string }> {}

/** The laws of the file `file` names; none when the runner names no file. */
export const unitLaws = (file: Option.Option<string>) =>
  Option.match(file, {
    onNone: () => Effect.succeed<ReadonlyArray<UnitLaw>>([]),
    onSome: (named) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(named)).pipe(
        Effect.flatMap((text) => Effect.fromOption(decodeRunLines(text))),
        Effect.map((read) => read.laws),
        Effect.mapError(() => new LawsUnread({ file: named })),
      ),
  })

/** The laws as legs, each command once with every unit that names it. They run on the built pair, so after `needs`. */
export const lawLegs = (laws: ReadonlyArray<UnitLaw>, needs: Option.Option<string>): ReadonlyArray<LegSpec> => {
  const commands = Arr.dedupe(laws.map((law) => law.command.trim()))
  return commands.map((command) => {
    const units = Arr.dedupe(laws.flatMap((law) => Arr.filter([law.unit], () => law.command.trim() === command)))
    return { name: command, argv: ["/bin/sh", "-c", command], note: `the law of ${units.join(", ")}`, units, ...Option.match(needs, { onNone: () => ({}), onSome: (leg) => ({ needs: leg }) }) }
  })
}

/** A line as a run ended it, with what it printed. */
export interface Ran extends Omit<RunLine, "log"> {
  readonly output: string
}

/** What the check prints of its lines: each one's exit, then each red one's changed paths. */
export const printedLines = (ran: ReadonlyArray<Ran>): ReadonlyArray<string> => [
  ...ran.map((line) => `line ${line.name}: exit ${line.exit}`),
  ...ran.flatMap((line) => Arr.filter([`red ${[line.name, ...Arr.filter([line.paths.join(", ")], (some) => some !== "")].join(": ")}`], () => line.exit !== 0)),
]

/** The folder of the logs beside a result file. */
export const logsOf = (result: string) => `${result}.logs`

/** Removes the result and the logs an earlier run left at `result`. */
export const clearResult = Effect.fn("MergeRun.clearResult")(function* (result: string) {
  const fs = yield* FileSystem.FileSystem
  yield* Effect.forEach([result, logsOf(result)], (each) => fs.remove(each, { recursive: true, force: true }), { discard: true })
})

/** Writes each line's log, then the result: whole to a temporary file, then renamed into place. */
export const writeResult = Effect.fn("MergeRun.writeResult")(function* (result: string, head: string, ran: ReadonlyArray<Ran>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const logs = logsOf(result)
  yield* fs.makeDirectory(logs, { recursive: true })
  const lines = yield* Effect.forEach(ran, ({ output, ...line }, at) => {
    const log = path.join(logs, `${String(at + 1).padStart(2, "0")}-${line.name.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 60)}.log`)
    return Effect.as(fs.writeFileString(log, output), { ...line, log })
  })
  const temporary = `${result}.tmp`
  yield* fs.writeFileString(temporary, `${encodeRunResult({ head, lines })}\n`)
  yield* fs.rename(temporary, result)
})
