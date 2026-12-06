// The report, as a pure function: medians per task and condition from the frozen scores and the key, and the
// pre-registered prune rule's verdict on each comparison. It gives no verdict while any replicate is void, not
// audited, not scored, or missing: it names each one instead.
import { Array as Arr, Match, Option, Order, Result } from "effect"
import { voidedBy } from "./audit.ts"
import type { Audit, Key, KeyEntry, Rule } from "./spec.ts"

/** One task and condition's totals, their median and spread. */
export interface Cell {
  readonly task: string
  readonly condition: string
  readonly totals: ReadonlyArray<number>
  readonly median: number
  readonly spread: number
}

/** One comparison's outcome: the larger set kept, dropped, or more replicates asked for (the noise rule). */
export interface Verdict {
  readonly larger: string
  readonly smaller: string
  readonly deltas: ReadonlyArray<{ readonly task: string; readonly delta: number }>
  readonly outcome: "keep" | "drop" | "extend"
}

/** The middle of the sorted totals; the mean of the two middles for an even count. */
export const median = (values: ReadonlyArray<number>): number => {
  const sorted = Arr.sort(values, Order.Number)
  const low = Option.getOrElse(Arr.get(sorted, Math.floor((sorted.length - 1) / 2)), () => 0)
  const high = Option.getOrElse(Arr.get(sorted, Math.ceil((sorted.length - 1) / 2)), () => 0)
  return (low + high) / 2
}

const spreadOf = (values: ReadonlyArray<number>): number => Math.max(...values) - Math.min(...values)

/** What stands in the way of a verdict: every replicate void, not audited, not scored or missing. */
export const blockers = (key: Key, scores: ReadonlyMap<string, number>, audits: ReadonlyMap<string, Audit>, rule: Rule): ReadonlyArray<string> => {
  const tasks = Arr.dedupe(key.entries.map((entry) => entry.task))
  const conditions = Arr.dedupe(rule.comparisons.flatMap((each) => [each.larger, each.smaller]))
  const name = (entry: KeyEntry) => `${entry.task}/${entry.condition}/${entry.replicate}`
  const each = key.entries.flatMap((entry) => [
    ...Arr.filter([`not scored: ${name(entry)}`], () => !scores.has(entry.id)),
    ...Option.match(Option.fromUndefinedOr(audits.get(entry.run)), {
      onNone: () => [`not audited: ${name(entry)}`],
      onSome: (found) => Arr.filter([`void: ${name(entry)} (${voidedBy(found)})`], () => found.void),
    }),
  ])
  const missing = tasks.flatMap((task) =>
    conditions.flatMap((condition) => {
      const count = key.entries.filter((entry) => entry.task === task && entry.condition === condition).length
      return Arr.filter([`missing: ${task}/${condition} has ${count} of ${rule.replicates} replicates`], () => count < rule.replicates)
    }),
  )
  const reached = key.entries.filter((entry) => Option.match(Option.fromUndefinedOr(audits.get(entry.run)), { onNone: () => false, onSome: (found) => found.reasons.length > 0 })).length
  return [...each, ...Arr.filter([`void for reaching past the checkout: ${reached} of ${key.entries.length} replicates`], () => reached > 0), ...missing]
}

/** The cells of every task and condition in the key. */
export const cells = (key: Key, scores: ReadonlyMap<string, number>): ReadonlyArray<Cell> => {
  const pairs = Arr.dedupeWith(
    key.entries.map((entry) => ({ task: entry.task, condition: entry.condition })),
    (a, b) => a.task === b.task && a.condition === b.condition,
  )
  return Arr.sort(
    pairs.map(({ task, condition }) => {
      const totals = Arr.getSomes(key.entries.filter((entry) => entry.task === task && entry.condition === condition).map((entry) => Option.fromUndefinedOr(scores.get(entry.id))))
      return { task, condition, totals, median: median(totals), spread: spreadOf(totals) }
    }),
    Order.combineAll([Order.mapInput(Order.String, (cell: Cell) => cell.task), Order.mapInput(Order.String, (cell: Cell) => cell.condition)]),
  )
}

const cellOf = (all: ReadonlyArray<Cell>, task: string, condition: string): Option.Option<Cell> => Arr.findFirst(all, (cell) => cell.task === task && cell.condition === condition)

/** One comparison under the rule, over every task both sets ran. */
export const judge = (all: ReadonlyArray<Cell>, rule: Rule, larger: string, smaller: string): Verdict => {
  const tasks = Arr.dedupe(all.map((cell) => cell.task))
  const pairs = Arr.getSomes(tasks.map((task) => Option.all([cellOf(all, task, larger), cellOf(all, task, smaller)])))
  const deltas = pairs.map(([big, small]) => ({ task: big.task, delta: big.median - small.median }))
  const noisy = Option.match(Option.fromUndefinedOr(rule.noise), {
    onNone: () => false,
    onSome: (noise) => pairs.some(([big, small]) => big.spread > noise && small.spread > noise),
  })
  const beats = deltas.some((each) => each.delta >= rule.margin)
  const lower = rule.notLower && deltas.some((each) => each.delta < 0)
  const outcome = Match.value({ noisy, kept: beats && !lower }).pipe(
    Match.when({ noisy: true }, () => "extend" as const),
    Match.when({ kept: true }, () => "keep" as const),
    Match.orElse(() => "drop" as const),
  )
  return { larger, smaller, deltas, outcome }
}

/** The report: the cells and a verdict per comparison, or the blockers when there are any. */
export const report = (key: Key, scores: ReadonlyMap<string, number>, audits: ReadonlyMap<string, Audit>, rule: Rule) => {
  const blocked = blockers(key, scores, audits, rule)
  return Match.value(blocked.length).pipe(
    Match.when(0, () => {
      const all = cells(key, scores)
      return Result.succeed({ cells: all, verdicts: rule.comparisons.map((each) => judge(all, rule, each.larger, each.smaller)) })
    }),
    Match.orElse(() => Result.fail(blocked)),
  )
}

const signed = (value: number): string => Match.value(value >= 0).pipe(Match.when(true, () => `+${value}`), Match.orElse(() => `${value}`))

/** The report as lines a person reads. */
export const reportLines = (cellsOf: ReadonlyArray<Cell>, verdicts: ReadonlyArray<Verdict>): ReadonlyArray<string> => [
  "task\tcondition\tmedian\tspread\ttotals",
  ...cellsOf.map((cell) => [cell.task, cell.condition, cell.median, cell.spread, cell.totals.join(" ")].join("\t")),
  "",
  ...verdicts.map((verdict) => `${verdict.larger} against ${verdict.smaller}: ${verdict.outcome} (${verdict.deltas.map((each) => `${each.task} ${signed(each.delta)}`).join(", ")})`),
]
