// The names of a run's documents on the host's ledger (ledger/run-docs.ts keeps them): a run's plan, a unit's spec,
// its rounds' requests and findings, a verify batch's findings and the skill version the run last saw. They are written
// once, here: the plugin, the import of the old run folders and the skill take them from this file.
import { Option } from "effect"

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

/** A verifier's last answer on a batch that gave it no verdict: a run document, read by a refused land to say what it lacks. */
export const unrecordedName = (batch: string): string => `unrecorded-${batch}`

/** The skill version a run last saw: a run document whose body is the version. */
export const SKILL_SEEN = "skill-seen"

/** The round a document name of `kind` (`request-<N>`, `findings-<N>`) is of; none for any other name. */
export const roundOf = (name: string, kind: "request" | "findings"): Option.Option<number> =>
  Option.map(Option.fromNullishOr(new RegExp(`^${kind}-(\\d+)$`).exec(name)), (found) => Number(found[1]))
