// What the wakes say. The fire's message, which the model reads: what fired,
// the note verbatim, when it was set, and how late it went (a fire due while
// no OpenCode server ran goes when one starts, and says so). The transcript
// draws its description as one notice row. Also the tools' receipts and the
// listing the agent reads after a handoff, and the letter a latch that could
// not open leaves its parent.
import { FLEET_UNAVAILABLE, fleetHeld } from "@dotfiles/decider/hold-reason"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { Array as Arr, Match, Option, type Schema } from "effect"
import type { HeldStarts } from "./fleet-hold.ts"
import { type JobSpec, type Launched, LOG_TAIL, type Run } from "./job.ts"
import { dispositionOfExit, type JobEvent } from "./job-event.ts"
import type { Latch } from "./latch.ts"
import { type Alarm, type Check, dueOf, type Entry, type Fired, type Fresh, type Job, type LastCheck, type Mode, type Monitor, type Notice, type Repeat } from "./wake.ts"

/** A fire as the session reads it. */
export interface Letter {
  readonly text: string
  readonly description: string
  readonly metadata: Readonly<Record<string, Schema.Json>>
}

/** A fire this much past its time or more says it went late. */
export const LATE_MS = 60_000
/** The most of a monitor's last output its message carries. */
export const OUTPUT_TAIL = 2000
/** How much of the note the transcript's row keeps. */
export const LINE_NOTE = 60
/** The most of another session's alarm note `wake_list` names. */
export const FOREIGN_NOTE = 80

/** A span as a person reads it: `45s`, `14m`, `2h 5m`, `3d 4h`. */
export const durationOf = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`
}

/** The text on one line, at most `max` characters, `…` where it was cut. */
export const excerpt = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim()
  const chars = [...flat]
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(0, max - 1)).join("").trimEnd()}…`
}

/** The end of `text`, at most `max` characters, `…` where it was cut. */
export const tailOf = (text: string, max = OUTPUT_TAIL): string => {
  const trimmed = text.trim()
  const chars = [...trimmed]
  return chars.length <= max ? trimmed : `…${chars.slice(chars.length - max).join("")}`
}

/** How late a fire for `tick` went at `firedAt`; undefined when on time. */
export const lateBy = (tick: number, firedAt: number): number | undefined => (firedAt - tick >= LATE_MS ? firedAt - tick : undefined)

const lateLine = (what: string, tick: number, firedAt: number): ReadonlyArray<string> => {
  const late = lateBy(tick, firedAt)
  return late === undefined
    ? []
    : [`It ${what} ${durationOf(late)} late: no OpenCode server was running at ${formatNotificationTime(tick)}, so it went when one started.`]
}

const noticeLine = (entry: Fired): ReadonlyArray<string> =>
  entry.mode === "notify" ? ["This is a notice: it started no turn, and you are reading it at your next one."] : []

const metadataOf = (entry: Fired, tick: number, firedAt: number, extra: Record<string, Schema.Json>): Record<string, Schema.Json> => ({
  source: "wake",
  id: entry.id,
  kind: entry.kind,
  mode: entry.mode,
  setAt: entry.setAt,
  tick,
  firedAt,
  lateMs: Math.max(0, firedAt - tick),
  ...extra,
})

const rowOf = (head: string, tick: number, firedAt: number, note: string): string => {
  const late = lateBy(tick, firedAt)
  return [head, ...(late === undefined ? [] : [`${durationOf(late)} late`]), excerpt(note, LINE_NOTE)].join(" · ")
}

/** The message an alarm's fire for `tick` carries; `next` is a repeat's next due time. */
export const alarmLetter = (alarm: Alarm, tick: number, firedAt: number, next?: number): Letter => ({
  text: [
    `⏰ Wake ${alarm.id} fired: the alarm you set at ${formatNotificationTime(alarm.setAt)}, due ${formatNotificationTime(tick)}.`,
    ...lateLine("fired", tick, firedAt),
    ...noticeLine(alarm),
    ...(next === undefined || alarm.everySeconds === undefined
      ? []
      : [`It repeats every ${durationOf(alarm.everySeconds * 1000)}; the next is due ${formatNotificationTime(next)}. Cancel it with wake_cancel({ id: "${alarm.id}" }) once its work is done.`]),
    `Note: ${alarm.note}`,
  ].join("\n"),
  description: rowOf(alarm.mode === "notify" ? `notice ${alarm.id}` : `wake ${alarm.id}`, tick, firedAt, alarm.note),
  metadata: metadataOf(alarm, tick, firedAt, {}),
})

/** How a monitor ended: its check matched, or its deadline came first. */
export type Outcome = "matched" | "timed-out"

/** One wake of a batch: its own letter (as it would come alone), what it is, and the time it fired for. */
export interface BatchPart {
  readonly id: string
  readonly kind: "alarm" | "monitor"
  readonly mode: Mode
  readonly tick: number
  readonly letter: Letter
}

/**
 * The message the wakes due together carry (mods/wake/SPEC.md, BATCH): one alone is its own letter, byte for byte;
 * more say how many came due together, then each in the order they were due, with how late it is and its own letter
 * (its note verbatim). The transcript's row counts them; the metadata is the first one's, with `count` and `rows`
 * (each one's id, kind, mode, firedAt and lateMs) for whatever reads them.
 */
export const batchLetter = (parts: readonly [BatchPart, ...ReadonlyArray<BatchPart>], firedAt: number): Letter => {
  const [first] = parts
  if (parts.length === 1) return first.letter
  const count = parts.length
  const lateness = (part: BatchPart) =>
    Option.match(Option.fromUndefinedOr(lateBy(part.tick, firedAt)), { onNone: () => "on time", onSome: (late) => `${durationOf(late)} late` })
  return {
    text: [
      `⏰ ${count} wakes came due together; each follows in the order it was due.`,
      ...parts.flatMap((part, index) => ["", `${index + 1} of ${count}: ${part.kind} ${part.id}, ${lateness(part)}.`, part.letter.text]),
    ].join("\n"),
    description: `${count} wakes due together · ${parts.map((part) => part.id).join(", ")}`,
    metadata: {
      ...first.letter.metadata,
      count,
      rows: parts.map((part) => ({ id: part.id, kind: part.kind, mode: part.mode, firedAt, lateMs: Math.max(0, firedAt - part.tick) })),
    },
  }
}

/** How many characters of a monitor's newest output line `wake_list` shows: as many as the dock's Monitors tab. */
export const LINE_OUTPUT = 48

/** A monitor's newest check as one line: its last line with text, cut as the dock's Monitors tab cuts it. */
export const lastLine = (last: Option.Option<LastCheck>): string =>
  Option.match(last, {
    onNone: () => "not checked yet",
    onSome: (check) =>
      Option.match(
        Arr.findLast(
          check.output.split(/\r?\n/).map((each) => each.trim()),
          (each) => each !== "",
        ),
        { onNone: () => `exit ${check.exitCode}, no output`, onSome: cutLine },
      ),
  })

/** A line cut to `LINE_OUTPUT` characters, an ellipsis ending one that was longer. */
const cutLine = (line: string) => {
  if (line.length <= LINE_OUTPUT) return line
  return `${line.slice(0, LINE_OUTPUT - 1)}…`
}

/** The message a monitor's end carries: how it ended, after how many checks, the note, and the last output's tail. */
export const monitorLetter = (monitor: Monitor, outcome: Outcome, checks: number, last: Check | undefined, firedAt: number): Letter => {
  if (monitor.repeat !== undefined) return repeatLetter(monitor, monitor.repeat, outcome, checks, last, firedAt)
  const done = monitor.until === undefined ? "exited 0" : `printed a match for /${monitor.until}/`
  const head =
    outcome === "matched"
      ? `⏰ Monitor ${monitor.id} matched: \`${monitor.command}\` ${done} after ${checks} ${checks === 1 ? "check" : "checks"}.`
      : `⏰ Monitor ${monitor.id} timed out: \`${monitor.command}\` never ${done} in ${checks} ${checks === 1 ? "check" : "checks"}; its deadline was ${formatNotificationTime(monitor.deadline)}.`
  const output = last === undefined ? "" : tailOf([last.stdout, last.stderr].filter((part) => part.trim() !== "").join("\n"))
  return {
    text: [
      head,
      `You set it at ${formatNotificationTime(monitor.setAt)} to check every ${durationOf(monitor.intervalSeconds * 1000)} in ${monitor.cwd}.`,
      ...(outcome === "timed-out" ? lateLine("gave up", monitor.deadline, firedAt) : []),
      ...noticeLine(monitor),
      `Note: ${monitor.note}`,
      ...(last === undefined ? [] : [`Last output (exit ${last.timedOut ? "none: the check ran out of time" : last.exitCode}):`, output === "" ? "(none)" : output]),
    ].join("\n"),
    description: rowOf(`monitor ${monitor.id} ${outcome === "matched" ? "matched" : "timed out"}`, outcome === "matched" ? firedAt : monitor.deadline, firedAt, monitor.note),
    metadata: metadataOf(monitor, outcome === "matched" ? firedAt : monitor.deadline, firedAt, { outcome, checks }),
  }
}

/** How much of a repeating monitor's command its letter names. */
export const LINE_COMMAND = 80

/**
 * A repeating monitor's fire, kept short since it comes again: what it saw
 * (`matched`, `changed`) or that it ended at its deadline, which fire this is,
 * the note, and the last output's tail; the command only as an excerpt.
 */
const repeatLetter = (monitor: Monitor, repeat: Repeat, outcome: Outcome, checks: number, last: Check | undefined, firedAt: number): Letter => {
  const fires = (monitor.fired ?? 0) + (outcome === "matched" ? 1 : 0)
  const saw = repeat === "change" ? "changed" : "matched"
  const head =
    outcome === "matched"
      ? `⏰ Monitor ${monitor.id} ${saw} (fire ${fires}): \`${excerpt(monitor.command, LINE_COMMAND)}\`.`
      : `⏰ Monitor ${monitor.id} ended: its deadline ${formatNotificationTime(monitor.deadline)} passed after ${fires} ${fires === 1 ? "fire" : "fires"}; \`${excerpt(monitor.command, LINE_COMMAND)}\`.`
  const output = last === undefined ? "" : tailOf([last.stdout, last.stderr].filter((part) => part.trim() !== "").join("\n"))
  return {
    text: [
      head,
      ...(outcome === "matched"
        ? [`It keeps checking every ${durationOf(monitor.intervalSeconds * 1000)} until ${formatNotificationTime(monitor.deadline)}; wake_cancel({ id: "${monitor.id}" }) stops it.`]
        : lateLine("ended", monitor.deadline, firedAt)),
      ...noticeLine(monitor),
      `Note: ${monitor.note}`,
      ...(last === undefined ? [] : [`Output (exit ${last.timedOut ? "none: the check ran out of time" : last.exitCode}):`, output === "" ? "(none)" : output]),
    ].join("\n"),
    description: rowOf(`monitor ${monitor.id} ${outcome === "matched" ? saw : "ended"}`, outcome === "matched" ? firedAt : monitor.deadline, firedAt, monitor.note),
    metadata: metadataOf(monitor, outcome === "matched" ? firedAt : monitor.deadline, firedAt, { outcome, checks, repeat, fires }),
  }
}

const repeatPhrase = (monitor: Monitor) =>
  monitor.repeat === "change" ? "fires each time its matching output changes" : "fires on each new match"

// ── Jobs ──

/** What a check, a wait, a kill or a job's letter reads of one job. */
export interface JobView {
  readonly spec: JobSpec
  readonly run: Run
  readonly log: string
  readonly unit?: string | undefined
  /** The log's last LOG_TAIL characters. */
  readonly logTail: string
  /** Progress lines not yet delivered (a letter), or the last ones (a check). */
  readonly progress: string
  /** Its end as a typed event, once it is over (none while it runs; absent from a view made elsewhere). */
  readonly event?: Option.Option<JobEvent>
}

/** The end's line: its kind, its run and its log's handle, as typed readers and the owner's `check` take them. */
const endLine = (event: JobEvent): string => `End: ${event.disposition} (generation ${event.generation}); log ${event.log}.`

const commandOf = (spec: JobSpec) => `\`${spec.command}\``

/** How the run stands, after the job's id: `exited 0 after 12m`, `is running (3m so far)`. */
export const runPhrase = (run: Run, now: number): string => {
  switch (run.state) {
    case "starting":
      return "is starting"
    case "running":
      return `is running (${durationOf(now - run.startedAt)} so far)`
    case "lost":
      return `was lost: ${run.why}`
    case "ended": {
      const took = durationOf(run.exit.endedAt - run.exit.startedAt)
      if (run.exit.timedOut) return `was stopped at its timeout after ${took}`
      if (run.exit.killed) return `was killed after ${took}`
      if (run.exit.disposition === "spawn-failed") return `could not start its command (exit ${run.exit.exitCode ?? "none"})`
      if (run.exit.exitCode === null) return `was ended by ${run.exit.signal ?? "a signal"} after ${took}`
      return `exited ${run.exit.exitCode} after ${took}`
    }
  }
}

/** The short form for a transcript row. */
const runWord = (run: Run): string =>
  Match.value(run).pipe(
    Match.discriminator("state")("ended", (ended) =>
      Match.value(dispositionOfExit(ended.exit)).pipe(
        Match.when("timed-out", () => "timed out"),
        Match.when("cancelled", () => "killed"),
        Match.when("spawn-failed", () => "did not start"),
        Match.when("signalled", () => `ended by ${ended.exit.signal ?? "a signal"}`),
        Match.orElse(() => `exited ${ended.exit.exitCode}`),
      ),
    ),
    Match.orElse((other) => other.state),
  )

const whereLine = (view: JobView): string => {
  const ran = view.run.state === "ended" ? ` from ${formatNotificationTime(view.run.exit.startedAt)} to ${formatNotificationTime(view.run.exit.endedAt)}` : ""
  return `It ran in ${view.spec.cwd}${ran}. Log: ${view.log}${view.unit === undefined ? "" : ` (systemd unit ${view.unit})`}.`
}

const bodyOf = (view: JobView): ReadonlyArray<string> => [
  ...(view.progress === "" ? [] : ["Progress ($JOB_DRIP):", view.progress]),
  `Log tail:`,
  view.logTail.trim() === "" ? "(empty)" : tailOf(view.logTail, LOG_TAIL),
]

/** The tick a job's letter is for: when it ended, or the fire's time when it was lost. */
export const jobTick = (run: Run, firedAt: number): number => (run.state === "ended" ? run.exit.endedAt : firedAt)

/** The message a job's end carries: how it ended and after how long, where, how late, the note, its progress and the log's tail. */
export const jobLetter = (job: Job, view: JobView, firedAt: number): Letter => {
  const tick = jobTick(view.run, firedAt)
  const late = lateBy(tick, firedAt)
  return {
    text: [
      `⏰ Job ${job.id} ${runPhrase(view.run, firedAt)}: ${commandOf(view.spec)}.`,
      whereLine(view),
      ...Option.toArray(Option.map(view.event ?? Option.none(), endLine)),
      ...(late === undefined ? [] : [`It ended ${durationOf(late)} before this letter: no OpenCode server was running then, so it went when one started.`]),
      `Note: ${job.note}`,
      ...bodyOf(view),
    ].join("\n"),
    description: rowOf(`job ${job.id} ${runWord(view.run)}`, tick, firedAt, job.note),
    metadata: metadataOf(job, tick, firedAt, {
      state: view.run.state,
      ...(view.run.state === "ended" ? { exitCode: view.run.exit.exitCode, timedOut: view.run.exit.timedOut, killed: view.run.exit.killed } : {}),
      ...Option.match(view.event ?? Option.none(), { onNone: () => ({}), onSome: (event) => ({ event: { ...event } }) }),
    }),
  }
}

/** Progress a running job wrote, delivered without starting a turn. */
export const dripLetter = (job: Job, lines: string, firedAt: number): Letter => ({
  text: [`⏰ Job ${job.id} progress (still running: ${commandOf(job)}):`, lines, "This started no turn; the job's end will."].join("\n"),
  description: `job ${job.id} · ${excerpt(lines.split("\n").at(-1) ?? "", LINE_NOTE)}`,
  metadata: { source: "wake", id: job.id, kind: "job", mode: "notify", setAt: job.setAt, tick: firedAt, firedAt, lateMs: 0, progress: true },
})

/** What starting a job answers: its id and log first, then how it runs and what comes back. */
export const jobReceipt = (job: Job, launched: Launched): string =>
  [
    `Job ${job.id} started. Log: ${launched.log}`,
    `It runs ${commandOf(job)} in ${job.cwd} ${launched.how === "systemd" ? `as the systemd user unit ${launched.unit ?? ""}` : "in its own process group"}${
      job.heavy ? ", niced" : ""
    }, outside the OpenCode server, so it outlives a restart; it is stopped if still running after ${durationOf(job.timeoutSeconds * 1000)}.`,
    ...(launched.warning === undefined ? [] : [launched.warning]),
    `Lines it appends to $JOB_DRIP (${launched.drip}) reach you as progress at most once a minute, without starting a turn.`,
    `When it ends, a letter with its exit code, duration, log tail and your note starts a turn here, once. End your turn now unless there is other work; do not poll it. job({ action: "park", id: "${job.id}" }) answers at once: its end if it is over (then no letter follows), else that it runs. A subagent waits with job({ action: "wait", id: "${job.id}" }), since its turn's end hands back to its parent.`,
  ].join("\n")

/** What `check`, `wait`, `park` and `kill` answer. */
export const jobReport = (view: JobView, now: number, said: ReadonlyArray<string> = []): string =>
  [
    `Job ${view.spec.id} ${runPhrase(view.run, now)}: ${commandOf(view.spec)}.`,
    whereLine(view),
    ...Option.toArray(Option.map(view.event ?? Option.none(), endLine)),
    ...said,
    `Note: ${view.spec.note}`,
    ...bodyOf(view),
  ].join("\n")

/** What `list` answers: this session's jobs still kept, and how each stands. */
export const jobListing = (jobs: ReadonlyArray<{ readonly job: Job; readonly run: Run; readonly held: Option.Option<string> }>, now: number): string =>
  jobs.length === 0
    ? "No jobs are running or waiting to report in this session."
    : [
        `Jobs (${jobs.length}):`,
        ...jobs.map(
          ({ job, run, held }) =>
            `- ${job.id}: ${runPhrase(run, now)} · ${commandOf(job)} in ${job.cwd} · note: ${excerpt(job.note, LINE_NOTE)}${Option.match(held, { onNone: () => "", onSome: (call) => ` · its end held, unconfirmed, by call ${call}` })}`,
        ),
      ].join("\n")

/** The first prompt of the session a `newSession` alarm starts: what it was asked to do, and where that came from. */
export const freshPrompt = (alarm: Alarm, fresh: Fresh, tick: number, firedAt: number): string =>
  [
    fresh.prompt,
    "",
    `(Started by wake ${alarm.id}, set at ${formatNotificationTime(alarm.setAt)} in session ${alarm.sessionID}, due ${formatNotificationTime(tick)}.${
      lateBy(tick, firedAt) === undefined ? "" : ` It went ${durationOf(firedAt - tick)} late: no OpenCode server was running at its time.`
    } Its note: ${alarm.note})`,
  ].join("\n")

/** What a latch that will not open tells its parent: which subagent, and why it did not start. */
export const latchFailedLetter = (latch: Latch, message: string, now: number): Letter => ({
  text: [
    `⏰ Latch ${latch.id} could not start its subagent: ${message}`,
    `The ${latch.subagent.agent} subagent "${latch.subagent.description}" (sessionID: ${latch.child}) latched at ${formatNotificationTime(latch.setAt)}, held by ${holdOf(latch)}; it did not start.`,
    "Call subagent again if the work is still wanted.",
  ].join("\n"),
  description: `latch ${latch.id} failed · ${excerpt(latch.subagent.description, LINE_NOTE)}`,
  metadata: { source: "wake", id: latch.id, kind: "latch", mode: "wake", setAt: latch.setAt, tick: now, firedAt: now, lateMs: 0, child: latch.child },
})

/** Told the parent once when another withdrew its latched start: who, and that it never runs. */
export const latchWithdrawnLetter = (latch: Latch, by: string, now: number): Letter => ({
  text: [
    `⏰ Latch ${latch.id} was withdrawn by ${by}: its subagent will not start.`,
    `The ${latch.subagent.agent} subagent "${latch.subagent.description}" (sessionID: ${latch.child}) latched at ${formatNotificationTime(latch.setAt)}, held by ${holdOf(latch)}; it never ran.`,
    "Do not start it again unless you are asked to.",
  ].join("\n"),
  description: `latch ${latch.id} withdrawn by ${by} · ${excerpt(latch.subagent.description, LINE_NOTE)}`,
  metadata: { source: "wake", id: latch.id, kind: "latch", mode: "wake", setAt: latch.setAt, tick: now, firedAt: now, lateMs: 0, child: latch.child },
})

/** Told the parent once when another moved its latched start to another model. */
export const latchRemodelledLetter = (latch: Latch, by: string, now: number): Letter => ({
  text: [
    `⏰ Latch ${latch.id} was moved to ${latch.subagent.model ?? "its default model"} by ${by}: it is decided on that model now.`,
    `The ${latch.subagent.agent} subagent "${latch.subagent.description}" (sessionID: ${latch.child}) reports to you as before.`,
  ].join("\n"),
  description: `latch ${latch.id} moved to ${latch.subagent.model ?? "its default model"} by ${by} · ${excerpt(latch.subagent.description, LINE_NOTE)}`,
  metadata: { source: "wake", id: latch.id, kind: "latch", mode: "wake", setAt: latch.setAt, tick: now, firedAt: now, lateMs: 0, child: latch.child },
})

const holdOf = (latch: Latch) => {
  if (latch.reasonCode === FLEET_UNAVAILABLE) return "the fleet"
  return latch.hold === "sabbath" ? "the Sabbath" : "the pace"
}

const startsOf = (count: number) => {
  if (count === 1) return "1 subagent start"
  return `${count} subagent starts`
}
const fleetMetadata = (held: HeldStarts, now: number) =>
  ({ source: "wake", id: held.latch.id, kind: "latch", mode: "wake", setAt: held.since, tick: now, firedAt: now, lateMs: 0, child: held.latch.child })

/** Told a root while its subagents' starts wait on a silent peer: which peer, how many starts, since when, and what opens it. */
export const fleetHeldLetter = (held: HeldStarts, now: number): Letter => {
  const why = held.reasons.map((reason) => fleetHeld(FLEET_UNAVAILABLE, reason)).join("; ")
  return {
    text: [
      `⏰ ${startsOf(held.count)} below this session held since ${formatNotificationTime(held.since)} (${durationOf(now - held.since)}), ${why}.`,
      "No model request of theirs went out, and no time opens this hold. It opens when that peer of the launch agreement answers again, or on the owner's yes to go on without it: tell the owner.",
      "Each start is asked again by itself and runs once the hold opens; do not start it again. While it lasts you are told at most once an hour, and once when it opens.",
    ].join("\n"),
    description: `${startsOf(held.count)} held · ${excerpt(why, LINE_NOTE)}`,
    metadata: fleetMetadata(held, now),
  }
}

/** Told a root that knew of the hold once a start opened. */
export const fleetOpenLetter = (held: HeldStarts, now: number): Letter => {
  const why = held.reasons.map((reason) => fleetHeld(FLEET_UNAVAILABLE, reason)).join("; ")
  return {
    text: [
      `⏰ The hold on ${startsOf(held.count)} below this session is over (${why}; since ${formatNotificationTime(held.since)}, ${durationOf(now - held.since)}).`,
      "The launch agreement is had again: a start opened, and any other is asked again by itself.",
    ].join("\n"),
    description: `fleet hold over · ${excerpt(why, LINE_NOTE)}`,
    metadata: fleetMetadata(held, now),
  }
}

// ── Receipts ──

/** How many times, in words: once, or N times. */
const timesOf = (count: number) => Match.value(count).pipe(Match.when(1, () => "once"), Match.orElse((many) => `${many} times`))

const inOf = (at: number, now: number) => `${formatNotificationTime(at)} (in ${durationOf(at - now)})`

/** Said when the OS backstop could not be set: the entry still fires, but only while a server runs. */
export const unguarded = (reason: string) => `No OS backstop was set (${reason}): it fires only while an OpenCode server runs.`

/** What the `wake` tool answers. */
export const alarmReceipt = (alarm: Alarm, now: number, warning?: string): string =>
  [
    alarm.newSession === undefined
      ? `Alarm ${alarm.id} set: it ${alarm.mode === "notify" ? "leaves a notice for" : "wakes"} this session at ${inOf(alarm.dueAt, now)}${
          alarm.everySeconds === undefined ? "" : `, then every ${durationOf(alarm.everySeconds * 1000)} until you cancel it`
        }.`
      : `Alarm ${alarm.id} set: it starts a new session in ${alarm.newSession.directory} at ${inOf(alarm.dueAt, now)}${
          alarm.everySeconds === undefined ? "" : `, then every ${durationOf(alarm.everySeconds * 1000)} until you cancel it`
        }.`,
    ...(warning === undefined ? [] : [warning]),
    alarm.mode === "wake" && alarm.newSession === undefined
      ? "End your turn now unless there is other work: the alarm starts a new turn with your note."
      : `Cancel it with wake_cancel({ id: "${alarm.id}" }).`,
  ].join("\n")

/** What the `monitor` tool answers. */
export const monitorReceipt = (monitor: Monitor, now: number, warning?: string, raised: Option.Option<string> = Option.none()): string => {
  const more = [...Option.toArray(raised), ...Option.toArray(Option.fromUndefinedOr(warning))]
  return monitor.repeat === undefined ? onceReceipt(monitor, now, more) : repeatReceipt(monitor, now, more)
}

/** What a monitor's answer says when the interval asked was under the floor (`MIN_CHECK_EVERY_SECONDS`): it was raised, to what, from what. */
export const raisedWords = (monitor: Monitor, asked: number): string =>
  `It checks every ${durationOf(monitor.intervalSeconds * 1000)}, the floor for a monitor's checks: you asked for every ${durationOf(asked * 1000)}.`

const repeatReceipt = (monitor: Monitor, now: number, more: ReadonlyArray<string>): string =>
  [
    `Monitor ${monitor.id} set: it runs \`${excerpt(monitor.command, LINE_COMMAND)}\` in ${monitor.cwd} every ${durationOf(monitor.intervalSeconds * 1000)} and ${repeatPhrase(monitor)} (${
      monitor.until === undefined ? "a match: exit 0" : `a match: stdout matches /${monitor.until}/`
    }${monitor.repeat === "change" ? (monitor.seen === undefined ? "; the first match is the baseline" : "; it starts from the baseline given") : ""}), until ${inOf(monitor.deadline, now)}.`,
    ...more,
    `Each fire carries your note and the output's tail. End your turn now unless there is other work; wake_cancel({ id: "${monitor.id}" }) stops it.`,
  ].join("\n")

const onceReceipt = (monitor: Monitor, now: number, more: ReadonlyArray<string>): string =>
  [
    `Monitor ${monitor.id} set: it runs \`${monitor.command}\` in ${monitor.cwd} every ${durationOf(monitor.intervalSeconds * 1000)} until ${
      monitor.until === undefined ? "it exits 0" : `its stdout matches /${monitor.until}/`
    }, and gives up at ${inOf(monitor.deadline, now)}.`,
    ...more,
    monitor.mode === "wake"
      ? "End your turn now unless there is other work: the monitor starts a new turn with its last output and your note."
      : "Its result waits for your next turn, and the user sees it meanwhile.",
  ].join("\n")

/** What `wake_cancel` answers. */
export const cancelReceipt = (cancelled: ReadonlyArray<string>): string =>
  cancelled.length === 0 ? "Nothing was pending to cancel." : `Cancelled ${cancelled.join(", ")}.`

/** The prompt an alarm gives the session it starts, whole and on one line under the alarm's own. */
const promptLine = (starts: Option.Option<{ readonly prompt: string }>): string =>
  Option.match(starts, {
    onNone: () => "",
    onSome: ({ prompt }) => `\n  prompt: "${prompt.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`,
  })

/** Other sessions' pending alarms that start a session, as `wake_list` names them, or one line saying there are none. */
const foreignListing = (foreign: ReadonlyArray<Alarm>, now: number): ReadonlyArray<string> => {
  if (foreign.length === 0) return ["No other sessions' alarms that start a session are pending."]
  return [
    `Other sessions' alarms that start a session (${foreign.length}):`,
    ...foreign
      .toSorted((left, right) => left.dueAt - right.dueAt)
      .map(
        (entry) =>
          `- ${entry.id}: due ${inOf(entry.dueAt, now)} · session ${entry.sessionID} · note: ${excerpt(entry.note, FOREIGN_NOTE)} · not cancellable from here`,
      ),
  ]
}

const listingOf = (entry: Entry, now: number): string => {
  if (entry.kind === "latch")
    return [
      `- ${entry.id}: latch · the ${entry.subagent.agent} subagent "${entry.subagent.description}" (sessionID: ${entry.child})`,
      `held by ${holdOf(entry)}: ${entry.reason}`,
      `opens ${inOf(entry.opensAt, now)}`,
      ...Option.match(Option.fromUndefinedOr(entry.unasked), {
        onNone: () => (entry.recheckAt < entry.opensAt ? [`asked again ${inOf(entry.recheckAt, now)}`] : []),
        onSome: (unasked) => [
          `its opener could not be asked ${timesOf(unasked.count)} since ${formatNotificationTime(unasked.since)}: ${unasked.why}`,
          `asked again ${inOf(unasked.nextAt, now)}`,
        ],
      }),
    ].join(" · ")
  if (entry.kind === "job")
    return `- ${entry.id}: job · \`${entry.command}\` in ${entry.cwd} · started ${formatNotificationTime(entry.setAt)} · note: ${entry.note} · job({ action: "check", id: "${entry.id}" }) reads it`
  if (entry.kind === "alarm")
    return [
      `- ${entry.id}: alarm · ${entry.mode} · due ${inOf(entry.dueAt, now)}`,
      ...(entry.everySeconds === undefined ? [] : [`every ${durationOf(entry.everySeconds * 1000)}`]),
      ...(entry.newSession === undefined ? [] : [`starts a session in ${entry.newSession.directory}`]),
      `note: ${entry.note}`,
    ].join(" · ") + promptLine(Option.fromNullishOr(entry.newSession))
  return [
    `- ${entry.id}: monitor · ${entry.mode} · \`${entry.command}\` every ${durationOf(entry.intervalSeconds * 1000)}`,
    entry.until === undefined ? "until exit 0" : `until /${entry.until}/`,
    ...(entry.repeat === undefined ? [] : [`repeats: ${repeatPhrase(entry)}${entry.fired === undefined ? "" : `, ${entry.fired} so far`}`]),
    `${entry.repeat === undefined ? "gives up" : "ends"} ${inOf(entry.deadline, now)}`,
    ...Option.toArray(Option.map(Option.fromUndefinedOr(entry.last), (last) => `last: ${lastLine(Option.some(last))}`)),
    `note: ${entry.note}`,
  ].join(" · ")
}

/**
 * What `wake_list` answers: now, every pending entry of this session, the pending alarms of other sessions that start a
 * session (named but not cancellable from here), and the notices the session has not read.
 */
export const listing = (
  entries: ReadonlyArray<Entry>,
  notices: ReadonlyArray<Notice>,
  now: number,
  foreign: ReadonlyArray<Alarm> = [],
): string =>
  [
    `Now: ${formatNotificationTime(now)}. This lists this session's alarms, monitors and jobs only.`,
    entries.length === 0 ? "No alarms, monitors or latches pending." : `Pending (${entries.length}):`,
    ...entries.toSorted((left, right) => dueOf(left) - dueOf(right)).map((entry) => listingOf(entry, now)),
    ...foreignListing(foreign, now),
    ...(notices.length === 0 ? [] : [`Unread notices (${notices.length}), delivered to your next turn:`, ...notices.map((notice) => `- ${notice.wakeID}: ${notice.description}`)]),
  ].join("\n")
