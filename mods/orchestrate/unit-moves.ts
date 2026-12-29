// A unit's moves: read from a role's start and hand-back, and written as the host's ledger keeps them (ledger-store.ts):
// what the plugin writes for each move and each verifier's verdict. A move opens its unit once (in its run, as the ledger
// holds it) and plans it at the move's phase and round, the law its spec states with it; a verifier's verdict on a
// batch is a verify receipt per unit at the head the batch's brief lists, and an accepted one accepts the unit there. A
// land is the lane seen landed (`landedWrites`).
import type { DockStep } from "@dotfiles/decider/dock-record"
import { Array as Arr, Data, Option, Order } from "effect"
import { type LedgerWrite, type Phase, type PlanStep, type SessionRow, type UnitRow, unitAccept, unitLanded, unitOpen, unitPlan, verifyReceipt } from "./ledger-store.ts"
import { REPOSITORY_RUN } from "./record.ts"
import type { Where } from "./session-reports.ts"
import { batchUnitsOf, candidateOf } from "./tools.ts"
import { AGY, isStep, type Step } from "./described.ts"
import type { UnitStep } from "./step.ts"
import { findingsName, SPEC } from "./run-docs.ts"

// ── The moves a role's start and hand-back make ──
//
//   implementor starts                 → implement  r<N>   its spec, or the last round's findings
//   implementor ready / done / verify  → verify     r<N>   (awaits candidate verify)
//   implementor blocked                → blocked    r<N>
//   verifier changes (per unit)        → implement  r<N+1> (moved by model.ts from the batch's findings)
//   verifier accepted                  → stays in verify   (its batch on the ledger records the accepted head)
//
// A start moves its unit in the run its step names, a hand-back in the run the ledger holds it in (model.ts); a unit
// the ledger does not hold there moves nowhere.

/** One move of a unit: the state it moves to, the round, and the note (its cause first). */
export interface Transition {
  readonly unit: string
  readonly to: "implement" | "verify" | "blocked"
  readonly round: number
  readonly note: string
}

/** The state a role's start moves its unit to; a verifier's moves none. */
const STARTS: Readonly<Record<Step, Transition["to"] | undefined>> = { implementor: "implement", verifier: undefined }

/** The cause a start's move names: the document the role starts from. */
const startCause = (round: number) => (round > 1 ? findingsName(round - 1) : SPEC)

/** The move a start makes, from its step; none for a verifier's. */
export const startOf = ({ role, unit, round }: UnitStep): Option.Option<Transition> =>
  Option.map(Option.fromUndefinedOr(STARTS[role]), (to) => ({ unit, to, round, note: startCause(round) }))

/** A stat block's line without its markdown emphasis: `**Head: <sha>**` and `Head: ` with the sha in backticks are one field. */
const plainLine = (line: string): string => line.replace(/[`*]/g, "").trim()

/** The hand-back line, plain: `<role> <unit> r<N>: <verdict> <document>`, and what stands after. */
const HAND_BACK = /^(implementor|verifier) ([a-z0-9][a-z0-9._-]*) r(\d+):\s*(ready|done|verify|blocked|pass|issues|accepted|changes|stuck)\b(.*)$/i

/** What may stand after a verifier's verdict: its findings' path, and a remark in brackets. Anything else is a sentence, not the field. */
const AFTER_VERDICT = /^(?:\s+[^\s()]*[/.-][^\s()]*)?(?:\s+\([^()]*\))?$/

/** A stat block's head field, plain: `Head: ` and one full commit, nothing after. */
const HEAD_FIELD = /^Head: ([0-9a-f]{40})$/

/** The skill's verifier words as the record's verdicts: `pass` is `accepted`, `issues` is `changes`. */
const VERDICT_OF: Readonly<Record<string, string>> = Object.freeze({ pass: "accepted", issues: "changes" })

/** Implementor completion words that move the unit to `verify` (`ready` accepted during rollout). */
const IMPLEMENTOR_DONE: ReadonlySet<string> = new Set(["ready", "done", "verify"])

/** A role's hand-back: the unit (a verifier's batch) and verdict it names, its move, and the document it names (as written). */
export interface HandBack {
  /** The step whose hand-back it is: the agent's, or for an agy worker the one its line names. */
  readonly role: Step
  readonly unit: string
  /** The round its line names. */
  readonly round: number
  readonly verdict: string
  readonly transition: Transition | undefined
  readonly file: string | undefined
}

/** The hand-back line `line` is, when it is one; a verifier's only when nothing but its findings follow the verdict. */
const lineOf = (line: string): Option.Option<RegExpExecArray> =>
  Option.filter(Option.fromNullishOr(HAND_BACK.exec(plainLine(line))), ([, role = "", , , , after = ""]) => role.toLowerCase() !== "verifier" || AFTER_VERDICT.test(after))

/**
 * The hand-back a role's last answer holds: the last of its lines that is a
 * hand-back line (progress lines, a code fence or a digest may stand around
 * it), read only for the role it names being the agent's own; none for any
 * other answer. A verifier's hand-back moves nothing.
 */
export const handBackOf = (agent: string, text: string | undefined): HandBack | undefined => {
  const match = Arr.last(Arr.getSomes((text ?? "").split("\n").map(lineOf)))
  if (Option.isNone(match)) return undefined
  const [, role, unit, n, said, after = ""] = match.value
  if (role === undefined || unit === undefined || n === undefined || said === undefined) return undefined
  const path = /^[^\s(]*/.exec(after.trim())?.[0]
  // An agy worker runs as the step its line names; any other agent only as its own.
  const named = Option.filter(Option.liftPredicate(role.toLowerCase(), isStep), (step) => agent === AGY || agent === step)
  return Option.getOrUndefined(
    Option.map(named, (step): HandBack => {
      const verdict = VERDICT_OF[said.toLowerCase()] ?? said.toLowerCase()
      const round = Number(n)
      const file = path === undefined || path === "" ? undefined : path
      const name = file?.split("/").pop()
      const note = name === undefined ? verdict : `${name} ${verdict}`
      const move = (to: Transition["to"], at = round): Transition => ({ unit, to, round: at, note })
      const transition =
        step === "verifier"
          ? undefined
          : verdict === "blocked"
            ? move("blocked")
            : step === "implementor" && IMPLEMENTOR_DONE.has(verdict)
              ? move("verify")
              : undefined
      return { role: step, unit, round, verdict, transition, file }
    }),
  )
}

/** A batch's verdict as its verifier's hand-back gives it, or what the hand-back lacks for one: never guessed from its other words. */
export type BatchVerdict = Data.TaggedEnum<{
  Given: { readonly round: number; readonly verdict: string }
  Missing: { readonly what: string }
}>
export const BatchVerdict = Data.taggedEnum<BatchVerdict>()

/**
 * The verdict `words`, a verifier's last answer, give the batch `id` whose brief is `brief`: the stat block's verdict
 * line, naming that batch, with its `Head:` line at the batch's candidate commit. `blocked` is no verdict: another run
 * of the verifier may still give one.
 */
export const batchVerdictOf = (id: string, brief: string, words: string): BatchVerdict => {
  const missing = (what: string) => BatchVerdict.Missing({ what })
  const said = Option.fromUndefinedOr(handBackOf("verifier", words))
  if (Option.isNone(said)) return missing(`no line reads \`verifier ${id} r<N>: <pass or issues> <findings>\``)
  if (said.value.unit !== id) return missing(`its verdict line names ${said.value.unit}, not ${id}`)
  if (said.value.verdict === "blocked") return missing("it handed back blocked, which is no verdict")
  const candidate = candidateOf(brief)
  if (Option.isNone(candidate)) return missing("the batch's brief names no candidate commit")
  const wanted = candidate.value.head
  const lines = words.split("\n")
  const from = lines.findLastIndex((line) => Option.isSome(lineOf(line)))
  const field = Arr.findFirst(lines.slice(from + 1).map(plainLine), (line) => /^Head:/i.test(line))
  if (Option.isNone(field)) return missing(`no \`Head: ${wanted}\` line follows its verdict line`)
  const head = Option.fromNullishOr(HEAD_FIELD.exec(field.value)?.[1])
  if (Option.isNone(head)) return missing(`its \`Head:\` line is not one full commit (a pair of commits names no batch's candidate): it must read \`Head: ${wanted}\``)
  if (head.value !== wanted) return missing(`its \`Head:\` line names ${head.value}, not the candidate ${wanted}`)
  return BatchVerdict.Given({ round: said.value.round, verdict: said.value.verdict })
}

// ── The writes ──

/** The phase a move is in the ledger: `blocked` is `stuck`. */
const PHASE_OF: Readonly<Record<Transition["to"], Phase>> = {
  implement: "implement",
  verify: "verify",
  blocked: "stuck",
}

const lastSegment = (path: string): string => path.replace(/\/+$/, "").split("/").at(-1) ?? ""

/** The law a spec states: the first line of its `## Acceptance law` section, when it has one that says something. */
export const lawOf = (spec: string): Option.Option<string> => {
  const lines = spec.split("\n")
  const start = lines.findIndex((line) => /^##\s+acceptance law\b/i.test(line.trim()))
  if (start < 0) return Option.none()
  const rest = lines.slice(start + 1)
  const end = Option.getOrElse(Option.liftPredicate(rest.findIndex((line) => /^#{1,2}\s/.test(line)), (at) => at >= 0), () => rest.length)
  const body = rest.slice(0, end).flatMap((line) => Option.toArray(Option.liftPredicate(line.trim(), (text) => text !== "")))
  return Option.liftPredicate(body.join(" ").slice(0, 500), (text) => text !== "")
}

/**
 * The writes of a move of a unit in `run`, its recorded plans `history` read as the move is decided: the unit opened,
 * then planned at the move's phase and round as the plan after `history` (its step the count of them). A move into the
 * phase and round the unit's last plan set is that plan again (a retried or replayed move) and plans nothing; a move
 * back into one an earlier plan set, after another, is a step of its own.
 */
export const moveWrites = (where: Where, run: string, transition: Transition, law: Option.Option<string>, history: ReadonlyArray<PlanStep>): ReadonlyArray<LedgerWrite> => {
  const key = { repo: where.repo, run, unit: transition.unit }
  const phase = PHASE_OF[transition.to]
  const again = Option.exists(Arr.last(history), (last) => Option.contains(last.phase, phase) && Option.contains(last.round, transition.round))
  const plan = Option.liftPredicate(unitPlan(key, phase, transition.round, law, Option.some(history.length)), () => !again)
  return [unitOpen(key, Option.none(), Option.none()), ...Option.toArray(plan)]
}

/**
 * The writes of a verifier's verdict on batch `batch` of `run`: for each unit its brief lists at a head, the
 * hand-back's verdict as a verify receipt at that head, in the unit's own run, and an accepted one accepted there. No
 * word of the findings changes it. A verdict that is neither accepted nor changes (stuck) is a failing receipt too.
 */
export const verdictWrites = (where: Where, run: string, batch: string, batchText: string, verdict: string): ReadonlyArray<LedgerWrite> =>
  batchUnitsOf(batchText).flatMap((entry) => {
    const key = { repo: where.repo, run: Option.getOrElse(entry.run, () => run), unit: entry.unit }
    const receipt = verifyReceipt(key, { batch, round: entry.round, head: entry.head, verdict })
    if (verdict !== "accepted") return [unitOpen(key, Option.none(), Option.none()), receipt]
    return [unitOpen(key, Option.none(), Option.none()), receipt, unitAccept(key, entry.head)]
  })

/** Whether the ledger holds `unit` in `run`. */
export const holds = (rows: ReadonlyArray<UnitRow>, run: string, unit: string): boolean => rows.some((row) => row.id === unit && row.run === run)

/** The run `unit` is open in, when `run` does not hold it: a step that names `run` would move nothing. */
export const openElsewhere = (rows: ReadonlyArray<UnitRow>, run: string, unit: string): Option.Option<string> => {
  if (holds(rows, run, unit)) return Option.none()
  return runHolding(rows.filter((row) => row.status === "open"), unit)
}

/** The run the ledger holds `unit` in: its open row's (the newest open), else its newest row's; none when it holds no row of it. */
export const runHolding = (rows: ReadonlyArray<UnitRow>, unit: string): Option.Option<string> => {
  const ours = rows.filter((row) => row.id === unit).toSorted(Order.flip(Order.mapInput(Order.String, (row: UnitRow) => row.updatedAt)))
  return Option.map(Option.orElse(Arr.findFirst(ours, (row) => row.status === "open"), () => Arr.head(ours)), (row) => row.run)
}

/** The run a lane's unit is in: the run the run tables put it in, else the run the call named, else the repository's. */
export const laneRun = (tabled: Option.Option<string>, named: Option.Option<string>): string => Option.getOrElse(Option.orElse(tabled, () => named), () => REPOSITORY_RUN)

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

/** The step a session's row holds, as the dock reads it (decider/dock-record.ts `DockStep`); none for one that runs none. */
export const dockStepOf = (row: SessionRow): Option.Option<DockStep> =>
  Option.map(Option.all({ role: row.role, unit: row.unit, round: row.round }), (step) => ({ child: row.id, ...step }))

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
