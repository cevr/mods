// A unit's moves as the host's ledger keeps them (ledger-store.ts): what the plugin writes beside each unit log line
// (unit-log.ts) and each verifier's verdict. A move opens its unit once (by its run: the unit dir's parent) and plans
// it at the move's phase and round, the law its spec states with it; a verifier's verdict on a batch is a verify
// receipt per unit at the head the batch file lists, and an accepted one accepts the unit there. A land is the lane
// seen landed (`landedWrites`).
import { Option } from "effect"
import { type LedgerWrite, type Phase, type UnitRow, unitAccept, unitLanded, unitOpen, unitPlan, verifyReceipt } from "./ledger-store.ts"
import { REPOSITORY_RUN } from "./record.ts"
import type { Where } from "./session-reports.ts"
import { batchUnitsOf, findingsRowsOf } from "./tools.ts"
import type { Transition } from "./unit-log.ts"

/** The phase a unit log move is in the ledger: `blocked` is `stuck`; a land (`merged`) is no plan but a landing. */
const PHASE_OF: Readonly<Record<Transition["to"], Option.Option<Phase>>> = {
  implement: Option.some("implement"),
  verify: Option.some("verify"),
  blocked: Option.some("stuck"),
  merged: Option.none(),
}

const trimTrailingSlashes = (path: string): string => {
  let end = path.length
  while (end > 0 && path.charAt(end - 1) === "/") end -= 1
  return path.slice(0, end)
}

const isWs = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v"

const isWordChar = (ch: string): boolean =>
  (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_"

const isAcceptanceLawHeading = (line: string): boolean => {
  const trimmed = line.trim()
  if (!trimmed.startsWith("##")) return false
  let at = 2
  while (at < trimmed.length && isWs(trimmed.charAt(at))) at += 1
  if (at === 2) return false
  const rest = trimmed.slice(at).toLowerCase()
  const label = "acceptance law"
  if (!rest.startsWith(label)) return false
  return !isWordChar(rest.charAt(label.length))
}

const isH1OrH2 = (line: string): boolean => {
  if (!line.startsWith("#")) return false
  let hashes = 1
  if (line.charAt(1) === "#") hashes = 2
  return isWs(line.charAt(hashes))
}

const stripMdExt = (name: string): string => {
  if (name.endsWith(".md")) return name.slice(0, -3)
  return name
}

const lastSegment = (path: string): string => trimTrailingSlashes(path).split("/").at(-1) ?? ""
const parentOf = (path: string): string => trimTrailingSlashes(path).split("/").slice(0, -1).join("/")

/** The run a unit dir is in: its parent's name (`<run dir>/<unit>`). */
export const runOfUnitDir = (unitDir: string): string => lastSegment(parentOf(unitDir))

/** The law a spec states: the first line of its `## Acceptance law` section, when it has one that says something. */
export const lawOf = (spec: string): Option.Option<string> => {
  const lines = spec.split("\n")
  const start = lines.findIndex(isAcceptanceLawHeading)
  if (start < 0) return Option.none()
  const rest = lines.slice(start + 1)
  const end = Option.getOrElse(Option.liftPredicate(rest.findIndex(isH1OrH2), (at) => at >= 0), () => rest.length)
  const body = rest.slice(0, end).flatMap((line) => Option.toArray(Option.liftPredicate(line.trim(), (text) => text !== "")))
  return Option.liftPredicate(body.join(" ").slice(0, 500), (text) => text !== "")
}

/** The writes of a unit log move in `unitDir`: the unit opened, then planned at the move's phase and round. */
export const moveWrites = (where: Where, unitDir: string, transition: Transition, law: Option.Option<string>): ReadonlyArray<LedgerWrite> => {
  const key = { repo: where.repo, run: runOfUnitDir(unitDir), unit: transition.unit }
  return [unitOpen(key, Option.none(), Option.none()), ...Option.toArray(Option.map(PHASE_OF[transition.to], (phase) => unitPlan(key, phase, transition.round, law)))]
}

/** The run a batch file is in: `<run dir>/verify-<slug>/batch-<k>.md` or `<run dir>/batch-<k>.md`. */
export const runOfBatchFile = (batchFile: string): string => {
  const dir = parentOf(batchFile)
  if (lastSegment(dir).startsWith("verify-")) return lastSegment(parentOf(dir))
  return lastSegment(dir)
}

/**
 * The writes of a verifier's verdict on the batch in `batchFile`: for each unit it lists at a head, the verdict its
 * findings row gives it (else `said`, the hand-back's own) as a verify receipt at that head, and an accepted one
 * accepted there. A verdict that is neither accepted nor changes (stuck) is a failing receipt too.
 */
export const verdictWrites = (where: Where, batchFile: string, batchText: string, findingsText: string, said: string): ReadonlyArray<LedgerWrite> => {
  const run = runOfBatchFile(batchFile)
  const batch = stripMdExt(lastSegment(batchFile))
  const rows = findingsRowsOf(findingsText)
  return batchUnitsOf(batchText).flatMap((entry) => {
    const key = { repo: where.repo, run, unit: entry.unit }
    const verdict = Option.getOrElse(Option.map(Option.fromUndefinedOr(rows.find((row) => row.unit === entry.unit)), (row) => row.verdict), () => said)
    const receipt = verifyReceipt(key, { batch, round: entry.round, head: entry.head, verdict })
    if (verdict !== "accepted") return [unitOpen(key, Option.none(), Option.none()), receipt]
    return [unitOpen(key, Option.none(), Option.none()), receipt, unitAccept(key, entry.head)]
  })
}

/** The run a lane's unit is in: its unit dir's run when the run tables name one, else the run the call named, else the repository's. */
export const laneRun = (unitDir: Option.Option<string>, named: Option.Option<string>): string =>
  Option.getOrElse(Option.orElse(Option.map(unitDir, runOfUnitDir), () => named), () => REPOSITORY_RUN)

/** A lane made or answered for a unit: the unit opened with its lane and branch. */
export const laneWrites = (where: Where, run: string, unit: string, lane: { readonly path: string; readonly branch?: string }): ReadonlyArray<LedgerWrite> => [
  unitOpen({ repo: where.repo, run, unit }, Option.some(lane.path), Option.fromUndefinedOr(lane.branch)),
]

/** The latest a unit row's time (`updatedAt`, to the second) can have been, as epoch ms; none when it does not read. */
const latestOf = (time: string): Option.Option<number> => Option.map(Option.liftPredicate(Date.parse(time), Number.isFinite), (ms) => ms + 999)

/** A unit as the dock reads it (decider/dock-record.ts `DockUnit`): landed when the ledger saw it landed. */
export const dockUnitOf = (row: UnitRow) => ({
  unit: row.id,
  run: row.run,
  phase: row.phase,
  round: row.round,
  status: row.status,
  ...Option.match(row.lane, { onNone: () => ({}), onSome: (lane) => ({ lane }) }),
  ...Option.match(row.head, { onNone: () => ({}), onSome: (head) => ({ head }) }),
  ...Option.match(Option.flatMap(Option.liftPredicate(row, (each) => each.status === "landed"), (each) => latestOf(each.updatedAt)), { onNone: () => ({}), onSome: (landedAt) => ({ landedAt }) }),
})

/**
 * A land's writes: each landed lane's units seen landed at the head it merged, `commit` the commit the land pushed. A
 * lane's units are those opened with it, else those named as its folder; a lane no unit has writes nothing.
 */
export const landedWrites = (units: ReadonlyArray<UnitRow>, landed: ReadonlyArray<{ readonly path: string; readonly head: string }>, commit: Option.Option<string>): ReadonlyArray<LedgerWrite> =>
  landed.flatMap((lane) => {
    const byLane = units.filter((unit) => Option.contains(unit.lane, lane.path))
    const ours = Option.getOrElse(Option.liftPredicate(byLane, (found) => found.length > 0), () => units.filter((unit) => unit.id === lastSegment(lane.path)))
    return ours.map((unit) => unitLanded({ repo: unit.repo, run: unit.run, unit: unit.id }, lane.head, commit))
  })
