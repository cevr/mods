// A run's documents on the host's ledger (Ergo's `orchestrate` binary): a run's plan, a unit's spec, its rounds'
// requests and findings, each a document keyed by (repo, run, unit, name); a verify batch is a verification row with
// its heads and verdict, and each unit's verdict a hand-back row. The names are written once, here: the import of the
// old run folders (import-runs.ts) and the skill take them from this file.

/** A run's plan: a run document (no unit). */
export const PLAN = "plan"

/** A unit's spec: a unit document. */
export const SPEC = "spec"

/** A unit's request of round `round`: the implementor's hand-back document. */
export const requestName = (round: number): string => `request-${round}`

/** A unit's findings of round `round`: the verifier's document on that unit. */
export const findingsName = (round: number): string => `findings-${round}`

/** A verify batch's findings: a run document named for the batch (its verification row's id). */
export const batchFindingsName = (batch: string): string => `findings-${batch}`

/** The skill version a run last saw: a run document whose body is the version. */
export const SKILL_SEEN = "skill-seen"

/** The round a document name of `kind` (`request-<N>`, `findings-<N>`) is of; none for any other name. */
export const roundOf = (name: string, kind: "request" | "findings"): number | undefined => {
  const found = new RegExp(`^${kind}-(\\d+)$`).exec(name)?.[1]
  return found === undefined ? undefined : Number(found)
}
