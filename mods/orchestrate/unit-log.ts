// A unit's transitions, as the plugin writes them to the unit's log.md
// (the orchestrate skill's log.ts, `--current`): a role's start, read from its
// call's description (`<role> <unit> r<N>`, described.ts), and its hand-back,
// read from the first line of its last answer (`<role> <unit> r<N>: <verdict>
// <path>`, protocol.md, Ending a step). The moves are the skill's one machine
// (log.ts STATES):
//
//   implementor starts                 → implement  r<N>   spec.md, or the last round's findings
//   implementor ready / done / verify  → verify     r<N>   (awaits candidate verify)
//   implementor blocked                → blocked    r<N>
//   verifier changes (per unit)        → implement  r<N+1> (logged by model.ts from findings)
//   verifier accepted                  → stays in verify   (verdict file records accepted head)
//   land pushed                        → merged     r<N>   <pushed commit>
//
// Where the unit dir is comes from the paths the prompt or the hand-back
// names (`<unit dir>/spec.md`, `<unit dir>/round-1-request.md`): the prefix up
// to the segment that is the unit's name. The store also looks under the
// session's checkout (service.ts UnitLogs). Only a unit dir counts (it holds
// spec.md or log.md, or its run dir holds plan.md), so a Rift that shares the
// unit's name gets no log.md; when none is found, nothing is written.
import { Option } from "effect"
import { described, type Step } from "./described.ts"
import { stepOf } from "./step.ts"

/** Legacy run folders that still say `ready` are read as `verify` without rewriting stored files. */
export const normalizeState = (state: string): string => {
  if (state === "ready") return "verify"
  return state
}

/** One move of a unit, as log.ts takes it: the state it moves to, the round, and the note (its cause first). */
export interface Transition {
  readonly unit: string
  /** `merged` is the land's move (its note the pushed commit first); a role's start and hand-back move to the others. */
  readonly to: "implement" | "verify" | "blocked" | "merged"
  readonly round: number
  readonly note: string
}

/** The state a role's start moves its unit to; a verifier's moves none. */
const STARTS: Readonly<Record<Step, Transition["to"] | undefined>> = { implementor: "implement", verifier: undefined }

/** A unit slug as the skill writes it: one lowercase word. */
const UNIT = /^[a-z0-9][a-z0-9._-]*$/
const ROUND = /^r(\d+)$/i

/** The cause a start's line names: the file the role starts from. */
const startCause = (round: number) => (round > 1 ? `round-${round - 1}-findings.md` : "spec.md")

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

const HAND_BACK_VERDICTS = ["ready", "done", "verify", "blocked", "pass", "issues", "accepted", "changes", "stuck"] as const

const isWs = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v"
const isWordChar = (ch: string): boolean =>
  (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_"
const isWrapper = (ch: string): boolean => ch === "`" || ch === "*"

const skipWhile = (text: string, from: number, pred: (ch: string) => boolean): number => {
  let at = from
  while (at < text.length && pred(text.charAt(at))) at += 1
  return at
}

const matchVerdictWord = (text: string, from: number): Option.Option<string> => {
  const lower = text.slice(from).toLowerCase()
  for (const word of HAND_BACK_VERDICTS) {
    if (lower.startsWith(word) && !isWordChar(lower.charAt(word.length))) return Option.some(text.slice(from, from + word.length))
  }
  return Option.none()
}

const parseHandBackLine = (first: string): Option.Option<{ readonly role: string; readonly unit: string; readonly n: string; readonly said: string; readonly path: string }> => {
  const start = skipWhile(first, 0, (ch) => isWs(ch) || isWrapper(ch))
  const sp1 = first.indexOf(" ", start)
  if (sp1 < 0) return Option.none()
  const role = first.slice(start, sp1)
  const roleLower = role.toLowerCase()
  if (roleLower !== "implementor" && roleLower !== "verifier") return Option.none()
  const sp2 = first.indexOf(" ", sp1 + 1)
  if (sp2 < 0) return Option.none()
  const unit = first.slice(sp1 + 1, sp2)
  if (!UNIT.test(unit.toLowerCase())) return Option.none()
  const colon = first.indexOf(":", sp2 + 1)
  if (colon < 0) return Option.none()
  const n = Option.fromUndefinedOr(ROUND.exec(first.slice(sp2 + 1, colon))?.[1])
  if (Option.isNone(n)) return Option.none()
  const verdictAt = skipWhile(first, colon + 1, isWs)
  const said = matchVerdictWord(first, verdictAt)
  if (Option.isNone(said)) return Option.none()
  const afterWrap = skipWhile(first, verdictAt + said.value.length, isWrapper)
  const pathAt = skipWhile(first, afterWrap, isWs)
  const pathEnd = skipWhile(first, pathAt, (ch) => !isWs(ch) && !isWrapper(ch))
  return Option.some({ role, unit, n: n.value, said: said.value, path: first.slice(pathAt, pathEnd) })
}

/** The skill's verifier words as the record's verdicts: `pass` is `accepted`, `issues` is `changes`. */
const VERDICT_OF: Readonly<Record<string, string>> = Object.freeze({ pass: "accepted", issues: "changes" })

/** Implementor completion words that move the unit to `verify` (`ready` accepted during rollout). */
const IMPLEMENTOR_DONE: ReadonlySet<string> = new Set(["ready", "done", "verify"])

/** A role's hand-back: the unit (a verifier's batch) and verdict it names, its move, and the file it names (as written, maybe relative). */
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

/**
 * The hand-back a role's last answer opens with, read only for the role it
 * names being the agent's own; none for any other answer. A verifier's
 * hand-back moves nothing.
 */
export const handBackOf = (agent: string, text: string | undefined): HandBack | undefined => {
  const first = (text ?? "").split("\n").find((line) => line.trim() !== "") ?? ""
  const parsed = parseHandBackLine(first)
  if (Option.isNone(parsed)) return undefined
  const { role, unit, n, said, path } = parsed.value
  // An agy worker runs as the step its line names; any other agent only as its own.
  const named = Option.filter(stepOf(agent, Option.some(`${role.toLowerCase()} ${unit} r${n}`)), (step) => role.toLowerCase() === step)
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

/** A path in prose: a word with a slash in it (absolute, `~/` or relative), up to a space, quote, backtick or bracket. */
const PATH = /(?:^|[\s`'"(<[])([^\s`'"()<>[\]]*\/[^\s`'"()<>[\]]*)/g

/**
 * The unit dirs the text names: for each path in it with a segment that is
 * `unit`, the path up to that segment, in the order they appear.
 */
export const unitDirsIn = (text: string | undefined, unit: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  for (const match of (text ?? "").matchAll(PATH)) {
    const segments = (match[1] ?? "").replace(/[.,:;]+$/, "").split("/")
    // The last such segment: a run may share its unit's name.
    const at = segments.lastIndexOf(unit)
    if (at < 0) continue
    const dir = segments.slice(0, at + 1).join("/")
    if (!found.includes(dir)) found.push(dir)
  }
  return found
}
