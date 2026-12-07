// The wake tools as the agent sees them: their names, inputs and
// descriptions. The names take `_`, never `.`: a tool name with a dot is
// refused by Anthropic's API.
import { Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { DEFAULT_JOB_TIMEOUT_SECONDS, DEFAULT_WAIT_MS, MAX_JOB_TIMEOUT_SECONDS, MAX_WAIT_MS } from "./job.ts"
import {
  DEFAULT_INTERVAL_SECONDS,
  DEFAULT_REPEAT_TIMEOUT_SECONDS,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_REPEAT_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  MIN_CHECK_EVERY_SECONDS,
  MIN_EVERY_SECONDS,
  Mode,
  Repeat,
} from "./wake.ts"

export const NAMES = { wake: "wake", monitor: "monitor", cancel: "wake_cancel", list: "wake_list", job: "job" } as const

/**
 * The tools a wake's automation row calls (mods/wake/SPEC.md): Code Mode tools only an automation's own run may call,
 * by its row's arguments `{ wake, run }`. Each answers one line: what the row's run did.
 */
export const ROW_TOOLS = { fire: "wake_fire", check: "wake_check" } as const

export const RowInput = Schema.Struct({ wake: Schema.String, run: Schema.Literals(["fire", "check"]) })
export type RowInput = typeof RowInput.Type

export const FIRE_DESCRIPTION = "Internal to the wake tools: fires a pending alarm when its automation row runs. Only that row's run may call it."
export const CHECK_DESCRIPTION = "Internal to the wake tools: runs a monitor's check when its automation row runs. Only that row's run may call it."
/** What each row tool says of itself, by what it runs. */
export const ROW_DESCRIPTIONS = { fire: FIRE_DESCRIPTION, check: CHECK_DESCRIPTION } as const
/** What a row runs, each by its own tool. */
export const ROW_RUNS = ["fire", "check"] as const

const WakeMode = Mode.annotate({
  description: "`wake` (default): the fire starts a turn. `notify`: the fire waits for your next turn and is shown to the user meanwhile, without starting one.",
})

export const WakeInput = toolInput(Schema.Struct({
  afterSeconds: Schema.optional(Schema.Finite).annotate({ description: "Seconds from now until the alarm fires." }),
  at: Schema.optional(Schema.String).annotate({ description: "ISO 8601 time at which the alarm fires, e.g. 2026-11-05T14:30:00-05:00." }),
  everySeconds: Schema.optional(Schema.Finite).annotate({
    description: `Repeat every this many seconds after the first fire, until wake_cancel. At least ${MIN_EVERY_SECONDS}. Omit for one fire.`,
  }),
  mode: Schema.optional(WakeMode),
  note: Schema.String.annotate({ description: "What to check when the alarm fires, and what result means done. Arrives verbatim in the wake message." }),
  newSession: Schema.optional(
    Schema.Struct({
      directory: Schema.optional(Schema.String).annotate({ description: "Absolute path the new session works in. Default: this session's directory." }),
      prompt: Schema.String.annotate({ description: "The new session's first message: self-contained, since it starts with no context." }),
    }),
  ).annotate({ description: "Start a fresh session at the time instead of waking this one." }),
}))
export type WakeInput = typeof WakeInput.Type

export const MonitorInput = toolInput(Schema.Struct({
  command: Schema.String.annotate({
    description: "Command run by /bin/sh on every check, with no shell startup files. Without `until`, exit 0 means done (e.g. `gh run view 123 --exit-status`).",
  }),
  cwd: Schema.optional(Schema.String).annotate({ description: "Absolute working directory for the command. Default: this session's directory." }),
  intervalSeconds: Schema.optional(Schema.Finite).annotate({
    description: `Seconds between checks. Default ${DEFAULT_INTERVAL_SECONDS}, at least ${MIN_CHECK_EVERY_SECONDS}: a shorter interval is set to ${MIN_CHECK_EVERY_SECONDS}.`,
  }),
  until: Schema.optional(Schema.String).annotate({ description: "Regular expression; when it matches the command's stdout (multiline) the monitor is done." }),
  timeoutSeconds: Schema.optional(Schema.Finite).annotate({
    description: `Give up after this long and wake anyway (a repeat: stop watching, and say so). Default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAX_TIMEOUT_SECONDS}; with repeat default ${DEFAULT_REPEAT_TIMEOUT_SECONDS}, at most ${MAX_REPEAT_TIMEOUT_SECONDS}.`,
  }),
  mode: Schema.optional(WakeMode),
  note: Schema.String.annotate({ description: "What to do when the monitor wakes you. Arrives verbatim in the wake message." }),
  repeat: Schema.optional(Repeat).annotate({
    description:
      "Keep watching after a match instead of ending. `match`: wake on each new match (a match after a check that did not match). `change`: wake each time a matching check's stdout differs from the last one's; the first match is the baseline. Omit for one wake.",
  }),
}))
export type MonitorInput = typeof MonitorInput.Type

export const CancelInput = toolInput(Schema.Struct({
  id: Schema.optional(Schema.String).annotate({ description: "The alarm, monitor or notice to cancel. Omit to cancel every one of this session." }),
}))
export type CancelInput = typeof CancelInput.Type

export const ListInput = Schema.Struct({})

export const WAKE_DESCRIPTION = [
  "Set an alarm. When it fires, a wake message carrying your note starts a new turn in this session, even if no OpenCode server is running then (an OS job starts one). Use it to check on work that runs outside this session (CI, a deploy, a remote job) at a known time instead of polling, and for any later wake-up or reminder.",
  "- When you are waiting on something outside the session, set a wake with a note saying what to check, answer, and stop; do not poll in a loop.",
  "- The note is all the wake message carries, so name the command or URL to check and what result means done.",
  "- Pick afterSeconds from how fast the thing actually changes: one check after a CI run's usual length beats many short ones.",
  "- everySeconds makes the alarm repeat; each fire starts a turn, so cancel it with wake_cancel as soon as the work it checks on is done.",
  '- mode: "notify" is for a reminder the user should see now and you should read next time you run; it never starts a turn.',
  "- newSession starts a fresh session at that time with its prompt, for work that should not run in this one.",
].join("\n")

export const MONITOR_DESCRIPTION = [
  "Poll a command on an interval until it exits 0 (or its stdout matches `until`), then wake this session with a message carrying the last output and your note. Use it for CI runs, deploys, ports, files, or URLs that change on their own.",
  "- One monitor replaces a loop of shell checks: give the check as a command that exits 0 when done, or an `until` regex on its output, then answer and stop.",
  `- Set intervalSeconds to how fast the thing changes, at least ${MIN_CHECK_EVERY_SECONDS}s (a shorter one is set to ${MIN_CHECK_EVERY_SECONDS}s); a CI run needs a check every minute, not every second.`,
  "- The wake message carries the last output, so make the command print what you will need to decide the next step.",
  '- repeat watches something that changes more than once (several PRs\' review states, a queue): `repeat: "change"` wakes you each time the output changes, `repeat: "match"` on each new match; it keeps going until its timeout or wake_cancel. For pull requests prefer the pr tool\'s watch.',
  "- It runs while an OpenCode server runs; if none runs at its deadline, an OS job starts one to finish it.",
].join("\n")

export const CANCEL_DESCRIPTION =
  "Cancel a pending alarm or monitor by id, or every pending one of this session when no id is given. Use it when the thing you were waiting for is already done. A notice still shown to the user is dismissed the same way."

export const LIST_DESCRIPTION =
  "List the alarms and monitors pending in this session and the notices not yet read, with ISO times and the current time as `now`. Use it after a context handoff, or before you set a wake that may already exist."

export const JobAction = Schema.Literals(["run", "check", "park", "wait", "kill", "list"])

export const JobInput = toolInput(Schema.Struct({
  action: Schema.optional(JobAction).annotate({
    description:
      "`run` (default): start `command`. `check`: how job `id` stands, with its progress and log tail. `wait`: block up to `ms` for job `id` to end. `kill`: stop job `id`. `list`: this session's jobs.",
  }),
  command: Schema.optional(Schema.String).annotate({ description: "For run: the command, run by /bin/sh with no shell startup files. Its stdout and stderr go to the job's log." }),
  cwd: Schema.optional(Schema.String).annotate({ description: "For run: absolute working directory. Default: this session's directory." }),
  note: Schema.optional(Schema.String).annotate({
    description: "For run: what to do when the job ends, and what result means success. Arrives verbatim in the letter that wakes you.",
  }),
  heavy: Schema.optional(Schema.Boolean).annotate({ description: "For run: a CPU-heavy command (a build, a full test suite), recorded on the job; it runs as written, as every job does." }),
  timeoutSeconds: Schema.optional(Schema.Finite).annotate({
    description: `For run: stop the command past this long. Default ${DEFAULT_JOB_TIMEOUT_SECONDS}, at most ${MAX_JOB_TIMEOUT_SECONDS}.`,
  }),
  id: Schema.optional(Schema.String).annotate({ description: "For actions on one job: its id." }),
  ms: Schema.optional(Schema.Finite).annotate({ description: `For wait: how long to wait. Default ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}.` }),
}))
export type JobInput = typeof JobInput.Type

export const JOB_DESCRIPTION = [
  "Run a long command (a build, a test suite, a benchmark, a deploy) as a job outside the OpenCode server, so it survives a server restart. When it ends, a letter with its exit code, duration, log tail and your note starts a turn in this session, even if it ended while no server ran.",
  "- Use it instead of a background shell, nohup, setsid or systemd-run for anything that runs longer than a few minutes, and instead of polling with ps or pgrep: the end letter is the check.",
  "- After run, end your turn unless other work remains. A subagent, whose turn's end hands back to its parent, uses action wait.",
  "- The note is all the letter carries besides the log tail: say what to check and what result means done.",
  "- The command can append progress lines to the file named by $JOB_DRIP; they reach you at most once a minute without starting a turn.",
  "- Set heavy for CPU-heavy commands. Stop one you no longer need with action kill; list shows this session's jobs after a handoff.",
].join("\n")
