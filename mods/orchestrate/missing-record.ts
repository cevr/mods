// Why a land refuses a unit with no accepted verdict at its lane's head: which record is missing (the unit, the commit,
// the record) and the call that makes it, read from the unit's verify batches on the ledger. Read only when a land
// refuses; the verdicts a land goes by are RunDocs `verdictAt`'s.
import { Array as Arr, Effect, Match, Option } from "effect"
import type { UnitRow } from "./ledger-store.ts"
import { batchFindingsName, unrecordedName } from "./run-docs.ts"
import { type BatchSeen, RunDocs } from "./service.ts"
import { candidateOf, headMatches, type LandUnit, laneCallOf, type Unverified, type UnitDocs, verifyUnitsCallOf } from "./tools.ts"
import { BatchVerdict, batchVerdictOf, handBackOf, runHolding } from "./unit-moves.ts"

/** What the ledger holds of a refused unit: its batches, the run it is in, its own newest findings, and its verifier's unrecorded answer. */
export interface Held {
  readonly run: Option.Option<string>
  readonly batches: ReadonlyArray<BatchSeen>
  readonly findings: UnitDocs["findings"]
  /** The last answer of a batch's verifier that gave it no verdict, by batch id. */
  readonly unrecorded: ReadonlyMap<string, string>
}

const nameOf = (unit: LandUnit): string =>
  Match.value(unit).pipe(
    Match.when(Match.string, (name) => name),
    Match.orElse(({ unit: name }) => name),
  )

/** Whether `batch` verified `unit` at `head`: its lane's head then, or the batch's candidate. */
const covers = (batch: BatchSeen, unit: string, head: string): boolean =>
  batch.heads.some((each) => each.unit === unit && headMatches(each.head, head)) || Option.exists(candidateOf(batch.text), (candidate) => headMatches(candidate.head, head))

const accepted = (batch: BatchSeen): boolean => Option.contains(batch.verdict, "accepted")

/** Where a batch's findings are: the path its verifier's verdict line names, else the ledger's document. */
const findingsOf = (batch: BatchSeen): string => {
  const document = `document ${batchFindingsName(batch.id)} of run ${batch.run}`
  const file = Option.flatMap(batch.findings, (body) => Option.fromUndefinedOr(handBackOf("verifier", body)?.file))
  return Option.match(Option.filter(file, (path) => path !== batchFindingsName(batch.id)), { onNone: () => document, onSome: (path) => `${path} (${document})` })
}

/** The one line that names `unit`'s missing record and what makes it. */
export const missingRecordOf = ({ unit: asked, head }: Unverified, held: Held): string => {
  const unit = nameOf(asked)
  const verify = verifyUnitsCallOf([asked])
  if (Option.isNone(head)) return `- ${unit}: its workspace's head did not read, so no verdict can be matched to it.`
  const at = `- ${unit} at ${head.value}:`
  const newest = held.batches.toSorted((a, b) => b.at - a.at)
  const here = newest.filter((batch) => covers(batch, unit, head.value))
  const sentBack = (batch: BatchSeen) =>
    `${at} batch ${batch.id} handed back issues; its findings: ${findingsOf(batch)}. That verdict stands at this commit: a pass needs a new one with the fixes, then ${verify}.`
  const last = Arr.head(here)
  if (Option.isSome(last) && Option.isNone(last.value.verdict)) {
    const why = Option.match(Option.fromUndefinedOr(held.unrecorded.get(last.value.id)), {
      onNone: () => "its verifier has not handed back",
      onSome: (words) =>
        BatchVerdict.$match(batchVerdictOf(last.value.id, last.value.text, words), {
          Given: () => "its verifier's hand-back was not written",
          Missing: ({ what }) => `its verifier's hand-back is not recorded: ${what}`,
        }),
    })
    return `${at} the missing record is the verdict of batch ${last.value.id}: ${why}. ${verify} answers its verifier's call; to correct a hand-back, continue that verifier.`
  }
  if (Option.isSome(last) && !accepted(last.value)) return sentBack(last.value)
  if (Option.isSome(last)) {
    // Accepted here and still refused: a later verdict on the unit took it back.
    const later = Arr.findFirst(newest, (batch) => Option.isSome(batch.verdict) && !accepted(batch) && batch.at >= last.value.at)
    if (Option.isSome(later)) return sentBack(later.value)
    const own = Option.match(held.findings, { onNone: () => "a later verdict on it", onSome: (findings) => `its later document ${findings.name}` })
    return `${at} batch ${last.value.id} passed it, and ${own} sent it back. It needs a new commit with the fixes, then ${verify}.`
  }
  const before = Option.match(Arr.findFirst(newest, accepted), {
    onNone: () => "",
    onSome: (batch) => ` (batch ${batch.id} passed it at ${Option.getOrElse(Option.map(Arr.findFirst(batch.heads, (each) => each.unit === unit), (each) => each.head), () => "another commit")})`,
  })
  const laned = Option.match(held.run, { onNone: () => `no run on the ledger holds it, so first ${laneCallOf(unit)}, then`, onSome: () => "it is made by" })
  return `${at} the missing record is a verify batch's pass at this commit${before}; ${laned} ${verify} and the hand-back of the verifier it answers.`
}

/** The refusal of a land of units with no accepted verdict: each one's missing record, read from the ledger now. */
export const unverifiedRefusal = Effect.fn("Orchestrate.unverifiedRefusal")(function* (units: ReadonlyArray<Unverified>, rows: ReadonlyArray<UnitRow>) {
  const docs = yield* RunDocs
  const lines = yield* Effect.forEach(
    units,
    (each) =>
      Effect.gen(function* () {
        const unit = nameOf(each.unit)
        const run = runHolding(rows, unit)
        const batches = yield* docs.batchesOf(unit)
        const undecided = batches.filter((batch) => Option.isNone(batch.verdict))
        const said = yield* Effect.forEach(undecided, (batch) =>
          Effect.map(docs.get({ run: batch.run, unit: Option.none(), name: unrecordedName(batch.id) }), Option.map((words) => [batch.id, words] as const)),
        )
        const own = yield* Option.match(run, { onNone: () => Effect.succeedNone, onSome: (name) => Effect.map(docs.unit(name, unit), (found) => found.findings) })
        return missingRecordOf(each, { run, batches, findings: own, unrecorded: new Map(Arr.getSomes(said)) })
      }),
    { concurrency: 4 },
  )
  return [`orchestrate: cannot land ${units.map((each) => nameOf(each.unit)).join(", ")}: no accepted verdict at the current lane head.`, ...lines].join("\n")
})
