// One attempt of a merge queue's run (MergeQueue.tla, beside the orchestrate mod): the units' heads merged onto main's
// head, every line run once on that candidate, and main moved to that same head when every line is green. This file holds
// the rules: which lines a run's check owes, and which units a red one blames. model.ts `attempt` takes
// the steps; the queue, its batches and what the ledger says of them are the orchestrate mod's.
import { Array as Arr, Match, Option } from "effect"
import type { Attempt, Fallen, RunUnit } from "./rpc.ts"

/** One line of a run, as these rules read it; process/landing.ts reads it from the check's file by that file's own schema (scripts/merge-run-lines.ts). */
export interface RunLine {
  readonly name: string
  readonly exit: number
  readonly seconds: number
  readonly units: ReadonlyArray<string>
  readonly paths: ReadonlyArray<string>
  readonly log: string
}

const saidOf = (line: RunLine): string =>
  [
    `exit ${line.exit}, ${Math.round(line.seconds)} s`,
    ...Arr.filter([` (${line.units.join(", ")})`], () => line.units.length > 0),
    ...Arr.filter([`; reads ${line.paths.join(", ")}`], () => line.paths.length > 0),
    ...Arr.filter([`; log ${line.log}`], () => line.log !== ""),
  ].join("")

/** The lines as an attempt answers them: each one's name and the words of its record. */
export const ranLines = (lines: ReadonlyArray<RunLine>): Attempt["lines"] => lines.map((line) => ({ name: line.name, said: saidOf(line) }))

/** What a run's lines run: a merge check of the candidate made on `base`, or a repository's full gate; and the units' laws. */
export interface LineRun {
  readonly kind: "merge" | "gate"
  readonly command: string
  readonly base: string
  readonly laws: ReadonlyArray<Law>
}

/** One law's command, with the units whose law it is. */
export interface Law {
  readonly command: string
  readonly units: ReadonlyArray<string>
}

/** A run's step that failed before any line, as the line it is: its name, and no path, so no unit is blamed. */
export const stepLine = (name: string, log = ""): RunLine => ({ name, exit: 1, seconds: 0, units: [], paths: [], log })

/** A unit and the files its lane changed, absolute. */
export interface Changed {
  readonly unit: string
  readonly path: string
  readonly files: ReadonlyArray<string>
}

/** The units that changed `path`, absolute or relative to the repository's root. */
const changersOf = (units: ReadonlyArray<Changed>, path: string): ReadonlyArray<string> =>
  units.flatMap((each) => Arr.filter([each.unit], () => each.files.includes(path) || each.files.includes(`${each.path}/${path}`)))

/**
 * The units one red line is blamed on; none when it blames nobody. Paths all changed by one unit are that unit's. A line
 * that names no path is its own units' (a law's), or nobody's. A path no unit changed, or paths of several units, are
 * nobody's: a guess would send the wrong worker back.
 */
export const blamed = (units: ReadonlyArray<Changed>, line: RunLine): ReadonlyArray<string> => {
  const known = line.units.filter((unit) => units.some((each) => each.unit === unit))
  return Arr.match(line.paths, {
    onEmpty: () => known,
    onNonEmpty: (paths) => {
      const changers = paths.map((path) => changersOf(units, path))
      const all = Arr.dedupe(changers.flat())
      return Arr.filter(all, () => all.length === 1 && changers.every((each) => each.length === 1))
    },
  })
}

/** What a red line tells the worker of a unit it sends back: its exit and the paths it reads. */
export const redDetail = (line: RunLine): string => [`exit ${line.exit}`, ...Arr.filter([line.paths.join(", ")], (paths) => paths !== "")].join(": ")

const fellOn = (unit: string, line: RunLine): Fallen => ({
  unit,
  line: line.name,
  detail: redDetail(line),
  ...Option.match(Option.liftPredicate(line.log, (log) => log !== ""), { onNone: () => ({}), onSome: (log) => ({ log }) }),
})

/**
 * The units that leave the batch after its lines ran, each with its lines. While some line blames a unit, only the
 * blamed ones go: the rest runs again without them, and a line that blamed nobody answers for itself on that head. With
 * none blamed, every unit goes back with every red line: that candidate would be as red again.
 */
export const falloutOf = (units: ReadonlyArray<Changed>, lines: ReadonlyArray<RunLine>): ReadonlyArray<Fallen> => {
  const red = lines.filter((line) => line.exit !== 0)
  const named = red.flatMap((line) => blamed(units, line).map((unit) => fellOn(unit, line)))
  return Match.value(named.length > 0).pipe(
    Match.when(true, () => named),
    Match.orElse(() => red.flatMap((line) => units.map((each) => fellOn(each.unit, line)))),
  )
}

/** Each distinct law of `units` with the units whose law it is: the same command is one line. */
export const lawsOf = (units: ReadonlyArray<RunUnit>): ReadonlyArray<Law> =>
  Arr.dedupe(units.flatMap((each) => Option.toArray(Option.fromUndefinedOr(each.law)))).map((command) => ({ command, units: units.flatMap((each) => Arr.filter([each.unit], () => each.law === command)) }))

const OWN_LINE = { merge: "merge-check", gate: "gate" } as const

/**
 * A check's lines as the run counts them, from what the check answered (none: no whole answer) and its exit. A merge
 * check must answer: without one, with a law left out, or with a red exit no line explains, it did not finish, and says
 * so as a red line of its own. A gate that answers nothing is one line by its exit, and `owed` are the laws it left.
 */
export const answered = (run: LineRun, ran: { readonly code: number; readonly seconds: number; readonly log: string }, found: Option.Option<ReadonlyArray<RunLine>>): { readonly lines: ReadonlyArray<RunLine>; readonly owed: ReadonlyArray<Law> } => {
  const own: RunLine = { name: OWN_LINE[run.kind], exit: ran.code, seconds: ran.seconds, units: [], paths: [], log: ran.log }
  const lines = Option.getOrElse(found, () => [])
  const owed = run.laws.filter((law) => !lines.some((line) => line.name === law.command))
  return Match.value(run.kind).pipe(
    Match.when("gate", () => ({ lines: Option.getOrElse(found, () => [own]), owed })),
    Match.orElse(() => {
      const whole = Option.isSome(found) && owed.length === 0 && (ran.code === 0 || lines.some((line) => line.exit !== 0))
      // A check that ended green and still did not answer whole is red by 1.
      return { lines: [...lines, ...Arr.filter([{ ...own, exit: ran.code || 1 }], () => !whole)], owed: [] }
    }),
  )
}
