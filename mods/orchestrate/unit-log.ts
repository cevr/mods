// A unit's moves, as the plugin writes them to the host's ledger (unit-moves.ts): a role's start, read from its call's
// description (`<role> <unit> r<N>`, described.ts), and its hand-back, read from the first line of its last answer
// (`<role> <unit> r<N>: <verdict> <document>`, protocol.md, Ending a step). The moves are the skill's one machine:
//
//   implementor starts                 → implement  r<N>   its spec, or the last round's findings
//   implementor ready / done / verify  → verify     r<N>   (awaits candidate verify)
//   implementor blocked                → blocked    r<N>
//   verifier changes (per unit)        → implement  r<N+1> (moved by model.ts from the batch's findings)
//   verifier accepted                  → stays in verify   (its batch on the ledger records the accepted head)
//
// The run a unit is in is the one the ledger holds it in (model.ts); a unit the ledger holds in no run moves nowhere.
import { Option } from "effect"
import { described, type Step } from "./described.ts"
import { stepOf } from "./step.ts"
import { findingsName, SPEC } from "./ledger/run-docs.ts"

/** Legacy run folders that still say `ready` are read as `verify` without rewriting stored files. */
export const normalizeState = (state: string): string => {
  if (state === "ready") return "verify"
  return state
}

/** One move of a unit, as log.ts takes it: the state it moves to, the round, and the note (its cause first). */
export interface Transition {
  readonly unit: string
  readonly to: "implement" | "verify" | "blocked"
  readonly round: number
  readonly note: string
}

/** The state a role's start moves its unit to; a verifier's moves none. */
const STARTS: Readonly<Record<Step, Transition["to"] | undefined>> = { implementor: "implement", verifier: undefined }

/** A unit slug as the skill writes it: one lowercase word. */
const UNIT = /^[a-z0-9][a-z0-9._-]*$/
const ROUND = /^r(\d+)$/i

/** The cause a start's move names: the document the role starts from. */
const startCause = (round: number) => (round > 1 ? findingsName(round - 1) : SPEC)

/**
 * The move a role's start makes, from its call's description; none for an
 * agent that is not a step, a verifier, a description that names no step or
 * another role, or one that names no round.
 */
export const startOf = (agent: string, description: string | undefined): Transition | undefined => {
  const role = stepOf(agent, Option.fromUndefinedOr(description))
  if (Option.isNone(role)) return undefined
  const to = STARTS[role.value]
  const step = described(description)
  if (to === undefined || step === undefined || step.role !== role.value) return undefined
  const [unit, ...rest] = step.rest.split(" ")
  const round = rest.map((word) => ROUND.exec(word)?.[1]).find((n) => n !== undefined)
  if (unit === undefined || !UNIT.test(unit) || ROUND.test(unit) || round === undefined) return undefined
  return { unit, to, round: Number(round), note: startCause(Number(round)) }
}

/** The hand-back line: `<role> <unit> r<N>: <verdict> <document>`, maybe in backticks or bold. */
const HAND_BACK = /^[`*\s]*(implementor|verifier) ([a-z0-9][a-z0-9._-]*) r(\d+):\s*(ready|done|verify|blocked|pass|issues|accepted|changes|stuck)\b[`*]*\s*([^\s`*]*)/i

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
  readonly document: string | undefined
}

/**
 * The hand-back a role's last answer opens with, read only for the role it
 * names being the agent's own; none for any other answer. A verifier's
 * hand-back moves nothing.
 */
export const handBackOf = (agent: string, text: string | undefined): HandBack | undefined => {
  const first = (text ?? "").split("\n").find((line) => line.trim() !== "") ?? ""
  const match = HAND_BACK.exec(first)
  if (match === null) return undefined
  const [, role, unit, n, said, path] = match
  if (role === undefined || unit === undefined || n === undefined || said === undefined) return undefined
  // An agy worker runs as the step its line names; any other agent only as its own.
  const named = Option.filter(stepOf(agent, Option.some(`${role.toLowerCase()} ${unit} r${n}`)), (step) => role.toLowerCase() === step)
  return Option.getOrUndefined(
    Option.map(named, (step): HandBack => {
      const verdict = VERDICT_OF[said.toLowerCase()] ?? said.toLowerCase()
      const round = Number(n)
      const document = path === undefined || path === "" ? undefined : path
      const name = document?.split("/").pop()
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
      return { role: step, unit, round, verdict, transition, document }
    }),
  )
}
