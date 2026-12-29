// A second look ends the turn. A session that asks for the state of its own still-running background work (the shell
// tool's check or wait on a running shell, a handle's refresh or wait in a cell) a second time within the same turn or
// within LOOK_WINDOW_MS of its last answered look, with nothing new since, is polling: the answer is not the shell's
// handle again but TURN_ENDS, and the turn is to end there, so the work's end (its notice) is what resumes it. A first
// look, a look that shows new output, and a look at work that has ended answer as before; but the LOOKS_IN_A_ROW-th
// look in a row at the same still-running work ends the turn even when each showed new output (a noisy test run).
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

/** When something happened, and in which turn of its session. */
export interface Moment {
  readonly at: number
  readonly turn: number
}

/** The last answered look at one shell: when, in which turn of its session, and how many answered looks in a row it ends. */
export interface Look extends Moment {
  readonly row: number
}

/**
 * The look in a row at still-running work that ends the turn though each showed new output. Three, from a day of
 * looks (the 2026-12-14 riff, one host's kernel cells): of 286 runs of looks each within LOOK_WINDOW_MS of the last,
 * 205 (72%) ended by their second look, and the 81 runs of three or more held 482 of the 756 look cells; the third
 * look is where following progress turns into polling.
 */
export const LOOKS_IN_A_ROW = 3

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
const counts = (sight: Sight) => (prior: Moment) => prior.turn === sight.turn || sight.at - prior.at <= LOOK_WINDOW_MS

/**
 * The rule: a look at running work after an answered look in the same turn or within the window ends the turn when
 * it shows nothing new, or when it is the LOOKS_IN_A_ROW-th in a row.
 */
export const decide = (prior: Option.Option<Look>, sight: Sight): Verdict => {
  if (sight.running && Option.exists(prior, (last) => counts(sight)(last) && (!sight.fresh || last.row + 1 >= LOOKS_IN_A_ROW))) return "end-turn"
  return "answer"
}

/** The look to keep after `sight`: none once the work ended; the earlier one when it ended the turn; else this one, one further in its row. */
export const after = (prior: Option.Option<Look>, sight: Sight, verdict: Verdict): Option.Option<Look> => {
  if (!sight.running) return Option.none()
  if (verdict === "end-turn") return prior
  const row = Option.match(Option.filter(prior, counts(sight)), { onNone: () => 1, onSome: (last) => last.row + 1 })
  return Option.some({ at: sight.at, turn: sight.turn, row })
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

/** The answer the LOOKS_IN_A_ROW-th look in a row gives, naming the shell. */
export const rowEndsText = (id: string) =>
  `${TURN_ENDS} (${id}: still running at look ${LOOKS_IN_A_ROW} in a row; its output goes on, but its end is what you wait for). End your turn now; its end's notice starts your next one.`

/**
 * A sleep-then-look poll: one foreground shell command that sleeps (POLL_MIN_SECONDS or more in all) and then looks at
 * work's state (ps, pgrep, tail, cat of a log), or loops over a sleep and a look. Polled again in the same turn, or
 * within LOOK_WINDOW_MS of the last poll's end in a later turn, it ends the turn as a second look does; one that sleeps
 * LOOK_POLL_SECONDS or more before its look, outside a loop, is refused at its first use. A shell's `-c` script is read
 * as the command it runs (`unwrapped`), and `gh run watch` or `gh pr checks --watch` is a wait-until loop. A command that
 * runs a script file holds no sleep of its own; a short backoff and a command that starts a detached daemon (nohup,
 * setsid, disown, a trailing `&`, or `background: true`) and then looks at it are no poll, save a loop sleeping
 * POLL_MIN_SECONDS or more a round on that work's PID, which is refused as a wait-until loop; `watch` is one too.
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

/** What to do instead of sleeping and looking: the tools that wake a session when work ends or a log shows a mark. */
const WAKE_TOOLS =
  'run the work with background: true and end your turn, since its end notice wakes you; wait on a shell you started (h.wait(ms) in a cell, { action: "wait", id, ms } outside one) or on a job\'s wait; or start a monitor that wakes you when the log shows what you wait for.'

/** The first words of a wait-until loop's refusal. */
export const LOOP_REFUSED = "a foreground wait-until loop; refused before it ran"

/** The refusal of a wait-until loop: the same loop with background: true is what to run. */
export const loopRefusedText = (seconds: number) =>
  `${LOOP_REFUSED} (it sleeps ${seconds} s a round until a look passes, holding your turn while nothing can wake you early). Run the same loop with background: true and end your turn: it ends when the look passes, and its end notice wakes you. Or ${WAKE_TOOLS}`

/** The refusal of a `watch`: it reruns its command every round and never ends. */
export const watchRefusedText = (seconds: number) =>
  `${LOOP_REFUSED} (watch reruns its command every ${seconds} s and never ends, holding your turn until something kills it). Run the command once to look; to wait for a change, run a loop that ends when it sees it with background: true and end your turn: its end notice wakes you. Or ${WAKE_TOOLS}`

/** The refusal of a loop polling a PID the same command started in the background. */
export const startedLoopRefusedText = (seconds: number) =>
  `${LOOP_REFUSED} (it starts work in the background, then sleeps ${seconds} s a round until its process ends, holding your turn while nothing can wake you early). Run the work alone, without the loop, with background: true and end your turn: its end notice wakes you. Or wait on its handle (h.wait(ms) in a cell, { action: "wait", id, ms } outside one): its end is the work's end. The loop itself is refused in the background too. Other ways: ${WAKE_TOOLS}`

/** The words a wait-until loop's refusal says, by its form. */
const loopRefusal = (kind: { readonly seconds: number; readonly form?: LoopForm }) => {
  if (kind.form === "watch") return watchRefusedText(kind.seconds)
  if (kind.form === "started") return startedLoopRefusedText(kind.seconds)
  return loopRefusedText(kind.seconds)
}

/** The first words of a background PID-watcher loop's refusal. */
export const PID_WATCH_REFUSED = "a background PID-watcher loop; refused before it ran"

/** The refusal of a background loop that polls a PID with sleep: wait on the shell or job instead. */
export const pidWatchRefusedText = () =>
  `${PID_WATCH_REFUSED} (it loops over a process ID with a sleep, holding a background shell while the work can be waited on). Wait for the shell or job instead: use h.wait() in a cell ({ action: "wait", id, ms } outside one), or the job's wait, or start a monitor that wakes you when the work ends; then end your turn.`

/** The first words of a background file-wait loop's refusal. */
export const FILE_WAIT_REFUSED = "a background loop that only waits for a file; refused before it ran"

/** A text as a JSON string. */
const jsonOf = Schema.encodeSync(Schema.fromJsonString(Schema.String))

/** The monitor call that does a file-wait loop's wait. */
export const monitorCallOf = (wait: FileWait) => {
  const fields = [
    `command: ${jsonOf(wait.command)}`,
    `until: "^${FILE_WAIT_MARK}$"`,
    ...Arr.map(Arr.filter([wait.seconds], (seconds) => seconds >= 1), (seconds) => `intervalSeconds: ${seconds}`),
    ...Arr.map(Option.toArray(wait.bound), (seconds) => `timeoutSeconds: ${seconds}`),
    `note: ${jsonOf(wait.note)}`,
  ]
  return `monitor({ ${fields.join(", ")} })`
}

/** What a file-wait loop's refusal says to do instead: the ready monitor call. */
const fileWaitWay = (wait: FileWait) =>
  `Start this monitor, which does the same wait, and end your turn: it wakes you. ${monitorCallOf(wait)} (it gives up after timeoutSeconds, 1800 when not given).`

/** The refusal of a background loop of a sleep and a file test alone. */
export const fileWaitRefusedText = (wait: FileWait) =>
  `${FILE_WAIT_REFUSED} (it only sleeps and tests a file, and a restart of the host loses it). ${fileWaitWay(wait)}`

/** The refusal of the same loop in the foreground: in the background it is refused too, so only the monitor is named. */
export const fileLoopRefusedText = (seconds: number, wait: FileWait) =>
  `${LOOP_REFUSED} (it sleeps ${seconds} s a round until a file test passes, holding your turn while nothing can wake you early). ${fileWaitWay(wait)}`

/** The least sleep, in seconds, after which a look in the same command is refused at its first use. */
export const LOOK_POLL_SECONDS = 10

/** The first words of a foreground sleep's refusal: a sleep of LOOK_POLL_SECONDS or more, alone or beside only idle commands. */
export const SLEEP_REFUSED = "a foreground sleep; refused before it slept"

/** The refusal of a first foreground sleep: the way that works, in the same breath. */
export const sleepRefusedText = (seconds: number) =>
  `${SLEEP_REFUSED} (it sleeps ${seconds} s, holding your turn while nothing can wake you early). Do not sleep to wait: ${WAKE_TOOLS}`

/** The first words of a look-poll's refusal: a sleep of LOOK_POLL_SECONDS or more and then a look, in one command. */
export const LOOK_POLL_REFUSED = "a foreground sleep-then-look; refused before it slept"

/** The refusal of a first look-poll: the way that works, in the same breath. */
export const lookPollRefusedText = (seconds: number) =>
  `${LOOK_POLL_REFUSED} (it sleeps ${seconds} s and then reads what the work shows, holding your turn while nothing can wake you early). Run the work with background: true and end your turn: its end notice wakes you. Or ${WAKE_TOOLS}`

/** The first words of a repeated poll's refusal. */
export const POLL_REFUSED = "a repeated sleep-then-look; refused before it slept"

/** The refusal of a repeated sleep or sleep-then-look, naming the last poll's sleep. */
export const pollRefusedText = (last: Poll) =>
  `${POLL_REFUSED} (you slept ${last.seconds} s a moment ago). End your turn instead of sleeping again: ${WAKE_TOOLS}`

/** The commands that look at work's state (`kill -0` too: `isLook`). */
const LOOKERS = new Set([
  "ps",
  "pgrep",
  "pidof",
  "pstree",
  "lsof",
  "jobs",
  "tail",
  "head",
  "cat",
  "wc",
  "ls",
  "grep",
  "rg",
  "stat",
  "curl",
  "jq",
  "sed",
  "awk",
  "cut",
  "sqlite3",
  "[",
  "[[",
  "test",
])
/** The commands inside a loop that do no work of their own: a loop of only these and looks and sleeps waits. */
const IDLE = new Set(["for", "done", "fi", "break", "continue", "true", "false", ":", "echo", "printf", "date"])

/** The gh subcommands' verbs that read CI or a pull request's state. */
const GH_READS = new Set(["view", "list", "checks", "status"])
/** The `gh api` flags that make it write rather than read. */
const GH_WRITES = /^(?:-X|--method|-f|-F|--field|--raw-field|--input)/

/** Whether a gh command reads state: `gh run view`, `gh pr checks`, a `gh api` GET. */
const ghReads = (words: ReadonlyArray<string>) =>
  Option.exists(Arr.get(words, 1), (group) => {
    if (group === "api") return !words.some((word) => GH_WRITES.test(word))
    return Option.exists(Arr.get(words, 2), (verb) => GH_READS.has(verb))
  })

/** Whether a segment's words (its command first) look at work's state. */
const isLook = (words: ReadonlyArray<string>) =>
  Option.exists(
    Arr.head(words),
    (name) =>
      LOOKERS.has(name) || (name === "kill" && Option.exists(Arr.get(words, 1), (flag) => flag === "-0")) || (name === "gh" && ghReads(words)),
  )

/** A gh command's `-i`/`--interval` in seconds, if it names one. */
const intervalOf = (words: ReadonlyArray<string>): Option.Option<number> =>
  Arr.findFirst(words, (word, index) => {
    if (word.startsWith("--interval=")) return Option.some(sleepSeconds(word.slice("--interval=".length)))
    if (word === "-i" || word === "--interval") return Option.map(Arr.get(words, index + 1), sleepSeconds)
    return Option.none()
  })

/**
 * A gh command that is itself a wait-until loop on CI (`gh run watch`, `gh pr checks --watch`): the seconds it sleeps a
 * round, its interval or gh's default (3 s and 10 s).
 */
const ghWatch = (words: ReadonlyArray<string>): Option.Option<number> => {
  if (!Option.exists(Arr.head(words), (name) => name === "gh")) return Option.none()
  const [group, verb] = [Arr.get(words, 1), Arr.get(words, 2)]
  const is = (want: string, got: Option.Option<string>) => Option.exists(got, (word) => word === want)
  const interval = (seconds: number) => Option.some(Option.getOrElse(intervalOf(words), () => seconds))
  if (is("run", group) && is("watch", verb)) return interval(3)
  if (is("pr", group) && is("checks", verb) && words.includes("--watch")) return interval(10)
  return Option.none()
}
/** watch's interval when it names none, in seconds. */
const WATCH_DEFAULT_SECONDS = 2

/** A `watch` command's interval in seconds (-n N, -nN, --interval N, --interval=N, else watch's default): it reruns its command and never ends. */
const watchOf = (words: ReadonlyArray<string>): Option.Option<number> => {
  if (!Option.exists(Arr.head(words), (name) => name === "watch")) return Option.none()
  const named = Arr.findFirst(words, (word, index) => {
    if (word.startsWith("--interval=")) return Option.some(sleepSeconds(word.slice("--interval=".length)))
    if (word === "-n" || word === "--interval") return Option.map(Arr.get(words, index + 1), sleepSeconds)
    if (/^-n\d/.test(word)) return Option.some(sleepSeconds(word.slice(2)))
    return Option.none()
  })
  return Option.some(Option.getOrElse(named, () => WATCH_DEFAULT_SECONDS))
}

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

const RunInput = Schema.Struct({ command: Schema.String, background: Schema.optionalKey(Schema.Boolean), workdir: Schema.optionalKey(Schema.String) })
const decodeRun = Schema.decodeUnknownOption(RunInput)

/**
 * What a foreground shell call runs, for the poll rule: a wait-until `loop` (a loop of looks and sleeps alone, sleeping
 * POLL_MIN_SECONDS or more a round: `while ! grep -q DONE log; do sleep 15; done`); a sleep-then-look `poll`; a
 * `sleep` of POLL_MIN_SECONDS or more, alone or beside only idle commands (`sleep 90; echo waited`); a `look` that
 * sleeps not at all; or `other` (a real command, a backoff). A background run is `pid-watch` when it is a
 * while/until loop over kill -0, ps -p or pgrep with a sleep in its body, `file-wait` when it is a while/until loop of
 * nothing but a sleep and a file test (`fileWaitOf`), and `other` otherwise. `seconds` is a
 * loop's sleep a round and a sleep's length.
 */
export type RunKind =
  | { readonly is: "poll"; readonly seconds: number; readonly loops: boolean }
  | { readonly is: "sleep"; readonly seconds: number }
  | { readonly is: "loop"; readonly seconds: number; readonly form?: LoopForm }
  | { readonly is: "pid-watch" }
  | { readonly is: "file-wait"; readonly wait: FileWait }
  | { readonly is: "look" | "other" }

/**
 * A loop the refusal names apart: `watch`, which reruns its command and never ends; `started`, a loop polling a PID
 * the same command started in the background (`cmd & while kill -0 $!; do sleep 10; done`).
 */
export type LoopForm = "watch" | "started"

const OTHER: RunKind = { is: "other" }

/** What a shell call's input runs. */
export const kindOf = (input: Schema.Json): RunKind =>
  decodeRun(input).pipe(
    Option.match({
      onNone: () => OTHER,
      onSome: (run) => {
        if (run.background === true) {
          if (isPidWatcher(run.command)) return { is: "pid-watch" }
          return Option.match(fileWaitOf(run), { onNone: () => OTHER, onSome: (wait): RunKind => ({ is: "file-wait", wait }) })
        }
        return kindOfCommand(run.command)
      },
    }),
  )

/** The poll a shell call's input runs, if it is one. */
export const pollOf = (input: Schema.Json): Option.Option<Poll> => {
  const kind = kindOf(input)
  if (kind.is === "poll" || kind.is === "loop") return Option.some({ seconds: kind.seconds })
  return Option.none()
}

/** One token of a command line: a word (its text with quotes taken off, and its span in the line) or a control operator. */
interface Token {
  readonly op: boolean
  readonly text: string
  readonly start: number
  readonly end: number
}

/** The control operators, longest first. */
const OPERATORS = ["&&", "||", ";;", "|&", ";", "|", "&", "\n", "(", ")"]
/** The characters that end an unquoted word. */
const BREAKS = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")"])
/** The characters a backslash escapes inside double quotes. */
const DOUBLE_ESCAPES = new Set(["$", "`", '"', "\\", "\n"])
/** The escapes an ANSI-C quoted word ($'...') takes. */
const ANSI = new Map([
  ["n", "\n"],
  ["t", "\t"],
  ["'", "'"],
  ['"', '"'],
  ["\\", "\\"],
])

/** Where char next stands in line at or after from, else the line's end. */
const indexOrEnd = (line: string, char: string, from: number) => {
  const found = line.indexOf(char, from)
  if (found < 0) return line.length
  return found
}

/** The index just past a command substitution whose dollar sign is at from, quotes inside it skipped. */
const substitutionEnd = (line: string, from: number) => {
  let depth = 0
  let index = from + 1
  while (index < line.length) {
    const char = line.charAt(index)
    if (char === "'" || char === '"') {
      index = indexOrEnd(line, char, index + 1) + 1
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") depth -= 1
    index += 1
    if (depth === 0) break
  }
  return index
}

/** One part of a word: its text unquoted, and the index just past it in the line. */
interface Part {
  readonly text: string
  readonly end: number
}
const Part = { make: (text: string, end: number): Part => ({ text, end }) }

/** The text up to the closing quote at or after from, each backslash pair read by escape: the text and the index past the quote. */
const quotedAt = (line: string, from: number, close: string, escape: (char: string) => Option.Option<string>) => {
  let text = ""
  let index = from
  while (index < line.length && line.charAt(index) !== close) {
    const escaped = Option.flatMap(
      Option.filter(Option.some(line.charAt(index)), (char) => char === "\\"),
      () => escape(line.charAt(index + 1)),
    )
    text += Option.getOrElse(escaped, () => line.charAt(index))
    index += Option.match(escaped, { onNone: () => 1, onSome: () => 2 })
  }
  return Part.make(text, index + 1)
}

/** One part of a word that starts at index: its text unquoted (single, double, ANSI-C quotes, a backslash) and where it ends. */
const partAt = (line: string, index: number): Part => {
  const char = line.charAt(index)
  const next = line.charAt(index + 1)
  /** An escaped newline joins lines: it reads as nothing. */
  const joined = (escaped: string) => escaped.replace("\n", "")
  if (char === "'") {
    const end = indexOrEnd(line, "'", index + 1)
    return Part.make(line.slice(index + 1, end), end + 1)
  }
  if (char === "$" && next === "'") return quotedAt(line, index + 2, "'", (escaped) => Option.fromUndefinedOr(ANSI.get(escaped)))
  if (char === '"') return quotedAt(line, index + 1, '"', (escaped) => Option.map(Option.filter(Option.some(escaped), (each) => DOUBLE_ESCAPES.has(each)), joined))
  if (char === "\\") return Part.make(joined(next), index + 2)
  if (char === "$" && next === "(") {
    const end = substitutionEnd(line, index)
    return Part.make(line.slice(index, end), end)
  }
  return Part.make(char, index + 1)
}

/** Whether the character at index ends an unquoted word: a blank or an operator, not a redirect's ampersand (>&, <&, &>). */
const breaksAt = (line: string, index: number, text: string) => {
  const char = line.charAt(index)
  if (char === "&" && (text.endsWith(">") || text.endsWith("<") || line.charAt(index + 1) === ">")) return false
  return BREAKS.has(char)
}

/** A command line's tokens, quotes honoured: what a shell would split it into, comments dropped. */
export const tokensOf = (line: string): ReadonlyArray<Token> => {
  const tokens: Array<Token> = []
  let index = 0
  while (index < line.length) {
    const char = line.charAt(index)
    if (char === " " || char === "\t") {
      index += 1
      continue
    }
    if (char === "#") {
      index = indexOrEnd(line, "\n", index)
      continue
    }
    const op = Arr.findFirst(OPERATORS, (each) => line.startsWith(each, index) && !(each === "&" && line.charAt(index + 1) === ">"))
    if (Option.isSome(op)) {
      tokens.push({ op: true, text: op.value, start: index, end: index + op.value.length })
      index += op.value.length
      continue
    }
    const start = index
    let text = ""
    while (index < line.length && !breaksAt(line, index, text)) {
      const part = partAt(line, index)
      text += part.text
      index = Math.min(part.end, line.length)
    }
    tokens.push({ op: false, text, start, end: index })
  }
  return tokens
}

/** The shells whose -c script a command runs. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"])
/** The words that may stand before a command and run it: env (its flags and assignments too), exec and the like. */
const RUNNERS = new Set(["env", "exec", "command", "nohup", "setsid", "time"])
/** The flags of timeout that take a value in the next word. */
const TIMEOUT_VALUE_FLAGS = new Set(["-s", "-k", "--signal", "--kill-after"])
/** The flags of env that take a value in the next word. */
const ENV_VALUE_FLAGS = new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"])
/** Whether a word is a timeout duration like 30, 5s or 1.5m. */
const isDuration = (word: string) => /^\d+(?:\.\d+)?[smhd]?$/.test(word)
/** A timeout duration in seconds (d is a day). */
const durationSeconds = (word: string) => {
  if (word.endsWith("d")) return Number.parseFloat(word) * 86_400
  return sleepSeconds(word)
}

/** The least of the durations of the timeout prefixes before a segment's command: the longest it can run, if bounded. */
const boundOf = (words: ReadonlyArray<string>): Option.Option<number> => {
  const rest = commandRest(words).length
  const prefix = words.slice(0, words.length - rest)
  const bounds = Arr.flatMap(prefix, (word, index) => {
    if (word !== "timeout") return []
    const past = pastTimeout(prefix, index)
    return Option.toArray(Option.map(Option.filter(Arr.get(prefix, past - 1), (last) => past - 1 > index && isDuration(last)), durationSeconds))
  })
  return Arr.match(bounds, { onEmpty: () => Option.none(), onNonEmpty: (some) => Option.some(Math.min(...some)) })
}
/** How many -c scripts a command is unwrapped through, nested or side by side. */
export const UNWRAPS = 4

/**
 * The command and its arguments after any prefix words, leaders, assignments, flags and runners: timeout's options
 * and duration and env's options and assignments are leaders, not the command, so `timeout 30 gh run watch` and
 * `env X=1 gh run watch` run `gh run watch`.
 */
/** The index past timeout at this word: its flags, their values and its duration. */
const pastTimeout = (words: ReadonlyArray<string>, at: number): number => {
  let index = at + 1
  while (index < words.length && words[index]!.startsWith("-")) {
    const flag = words[index]!
    index += 1
    if (TIMEOUT_VALUE_FLAGS.has(flag)) index += 1
  }
  if (index < words.length && isDuration(words[index]!)) index += 1
  return index
}

/** The index past env at this word: its flags, their values and its assignments. */
const pastEnv = (words: ReadonlyArray<string>, at: number): number => {
  let index = at + 1
  while (index < words.length) {
    const arg = words[index]!
    if (arg === "--") return index + 1
    if (arg.startsWith("-")) {
      index += 1
      if (ENV_VALUE_FLAGS.has(arg)) index += 1
      continue
    }
    if (ASSIGNMENT.test(arg)) {
      index += 1
      continue
    }
    return index
  }
  return index
}

const commandRest = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  let index = 0
  while (index < words.length) {
    const word = words[index]!
    if (word === "timeout") {
      index = pastTimeout(words, index)
      continue
    }
    if (word === "env") {
      index = pastEnv(words, index)
      continue
    }
    if (LEADERS.has(word) || ASSIGNMENT.test(word) || RUNNERS.has(word) || word.startsWith("-")) {
      index += 1
      continue
    }
    break
  }
  return Arr.drop(words, index)
}

/** The shell named by a word, a path to one too (/bin/sh). */
const shellNamed = (word: string) => SHELLS.has(word.slice(word.lastIndexOf("/") + 1))

/** Where a shell's -c script sits in tokens, given the shell's index: the script's index, if it has one. */
const scriptIndex = (tokens: ReadonlyArray<Token>, shell: number): Option.Option<number> => {
  /** The word at an index, if one stands there. */
  const wordAt = (at: number) => Option.filter(Option.fromUndefinedOr(tokens[at]), (token) => !token.op)
  let index = shell + 1
  let script = false
  for (let flag = Option.filter(wordAt(index), (token) => /^[-+]/.test(token.text)); Option.isSome(flag); flag = Option.filter(wordAt(index), (token) => /^[-+]/.test(token.text))) {
    const { text } = flag.value
    index += 1
    if (text === "--") break
    if (/^[-+]o$/.test(text)) index += 1
    else if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(text)) script = true
  }
  return Option.filter(Option.some(index), () => script && Option.isSome(wordAt(index)))
}

/** A span of a line, and the script that runs in its place. */
interface Wrap {
  readonly start: number
  readonly end: number
  readonly script: string
}

/** The index past a timeout prefix at this token: its flags, their values and its duration. */
const timeoutEnd = (tokens: ReadonlyArray<Token>, at: number): number => {
  let index = at + 1
  let value = false
  while (index < tokens.length && !tokens[index]!.op) {
    const token = tokens[index]!
    if (value) {
      value = false
      index += 1
      continue
    }
    if (token.text.startsWith("-")) {
      value = TIMEOUT_VALUE_FLAGS.has(token.text)
      index += 1
      continue
    }
    if (isDuration(token.text)) index += 1
    return index
  }
  return index
}

/** The first sh -c script in a line: the span from the shell through its last argument, and the script unquoted. */
const firstWrap = (line: string): Option.Option<Wrap> => {
  const tokens = tokensOf(line)
  let starts = true
  let runner = false
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]!
    if (token.op) {
      starts = true
      runner = false
      index += 1
      continue
    }
    if (!starts) {
      index += 1
      continue
    }
    if (token.text === "timeout") {
      index = timeoutEnd(tokens, index)
      continue
    }
    if (LEADERS.has(token.text) || ASSIGNMENT.test(token.text) || RUNNERS.has(token.text) || (runner && token.text.startsWith("-"))) {
      runner ||= RUNNERS.has(token.text)
      index += 1
      continue
    }
    starts = false
    const script = Option.flatMap(
      Option.filter(Option.some(index), () => shellNamed(token.text)),
      (shell) => Option.flatMap(scriptIndex(tokens, shell), (at) => Option.fromUndefinedOr(tokens[at])),
    )
    if (Option.isSome(script)) {
      const args = Arr.takeWhile(tokens.slice(index), (each) => !each.op)
      const end = Option.match(Arr.last(args), { onNone: () => token.end, onSome: (each) => each.end })
      return Option.some({ start: token.start, end, script: script.value.text })
    }
    index += 1
  }
  return Option.none()
}

/**
 * A line with each sh -c script (bash, zsh, after env prefixes, a cd and && or a leader) put in place of its shell,
 * unquoted, up to UNWRAPS times, nested ones too: the script is what runs, so it is what the poll rule reads.
 */
export const unwrapped = (line: string): string => {
  let current = line
  for (let round = 0; round < UNWRAPS; round += 1) {
    const wrap = firstWrap(current)
    if (Option.isNone(wrap)) break
    const { start, end, script } = wrap.value
    current = current.slice(0, start) + script + current.slice(end)
  }
  return current
}

/** One segment's part in a command: its command's name, what it sleeps, whether it looks or works, and whether it opens or closes a loop. */
const segmentOf = (words: ReadonlyArray<string>) => {
  // A runner (env, timeout, exec, nohup) and its flags, assignments and duration stand before the command it runs.
  const rest = commandRest(words)
  const name = Arr.head(rest)
  const sleeps = Option.exists(name, (word) => word === "sleep")
  const looks = !sleeps && isLook(rest)
  return {
    name,
    slept: Option.match(Option.filter(Arr.get(rest, 1), () => sleeps), { onNone: () => 0, onSome: sleepSeconds }),
    looks,
    works: !sleeps && !looks && Option.exists(name, (word) => !IDLE.has(word)),
    watches: ghWatch(rest),
    endless: Option.filter(watchOf(rest), () => !Option.exists(boundOf(words), (bound) => bound < LOOK_POLL_SECONDS)),
    pidLooks: isPidLook(rest),
    opens: words.some((word) => LOOPS.has(word)),
    closes: words.includes("done"),
  }
}

/** A segment's words, after trimming. */
const wordsOf = (part: string): ReadonlyArray<string> => part.trim().split(/\s+/).filter((word) => word.length > 0)

/**
 * A command line unwrapped from shell -c scripts, its quoted text blanked (an echo, a file written runs nothing) and
 * its redirects blanked so a redirect's `&` is no background job.
 */
const plainOf = (command: string) =>
  unwrapped(command).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " Q ").replace(/\d*>&\d*|&>/g, " R ")

/** Whether a segment's command waits on a PID: kill -0, ps -p or pgrep. */
const isPidLook = (rest: ReadonlyArray<string>): boolean =>
  Option.match(Arr.head(rest), {
    onNone: () => false,
    onSome: (name) => {
      if (name === "pgrep") return true
      if (name === "kill") return Option.exists(Arr.get(rest, 1), (flag) => flag === "-0")
      if (name === "ps") return rest.some((word) => word === "-p" || (word.startsWith("-p") && word.length > 2))
      return false
    },
  })

/** Whether a command is a while/until loop over a PID (kill -0, ps -p, pgrep) with a sleep in its body. */
const isPidWatcher = (command: string): boolean => {
  const parts = plainOf(command).split(/(&&|\|\||[;|&\n])/)
  let depth = 0
  let opened = false
  let pid = false
  let slept = false
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1) continue
    const words = wordsOf(part)
    const segment = segmentOf(words)
    if (segment.opens) {
      depth += 1
      opened ||= words.some((word) => word === "while" || word === "until")
    }
    if (depth > 0) {
      if (isPidLook(commandRest(words))) pid = true
      if (Option.exists(segment.name, (name) => name === "sleep")) slept = true
    }
    if (segment.closes) depth = Math.max(0, depth - 1)
  }
  return opened && pid && slept
}

/** A loop of nothing but a sleep and a file test, as the monitor that does the same wait. */
export interface FileWait {
  /** The monitor's command: it prints FILE_WAIT_MARK once the loop would have ended. */
  readonly command: string
  /** What the loop sleeps a round. */
  readonly seconds: number
  /** The timeout the loop ran under, in seconds. */
  readonly bound: Option.Option<number>
  /** What to do then: the commands after the loop. */
  readonly note: string
}

/** What a file wait's monitor command prints when the wait is over. */
export const FILE_WAIT_MARK = "file-wait-over"

/** The commands that wait or print and do nothing else. */
const PADDING = new Set(["true", "false", ":", "echo", "printf", "date"])
/** The commands that leave a loop. */
const LEAVES = new Set(["break", "exit", "return"])
/** The commands that only set up the shell they run in. */
const SETS = new Set(["cd", "export", "set"])
/** The commands that only print a file, let stand after a wait. */
const PRINTS = new Set(["cat", "tail", "head", "wc", "grep"])
/** The commands a substitution in a file wait may run. */
const SUBSTITUTED = new Set(["ls", "stat", "wc", "tr", ...PADDING])
/** test's operators on one file, and on two. */
const FILE_FLAG = /^-[efsdrwxLhSpbcugkOGN]$/
const FILE_PAIR = /^-(?:nt|ot|ef)$/
/** The words that join a test's terms. */
const TEST_JOINS = new Set(["!", "-a", "-o", "(", ")"])
/** A redirect that writes no file: to /dev/null or to another descriptor. */
const QUIET_REDIRECT = /(?:&|\d*)>{1,2}\s*(?:\/dev\/null|&(?:\d+|-))/g

/** The insides of a text's command substitutions. */
const substitutionsOf = (text: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  for (let at = text.indexOf("$("); at >= 0; at = text.indexOf("$(", at)) {
    const end = substitutionEnd(text, at)
    found.push(text.slice(at + 2, end - 1))
    at = end
  }
  return found
}

/** Whether a command's raw text writes no file and substitutes only file looks and padding. */
const isQuiet = (raw: string): boolean => {
  const bare = raw.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "Q").replace(QUIET_REDIRECT, " ")
  if (/>|<<|<\(/.test(bare) || raw.includes("`")) return false
  return substitutionsOf(raw).every((inner) => {
    const tokens = tokensOf(inner)
    const allowed = tokens.every((token, index) => {
      if (token.op) return OPS.has(token.text)
      return (index > 0 && !tokens[index - 1]!.op) || SUBSTITUTED.has(token.text)
    })
    return allowed && isQuiet(inner)
  })
}

/** Whether a command (its redirects off) is a file test: ls, stat, or test/[/[[ over file operators alone or over an ls or stat. */
const isFileTest = (all: ReadonlyArray<string>): boolean => {
  const words = Arr.dropWhile(all, (word) => word === "!")
  const name = words[0] ?? ""
  if (name === "ls" || name === "stat") return words.slice(1).some((word) => !word.startsWith("-"))
  const opened = name === "test" || name === "[" || name === "[["
  // [[ -f a && -f b ]] splits at its &&: the second half starts with its operator.
  if (!opened && !FILE_FLAG.test(name)) return false
  const terms = words.slice(Number(opened)).filter((word) => word !== "]" && word !== "]]")
  if (terms.some((word) => /\$\(\s*(?:ls|stat)\s/.test(word))) return true
  let index = 0
  let tests = 0
  while (index < terms.length) {
    if (TEST_JOINS.has(terms[index]!)) {
      index += 1
      continue
    }
    if (FILE_FLAG.test(terms[index]!) && index + 1 < terms.length) index += 2
    else if (FILE_PAIR.test(terms[index + 1] ?? "") && index + 2 < terms.length) index += 3
    else return false
    tests += 1
  }
  return tests > 0
}

/**
 * One piece of a command line, its code one letter, so that a line's shape is a string a pattern reads: a keyword or an
 * operator (KEYWORDS, OPS), or a command: T a file test, S a sleep, I padding, B a leave, H a set-up, P a print of a
 * file, R runners before a loop, Q redirects alone, X anything else.
 */
interface Piece {
  readonly code: string
  readonly words: ReadonlyArray<string>
  readonly raw: string
  readonly start: number
  readonly end: number
}

const KEYWORDS = new Map([
  ["if", "i"],
  ["then", "t"],
  ["else", "e"],
  ["fi", "f"],
  ["{", "{"],
  ["}", "}"],
  ["while", "w"],
  ["until", "u"],
  ["do", "d"],
  ["done", "D"],
])
const OPS = new Map([
  [";", ";"],
  ["\n", ";"],
  ["&&", "&"],
  ["||", "|"],
  ["|", "p"],
  ["(", "("],
  [")", ")"],
])

/** Whether runners change the directory or split a string into a command (env -C, env -S): what they run is not read. */
const movesEnv = (words: ReadonlyArray<string>) => words.includes("env") && words.some((word) => /^(?:-[CS]|--chdir|--split-string)/.test(word))
/** The code of runners alone, before a loop or a subshell. */
const runnersCode = (words: ReadonlyArray<string>) => {
  if (movesEnv(words)) return "X"
  return "R"
}

/** The code of one command. */
const codeOf = (words: ReadonlyArray<string>, raw: string): string => {
  if (!isQuiet(raw)) return "X"
  if (raw.replace(QUIET_REDIRECT, "").trim() === "") return "Q"
  if (isFileTest(Arr.takeWhile(words, (word) => !/^(?:&|\d*)>/.test(word)))) return "T"
  const name = commandRest(words)[0] ?? ""
  if (name === "" && !movesEnv(words) && words.some((word) => ASSIGNMENT.test(word))) return "H"
  if (name === "sleep") return "S"
  if (PADDING.has(name)) return "I"
  if (LEAVES.has(name)) return "B"
  if (SETS.has(name)) return "H"
  if (PRINTS.has(name)) return "P"
  return "X"
}

/** A command line's pieces; a line break after a keyword or an operator is dropped, as the shell reads it. */
const piecesOf = (line: string): ReadonlyArray<Piece> => {
  const pieces: Array<Piece> = []
  let open: Array<Token> = []
  const push = (code: (words: ReadonlyArray<string>, raw: string) => string) => {
    if (!Arr.isArrayNonEmpty(open)) return
    const words = open.map((token) => token.text)
    const { start } = Arr.headNonEmpty(open)
    const { end } = Arr.lastNonEmpty(open)
    const raw = line.slice(start, end)
    pieces.push({ code: code(words, raw), words, raw, start, end })
    open = []
  }
  for (const token of tokensOf(line)) {
    const { text, start, end } = token
    const alone = (text === "(" || text === "while" || text === "until") && open.length > 0 && commandRest(open.map((each) => each.text)).length === 0
    if (token.op) {
      if (alone) push(runnersCode)
      else push(codeOf)
      const code = OPS.get(text) ?? "X"
      if (code === ";" && /[;&|p({itedwu]/.test(pieces.at(-1)?.code ?? ";")) continue
      pieces.push({ code, words: [], raw: text, start, end })
      continue
    }
    // A line continuation.
    if (line.slice(start, end) === "\\\n") continue
    if (alone) push(runnersCode)
    const keyword = Option.filter(Option.fromUndefinedOr(KEYWORDS.get(text)), () => open.length === 0)
    if (Option.isSome(keyword)) {
      pieces.push({ code: keyword.value, words: [], raw: text, start, end })
      continue
    }
    open.push(token)
  }
  push(codeOf)
  return pieces
}

const TESTS = "T(?:[&|]T)*"
const PADS = "(?:[SI][;&])*"
/** One statement of a waiting loop's body: a sleep or padding, a test, or a test that leaves the loop. */
const STEP = ["[SI]", `${TESTS}(?=;)`, `${TESTS}(?:&[SI])*&B`, `${TESTS}\\|B`, `${TESTS}[&|]\\{${PADS}B;?\\}`, `i${TESTS};t${PADS}B;(?:e${PADS})?f`].join("|")
const BODY = new RegExp(`^(?:(?:${STEP})[;&])*$`)
/** Where a body leaves its loop: the tests, and what joins them to the leave. */
const LEAVING = new RegExp(`(${TESTS})(;t|[&|]\\{?)${PADS}B`, "g")
/** A line that is one loop: its set-up, runners, keyword, condition and body, and what follows. */
const ONE_LOOP = /^((?:\(|H(?:\|B)?[;&]|[SI][;&])*)(R?\(*)([wu])([^d]*)d([^D]*)D(Q?\)*(?:[;&|][^XRwudD]*)?)$/

/** A condition as shell text, and whether an operator joins it. */
interface Condition {
  readonly text: string
  readonly joined: boolean
}

const conditionOf = (pieces: ReadonlyArray<Piece>): Condition => ({ text: pieces.map((piece) => piece.raw).join(" "), joined: pieces.length > 1 })
const grouped = (condition: Condition) => {
  if (condition.joined) return `{ ${condition.text}; }`
  return condition.text
}
const negated = (condition: Condition): Condition => {
  if (!condition.joined && condition.text.startsWith("! ")) return { text: condition.text.slice(2), joined: false }
  return { text: `! ${grouped(condition)}`, joined: false }
}
/** A word quoted for a shell. */
const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

/** A set-up command's steps without its runners: each assignment, then the command. */
const setupOf = (piece: Piece): ReadonlyArray<string> => {
  const tokens = tokensOf(piece.raw)
  const runners = piece.words.length - commandRest(piece.words).length
  const assigned = tokens.slice(0, runners).filter((token) => ASSIGNMENT.test(token.text)).map((token) => piece.raw.slice(token.start, token.end))
  return [...assigned, ...Arr.map(Option.toArray(Arr.get(tokens, runners)), (command) => piece.raw.slice(command.start))]
}

/** A line's one loop, in pieces: what stands before it, its keyword, condition and body, and what follows. */
interface OneLoop {
  readonly before: ReadonlyArray<Piece>
  readonly until: boolean
  readonly condition: ReadonlyArray<Piece>
  readonly body: ReadonlyArray<Piece>
  readonly rest: ReadonlyArray<Piece>
}

const codesOf = (pieces: ReadonlyArray<Piece>) => pieces.map((piece) => piece.code).join("")

/** The one loop a line is, if it is one. */
const oneLoopOf = (pieces: ReadonlyArray<Piece>): Option.Option<OneLoop> =>
  Option.map(Option.fromNullishOr(ONE_LOOP.exec(codesOf(pieces))), ([, setup = "", runner = "", keyword = "", condition = "", body = ""]) => {
    const conditionAt = setup.length + runner.length + 1
    const bodyAt = conditionAt + condition.length + 1
    const restAt = bodyAt + body.length + 1
    return {
      before: pieces.slice(0, conditionAt - 1),
      until: keyword === "u",
      condition: pieces.slice(conditionAt, bodyAt - 1),
      body: pieces.slice(bodyAt, restAt - 1),
      rest: pieces.slice(restAt),
    }
  })

const TEST_CONDITION = new RegExp(`^${TESTS};$`)

/** Whether a loop's condition never ends it: true, :, until false, or a sleep. */
const isEndless = (loop: OneLoop) => {
  const codes = codesOf(loop.condition)
  const name = Option.getOrElse(Option.flatMap(Arr.head(loop.condition), (piece) => Arr.head(piece.words)), () => "")
  if (loop.until) return codes === "I;" && name === "false"
  return codes === "S;" || (codes === "I;" && (name === "true" || name === ":"))
}

/** The conditions that end a waiting loop, its own and its body's; none when the loop does more than wait. */
const endsOf = (loop: OneLoop): ReadonlyArray<Condition> => {
  const body = codesOf(loop.body)
  const tested = TEST_CONDITION.test(codesOf(loop.condition))
  if (!BODY.test(body) || !(tested || isEndless(loop))) return []
  const tests = conditionOf(loop.condition.slice(0, -1))
  const leaves = Arr.map([...body.matchAll(LEAVING)], (leave) => {
    const [, run = "", join = ""] = leave
    const found = conditionOf(loop.body.slice(leave.index, leave.index + run.length))
    if (join.startsWith("|")) return negated(found)
    return found
  })
  if (!tested) return leaves
  if (loop.until) return [tests, ...leaves]
  return [negated(tests), ...leaves]
}

/** Any of these conditions, as one. */
const anyOf = (ends: Arr.NonEmptyReadonlyArray<Condition>): Condition => {
  if (ends.length === 1) return Arr.headNonEmpty(ends)
  return { text: ends.map(grouped).join(" || "), joined: true }
}

/** What to do once the wait is over: go on with the commands after the loop. */
const noteOf = (line: string, rest: ReadonlyArray<Piece>) => {
  const after = Arr.dropWhile(rest, (piece) => /[Q);&|]/.test(piece.code))
  const span = Option.all([Arr.head(after), Arr.findLast(after, (piece) => !/[);]/.test(piece.code))])
  return Option.match(span, { onNone: () => "The file wait is over: go on.", onSome: ([first, last]) => `The file wait is over: go on with ${line.slice(first.start, last.end)}` })
}

/** A monitor's script as its /bin/sh runs it, which need not know [[. */
const shellOf = (script: string) => {
  if (script.includes("[[")) return `bash -c ${quoted(script)}`
  return script
}

/**
 * The file wait a command is: one while/until loop whose condition and body hold only sleeps, padding and file tests,
 * with nothing around it but set-up, padding and prints of files. A loop or a line that does any other work is none.
 */
export const fileWaitOf = (run: { readonly command: string; readonly workdir?: string }): Option.Option<FileWait> => {
  const line = unwrapped(run.command)
  return Option.flatMap(oneLoopOf(piecesOf(line)), (loop) => {
    const ends = endsOf(loop)
    const sleeps = [...loop.condition, ...loop.body].filter((piece) => piece.code === "S")
    // A script's own arguments ($1) are gone once it is unwrapped.
    if (!Arr.isReadonlyArrayNonEmpty(ends) || sleeps.length === 0 || ends.some((end) => /\$\{?[\d@*#]/.test(end.text))) return Option.none()
    const steps = [
      ...Arr.map(Option.toArray(Option.fromUndefinedOr(run.workdir)), (dir) => `cd ${quoted(dir)}`),
      ...loop.before.filter((piece) => piece.code === "H" || piece.code === "R").flatMap(setupOf),
      grouped(anyOf(ends)),
      `echo ${FILE_WAIT_MARK}`,
    ]
    return Option.some({
      command: shellOf(steps.join(" && ")),
      seconds: sleeps.reduce((total, piece) => total + sleepSeconds(commandRest(piece.words)[1] ?? ""), 0),
      bound: Arr.head(Arr.getSomes(loop.before.map((piece) => boundOf(piece.words)))),
      note: noteOf(line, loop.rest),
    })
  })
}

/** What a command runs: a poll when it sleeps POLL_MIN_SECONDS or more and looks after (or loops). */
const kindOfCommand = (command: string): RunKind => {
  const plain = plainOf(command)
  // Segments at even indexes, each followed by its separator.
  const parts = plain.split(/(&&|\|\||[;|&\n])/)
  let seconds = 0
  let looked = false
  let loops = false
  let detached = false
  let looks = false
  let watch = Option.none<number>()
  let endless = Option.none<number>()
  /** The loops open at this segment, and what the segments inside loops did: slept, looked, looked at a PID, worked. */
  let depth = 0
  const loop = { seconds: 0, looked: false, pid: false, worked: false }
  /** Each segment's command name. */
  const names: Array<string> = []
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1) continue
    const words = wordsOf(part)
    const segment = segmentOf(words)
    if (segment.opens) {
      loops = true
      depth += 1
    }
    if (words.some((word) => DETACHERS.has(word)) || Option.exists(Arr.get(parts, index + 1), (next) => next === "&")) detached = true
    Option.map(segment.name, (word) => names.push(word))
    seconds += segment.slept
    looks ||= segment.looks
    if (Option.isSome(segment.watches)) watch = segment.watches
    if (Option.isSome(segment.endless)) endless = segment.endless
    if (segment.looks && (seconds > 0 || loops)) looked = true
    if (depth > 0) {
      loop.seconds += segment.slept
      loop.looked ||= segment.looks
      loop.pid ||= segment.pidLooks
      loop.worked ||= segment.works
    }
    if (segment.closes) depth = Math.max(0, depth - 1)
  }
  return kindOfRun({ seconds, looked, loops, detached, looks, watch, endless, names, loop })
}

/** What one command's segments run, by what they slept, looked at, looped, detached and named, and what its loops did. */
const kindOfRun = (run: {
  readonly seconds: number
  readonly looked: boolean
  readonly loops: boolean
  readonly detached: boolean
  readonly looks: boolean
  readonly watch: Option.Option<number>
  readonly endless: Option.Option<number>
  readonly names: ReadonlyArray<string>
  readonly loop: { readonly seconds: number; readonly looked: boolean; readonly pid: boolean; readonly worked: boolean }
}): RunKind => {
  const { seconds, loop } = run
  const polls = loop.looked && !loop.worked && loop.seconds >= POLL_MIN_SECONDS
  // Work started in the background and looked at once runs; a loop polling its PID holds the turn as any PID poll does.
  if (run.detached && polls && loop.pid) return { is: "loop", seconds: loop.seconds, form: "started" }
  if (run.detached) return OTHER
  if (Option.isSome(run.endless)) return { is: "loop", seconds: run.endless.value, form: "watch" }
  if (Option.isSome(run.watch)) return { is: "loop", seconds: run.watch.value }
  if (polls) return { is: "loop", seconds: loop.seconds }
  if (run.looked && seconds >= POLL_MIN_SECONDS) return { is: "poll", seconds, loops: run.loops }
  if (run.names.every((name) => name === "sleep" || IDLE.has(name)) && seconds >= POLL_MIN_SECONDS) return { is: "sleep", seconds }
  if (run.looks && seconds === 0 && !run.loops) return { is: "look" }
  return OTHER
}

/** How long after a poll another counts as its repeat: LOOK_WINDOW_MS, or twice the sleep when that is longer. */
export const repeatWindow = (seconds: number) => Math.max(LOOK_WINDOW_MS, 2 * seconds * 1_000)

/** The last poll of a session: when it ended, in which turn, and how long it slept. */
interface PollSeen extends Moment, Poll {}

/** A poll ending `at` in `turn` that repeats `prior` (the same turn, or started within `repeatWindow` of its end) ends the turn. */
export const decidePoll = (prior: Option.Option<Moment>, poll: Poll, at: number, turn: number): Verdict => {
  if (Option.exists(prior, (last) => last.turn === turn || at - poll.seconds * 1_000 - last.at <= repeatWindow(poll.seconds))) return "end-turn"
  return "answer"
}

/**
 * The poll one shell call completes, given the bare sleep just before it (`prior`): its own sleep-then-look; a look
 * after a bare sleep in the same turn; a bare sleep after one in the same turn or within `repeatWindow`.
 */
const foundOf = (kind: RunKind, prior: Option.Option<PollSeen>, turn: number, at: number): Option.Option<Poll> => {
  const sleptBefore = (counts: (last: PollSeen) => boolean) => Option.map(Option.filter(prior, counts), (last): Poll => ({ seconds: last.seconds }))
  if (kind.is === "poll" || kind.is === "loop") return Option.some({ seconds: kind.seconds })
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
    /**
     * A foreground shell call about to run, judged before it sleeps: a wait-until loop is refused at once, and so is a
     * foreground sleep of LOOK_POLL_SECONDS or more (alone, or beside only idle commands) and a sleep of
     * LOOK_POLL_SECONDS or more and then a look outside a loop; a background PID-watcher loop and a background
     * loop that only waits for a file are refused at once; a sleep or a sleep-then-look that repeats the session's last poll or bare sleep (the same turn, or starting within
     * `repeatWindow` of its end) is refused before it sleeps. The refusal's words, or none.
     */
    refuse: (sessionID: string, input: Schema.Json, at: number): Option.Option<string> => {
      const kind = kindOf(input)
      if (kind.is === "pid-watch") return Option.some(pidWatchRefusedText())
      if (kind.is === "file-wait") return Option.some(fileWaitRefusedText(kind.wait))
      if (kind.is === "loop") {
        const wait = Option.flatMap(decodeRun(input), fileWaitOf)
        return Option.some(Option.match(wait, { onNone: () => loopRefusal(kind), onSome: (found) => fileLoopRefusedText(kind.seconds, found) }))
      }
      if (kind.is !== "poll" && kind.is !== "sleep") return Option.none()
      const turn = turnOf(sessionID)
      const lasts = Arr.getSomes([Option.fromUndefinedOr(polls.get(sessionID)), Option.fromUndefinedOr(slept.get(sessionID))])
      const repeated = Arr.findFirst(lasts, (last) => last.turn === turn || at - last.at <= repeatWindow(Math.max(kind.seconds, last.seconds)))
      if (Option.isSome(repeated)) return Option.some(pollRefusedText(repeated.value))
      if (kind.is === "sleep" && kind.seconds >= LOOK_POLL_SECONDS) return Option.some(sleepRefusedText(kind.seconds))
      if (kind.is === "poll" && !kind.loops && kind.seconds >= LOOK_POLL_SECONDS) return Option.some(lookPollRefusedText(kind.seconds))
      return Option.none()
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
