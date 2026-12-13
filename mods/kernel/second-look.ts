// A second look ends the turn. A session that asks for the state of its own still-running background work (the shell
// tool's check or wait on a running shell, a handle's refresh or wait in a cell) a second time within the same turn or
// within LOOK_WINDOW_MS of its last answered look, with nothing new since, is polling: the answer is not the shell's
// handle again but TURN_ENDS, and the turn is to end there, so the work's end (its notice) is what resumes it. A first
// look, a look that shows new output, and a look at work that has ended answer as before.
import { Array as Arr, Option, Schema } from "effect"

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

/**
 * A sleep-then-look poll: one foreground shell command that sleeps (POLL_MIN_SECONDS or more in all) and then looks at
 * work's state (ps, pgrep, tail, cat of a log), or loops over a sleep and a look. Polled again in the same turn, or
 * within LOOK_WINDOW_MS of the last poll's end in a later turn, it ends the turn as a second look does. A command that
 * runs a script file holds no sleep of its own; a short backoff and a command that starts a detached daemon (nohup,
 * setsid, disown, a trailing `&`, or `background: true`) and then looks at it are no poll.
 */
export interface Poll {
  readonly seconds: number
}

/** The least sleep, in seconds, a poll waits: a shorter one is a backoff. */
export const POLL_MIN_SECONDS = 5

/** The words a repeated poll answers with. */
export const POLL_ENDS = "sleep-then-look polling; this turn ends here"

/** The answer a repeated poll gives, naming the wake tools. */
export const pollEndsText = (poll: Poll) =>
  `${POLL_ENDS} (you slept ${poll.seconds} s and looked again). Do not sleep and look: run the work with background: true and end your turn, since its end notice wakes you; wait on a shell with { action: "wait", id, ms } or on a job's wait; or start a monitor that wakes you when the log shows what you wait for.`

/** The commands that look at work's state. */
const LOOKERS = new Set(["ps", "pgrep", "pidof", "pstree", "lsof", "jobs", "tail", "head", "cat", "wc", "ls", "grep", "rg"])
/** The commands that detach what they start. */
const DETACHERS = new Set(["nohup", "setsid", "disown", "daemonize"])
/** The words that open a loop. */
const LOOPS = new Set(["while", "until", "for"])
/** The words before a segment's command. */
const LEADERS = new Set(["do", "then", "else", "if", "!", "{", "(", "time", "while", "until"])

const SLEEP_ARG = /^\d+(?:\.\d+)?[smh]?$/
const UNIT_SECONDS = [
  ["h", 3_600],
  ["m", 60],
] as const
const ASSIGNMENT = /^\w+=/

/** A `sleep` argument in seconds (0 when it is not one). */
const sleepSeconds = (arg: string): number => {
  if (!SLEEP_ARG.test(arg)) return 0
  const unit = Arr.findFirst(UNIT_SECONDS, ([suffix]) => arg.endsWith(suffix))
  return Number.parseFloat(arg) * Option.match(unit, { onNone: () => 1, onSome: ([, scale]) => scale })
}

const RunInput = Schema.Struct({ command: Schema.String, background: Schema.optionalKey(Schema.Boolean) })
const decodeRun = Schema.decodeUnknownOption(RunInput)

/**
 * What a foreground shell call runs, for the poll rule: a sleep-then-look `poll`; a bare `sleep` of POLL_MIN_SECONDS
 * or more and nothing else; a `look` that sleeps not at all; or `other` (a background run, a real command, a backoff).
 */
export type RunKind = { readonly is: "poll" | "sleep"; readonly seconds: number } | { readonly is: "look" | "other" }

const OTHER: RunKind = { is: "other" }

/** What a shell call's input runs. */
export const kindOf = (input: Schema.Json): RunKind =>
  decodeRun(input).pipe(
    Option.filter((run) => run.background !== true),
    Option.match({ onNone: () => OTHER, onSome: (run) => kindOfCommand(run.command) }),
  )

/** The poll a shell call's input runs, if it is one. */
export const pollOf = (input: Schema.Json): Option.Option<Poll> => {
  const kind = kindOf(input)
  if (kind.is === "poll") return Option.some({ seconds: kind.seconds })
  return Option.none()
}

/** What a command runs: a poll when it sleeps POLL_MIN_SECONDS or more and looks after (or loops). */
const kindOfCommand = (command: string): RunKind => {
  // Quoted text (an echo, a file written) runs nothing; a redirect's `&` is no background job.
  const plain = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " Q ").replace(/\d*>&\d*|&>/g, " R ")
  // Segments at even indexes, each followed by its separator.
  const parts = plain.split(/(&&|\|\||[;|&\n])/)
  let seconds = 0
  let looked = false
  let loops = false
  let detached = false
  /** Each segment's command name. */
  const names: Array<string> = []
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1) continue
    const words = part.trim().split(/\s+/).filter((word) => word.length > 0)
    if (words.some((word) => LOOPS.has(word))) loops = true
    if (words.some((word) => DETACHERS.has(word)) || Option.exists(Arr.get(parts, index + 1), (next) => next === "&")) detached = true
    const rest = Arr.dropWhile(words, (word) => LEADERS.has(word) || ASSIGNMENT.test(word))
    const name = Arr.head(rest)
    Option.map(name, (word) => names.push(word))
    if (Option.exists(name, (word) => word === "sleep")) seconds += Option.match(Arr.get(rest, 1), { onNone: () => 0, onSome: sleepSeconds })
    else if (Option.exists(name, (word) => LOOKERS.has(word)) && (seconds > 0 || loops)) looked = true
  }
  return kindOfRun({ seconds, looked, loops, detached, names })
}

/** What one command's segments run, by what they slept, looked at, looped, detached and named. */
const kindOfRun = (run: { readonly seconds: number; readonly looked: boolean; readonly loops: boolean; readonly detached: boolean; readonly names: ReadonlyArray<string> }): RunKind => {
  const { seconds } = run
  if (run.detached) return OTHER
  if (run.looked && seconds >= POLL_MIN_SECONDS) return { is: "poll", seconds }
  if (run.names.every((name) => name === "sleep") && seconds >= POLL_MIN_SECONDS) return { is: "sleep", seconds }
  if (run.names.some((name) => LOOKERS.has(name)) && seconds === 0 && !run.loops) return { is: "look" }
  return OTHER
}

/** How long after a poll another counts as its repeat: LOOK_WINDOW_MS, or twice the sleep when that is longer. */
export const repeatWindow = (seconds: number) => Math.max(LOOK_WINDOW_MS, 2 * seconds * 1_000)

/** The last poll of a session: when it ended, in which turn, and how long it slept. */
interface PollSeen extends Look, Poll {}

/** A poll ending `at` in `turn` that repeats `prior` (the same turn, or started within `repeatWindow` of its end) ends the turn. */
export const decidePoll = (prior: Option.Option<Look>, poll: Poll, at: number, turn: number): Verdict => {
  if (Option.exists(prior, (last) => last.turn === turn || at - poll.seconds * 1_000 - last.at <= repeatWindow(poll.seconds))) return "end-turn"
  return "answer"
}

/**
 * The poll one shell call completes, given the bare sleep just before it (`prior`): its own sleep-then-look; a look
 * after a bare sleep in the same turn; a bare sleep after one in the same turn or within `repeatWindow`.
 */
const foundOf = (kind: RunKind, prior: Option.Option<PollSeen>, turn: number, at: number): Option.Option<Poll> => {
  const sleptBefore = (counts: (last: PollSeen) => boolean) => Option.map(Option.filter(prior, counts), (last): Poll => ({ seconds: last.seconds }))
  if (kind.is === "poll") return Option.some({ seconds: kind.seconds })
  if (kind.is === "look") return sleptBefore((last) => last.turn === turn)
  if (kind.is === "sleep") {
    const { seconds } = kind
    return sleptBefore((last) => last.turn === turn || at - seconds * 1_000 - last.at <= repeatWindow(Math.max(seconds, last.seconds)))
  }
  return Option.none()
}

/** The looks of a host's sessions: the last answered look per shell, and each session's turn. */
export const makeLooks = () => {
  const looks = new Map<string, Map<string, Look>>()
  const polls = new Map<string, PollSeen>()
  /** Each session's last shell call, when it was a bare sleep: the first half of a split poll. */
  const slept = new Map<string, PollSeen>()
  const turns = new Map<string, number>()
  const turnOf = (sessionID: string) => Option.getOrElse(Option.fromUndefinedOr(turns.get(sessionID)), () => 0)
  const shellsOf = (sessionID: string) => {
    const known = Option.fromUndefinedOr(looks.get(sessionID))
    if (Option.isSome(known)) return known.value
    const made = new Map<string, Look>()
    looks.set(sessionID, made)
    return made
  }
  /** One sleep-then-look poll that ended `at`: a repeat ends the turn. */
  const pollOnce = (sessionID: string, poll: Poll, at: number) => {
    const turn = turnOf(sessionID)
    const verdict = decidePoll(Option.fromUndefinedOr(polls.get(sessionID)), poll, at, turn)
    polls.set(sessionID, { at, turn, seconds: poll.seconds })
    return { verdict }
  }
  return {
    /** The session starts a turn on new input. */
    woke: (sessionID: string) => void turns.set(sessionID, turnOf(sessionID) + 1),
    /** The session is gone. */
    forget: (sessionID: string) => {
      turns.delete(sessionID)
      looks.delete(sessionID)
      polls.delete(sessionID)
      slept.delete(sessionID)
    },
    /** One sleep-then-look poll that ended `at`: a repeat ends the turn. */
    poll: pollOnce,
    /**
     * One foreground shell call that ended `at`, as a poll: a sleep-then-look command; a look right after a bare sleep
     * in the same turn (`sleep 150`, then `wc -l`); or a bare sleep right after one within `repeatWindow`. A poll's
     * verdict is `poll`'s.
     */
    run: (sessionID: string, input: Schema.Json, at: number): Option.Option<{ readonly poll: Poll; readonly verdict: Verdict }> => {
      const turn = turnOf(sessionID)
      const prior = Option.fromUndefinedOr(slept.get(sessionID))
      slept.delete(sessionID)
      const kind = kindOf(input)
      if (kind.is === "sleep") slept.set(sessionID, { at, turn, seconds: kind.seconds })
      const found = foundOf(kind, prior, turn, at)
      return Option.map(found, (poll) => ({ poll, verdict: pollOnce(sessionID, poll, at).verdict }))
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
