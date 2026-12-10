// A second look ends the turn. A session that asks for the state of its own still-running background work (the shell
// tool's check or wait on a running shell, a handle's refresh or wait in a cell) a second time within the same turn or
// within LOOK_WINDOW_MS of its last answered look, with nothing new since, is polling: the answer is not the shell's
// handle again but TURN_ENDS, and the turn is to end there, so the work's end (its notice) is what resumes it. A first
// look, a look that shows new output, and a look at work that has ended answer as before.
import { Option, Schema } from "effect"

/** How long after an answered look a look that sees nothing new still counts as a second one. */
export const LOOK_WINDOW_MS = 60_000

/** The words a second look answers with. */
export const TURN_ENDS = "still running; this turn ends here and its end wakes you"

/** The tool result's metadata key a second look sets to `true`: the host ends the turn on it, and a cell's call throws the answer. */
export const TURN_ENDS_KEY = "turnEnds"

/** Whether a kernel call's cell met a second look: the kernel's own result then ends the turn too. */
export interface TurnMark {
  ended: boolean
}

export const turnMark = (): TurnMark => ({ ended: false })

/** The last answered look at one shell: when, and in which turn of its session. */
export interface Look {
  readonly at: number
  readonly turn: number
}

/** What one look sees: whether the work still runs, and whether it shows output new since the last look. */
export interface Seen {
  readonly running: boolean
  readonly fresh: boolean
}

/** One look: what it sees, when, and in which turn. */
export interface Sight extends Seen {
  readonly at: number
  readonly turn: number
}

export type Verdict = "answer" | "end-turn"

/** Whether `prior` makes `sight` a second look: the same turn, or within the window. */
const counts = (sight: Sight) => (prior: Look) => prior.turn === sight.turn || sight.at - prior.at <= LOOK_WINDOW_MS

/** The rule: a look at running work with nothing new, after an answered look in the same turn or within the window, ends the turn. */
export const decide = (prior: Option.Option<Look>, sight: Sight): Verdict => {
  if (sight.running && !sight.fresh && Option.exists(prior, counts(sight))) return "end-turn"
  return "answer"
}

/** The look to keep after `sight`: none once the work ended; the earlier one when it ended the turn; else this one. */
export const after = (prior: Option.Option<Look>, sight: Sight, verdict: Verdict): Option.Option<Look> => {
  if (!sight.running) return Option.none()
  if (verdict === "end-turn") return prior
  return Option.some({ at: sight.at, turn: sight.turn })
}

/**
 * The shell call's input as a look: `check` or `wait` of one shell that reads on from the last look. A read of a
 * byte `offset` or the last `lines` reads output again, not the state: it is no look.
 */
const LookInput = Schema.Struct({
  action: Schema.Literals(["check", "wait"]),
  id: Schema.String,
  offset: Schema.optionalKey(Schema.Number),
  lines: Schema.optionalKey(Schema.Number),
})
const decodeLook = Schema.decodeUnknownOption(LookInput)

/** The shell (its ID) a call looks at, when the call only asks for its state. */
export const lookOf = (input: Schema.Json): Option.Option<string> =>
  decodeLook(input).pipe(
    Option.filter((look) => !("offset" in look) && !("lines" in look)),
    Option.map((look) => look.id),
  )

/** The shell tool's handle, as much as a look reads. */
const HandleSeen = Schema.Struct({ state: Schema.String, output: Schema.String })
const decodeSeen = Schema.decodeUnknownOption(HandleSeen)

/** What a shell's handle shows: whether it runs, and whether it shows new output. */
export const seenOf = (output: Schema.Json): Option.Option<Seen> =>
  Option.map(decodeSeen(output), (handle) => ({ running: handle.state === "running", fresh: handle.output.length > 0 }))

/** The answer a second look gives, naming the shell and the last look's age. */
export const turnEndsText = (id: string, prior: Look, at: number) =>
  `${TURN_ENDS} (${id}: nothing new since your look ${Math.round((at - prior.at) / 1_000)} s ago). End your turn now; its end's notice starts your next one.`

/** The looks of a host's sessions: the last answered look per shell, and each session's turn. */
export const makeLooks = () => {
  const looks = new Map<string, Map<string, Look>>()
  const turns = new Map<string, number>()
  const turnOf = (sessionID: string) => Option.getOrElse(Option.fromUndefinedOr(turns.get(sessionID)), () => 0)
  const shellsOf = (sessionID: string) => {
    const known = Option.fromUndefinedOr(looks.get(sessionID))
    if (Option.isSome(known)) return known.value
    const made = new Map<string, Look>()
    looks.set(sessionID, made)
    return made
  }
  return {
    /** The session starts a turn on new input. */
    woke: (sessionID: string) => void turns.set(sessionID, turnOf(sessionID) + 1),
    /** The session is gone. */
    forget: (sessionID: string) => {
      turns.delete(sessionID)
      looks.delete(sessionID)
    },
    /** One look at shell `id`: the verdict, and the last answered look it was judged against. */
    look: (sessionID: string, id: string, seen: Seen, at: number) => {
      const shells = shellsOf(sessionID)
      const prior = Option.fromUndefinedOr(shells.get(id))
      const sight: Sight = { at, turn: turnOf(sessionID), ...seen }
      const verdict = decide(prior, sight)
      Option.match(after(prior, sight, verdict), { onNone: () => shells.delete(id), onSome: (kept) => shells.set(id, kept) })
      return { verdict, prior }
    },
  }
}

export type Looks = ReturnType<typeof makeLooks>
