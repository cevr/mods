// A session's jobs as Prime shows them, plain values. A job is either source of
// a long command: a wake-mod job (tools.job, run outside the server, read over
// the wake mod's `jobs` RPC, opencode/jobs.ts) or a shell the host's shell
// registry lists for the session (a background shell, a handle, a kernel
// cell's own shell call). Both are one list (`jobRows`) behind one tab, the
// dock's Jobs tab (tui/jobs.tsx): one row each, running first, the caret's
// one's log tail under the rows. The dock's line (`dockSegments`) counts the
// running rows of that list as its job item (`2 jobs`), and its tabs are its
// segments: no tab the line does not name, no item that opens no tab.
import { duration } from "@dotfiles/opencode-subagents/line"
import { Option } from "effect"
import { plural } from "./chrome.ts"
import { HOME_TAB } from "./dock.ts"
import type { ShellEntry } from "./shells.ts"

/** One job as the wake server's board shows it (the wake mod's `JobShown`). */
export type JobEntry = {
  readonly id: string
  readonly note: string
  readonly command: string
  readonly cwd: string
  /** Epoch ms. */
  readonly setAt: number
  readonly state: "starting" | "running" | "exited" | "killed" | "timed out" | "lost"
  /** An exited job's code. */
  readonly exitCode: Option.Option<number>
  readonly startedAt: Option.Option<number>
  readonly endedAt: Option.Option<number>
  /** The end of its log. */
  readonly logTail: string
}

/** What Prime reads of a session's jobs: the wake server's clock when it answered, and the jobs, running first. */
export type Jobs = { readonly now: number; readonly jobs: ReadonlyArray<JobEntry> }

/** The Jobs tab's id among the dock's tabs: a click on the dock's job item gives the dock the keys on it. */
export const JOBS_TAB = "jobs"

/** What the Jobs tab says with no job. */
export const NO_JOBS = "No jobs"

/** How many lines of the selected job's log the tab shows under its rows. */
export const TAIL_LINES = 4

/** The jobs a reading lists; none before the first. */
export const jobsOf = (reading: Option.Option<Jobs>): ReadonlyArray<JobEntry> => Option.match(reading, { onNone: () => [], onSome: (jobs) => jobs.jobs })

/** Whether the job still runs: starting or running. */
export const runs = (job: Pick<JobEntry, "state">) => job.state === "starting" || job.state === "running"

/** How many of the jobs run. */
export const runningJobs = (jobs: ReadonlyArray<Pick<JobEntry, "state">>): number => jobs.filter(runs).length

/** The dock's job item: `1 job`, `2 jobs`; none while no job runs. */
export const jobItem = (running: number): Option.Option<string> => Option.liftPredicate(running, (count) => count > 0).pipe(Option.map((count) => plural(count, "job")))

/** Its state in the words `job({ action: "list" })` uses: `running`, `exited 2`, `killed`, `timed out`. */
export function jobState(job: Pick<JobEntry, "state" | "exitCode">): string {
  if (job.state !== "exited") return job.state
  return `exited ${Option.getOrElse(Option.map(job.exitCode, String), () => "?")}`
}

/** How long it has run, or ran: from its start (else when it was set) to its end (else `now`). */
export const jobElapsed = (job: Pick<JobEntry, "setAt" | "startedAt" | "endedAt">, now: number): string =>
  duration(Option.getOrElse(job.endedAt, () => now) - Option.getOrElse(job.startedAt, () => job.setAt))

/** The last `count` lines of its log with text in them. */
export const logLines = (logTail: string, count = TAIL_LINES): ReadonlyArray<string> =>
  logTail
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-count)

/** What Enter shows for a job: a title and the whole of it. */
export function jobDetail(job: JobEntry, now: number) {
  const log = Option.liftPredicate(job.logTail.trimEnd(), (text) => text.trim() !== "")
  return {
    title: `Job ${job.id}`,
    message: [
      `Command: ${job.command}`,
      `In: ${job.cwd}`,
      `State: ${jobState(job)} · ${jobElapsed(job, now)}`,
      "",
      `Note: ${job.note}`,
      "",
      Option.getOrElse(log, () => "(no output yet)"),
    ].join("\n"),
  }
}

/** One row of the Jobs tab: a wake-mod job, or a shell of the host's registry; when it started, and whether it runs. */
export type JobRow =
  | { readonly kind: "job"; readonly id: string; readonly startedAt: number; readonly running: boolean; readonly job: JobEntry }
  | { readonly kind: "shell"; readonly id: string; readonly startedAt: number; readonly running: boolean; readonly shell: ShellEntry }

const jobRow = (job: JobEntry): JobRow => ({ kind: "job", id: job.id, startedAt: Option.getOrElse(job.startedAt, () => job.setAt), running: runs(job), job })
const shellRow = (shell: ShellEntry): JobRow => ({ kind: "shell", id: shell.id, startedAt: shell.time.started, running: shell.status === "running", shell })

/** The session's jobs and shells (`sessionShells`) as one list: running first, then ended; the newest first within each. */
export const jobRows = (jobs: ReadonlyArray<JobEntry>, shells: ReadonlyArray<ShellEntry>): ReadonlyArray<JobRow> =>
  [...jobs.map(jobRow), ...shells.map(shellRow)].toSorted((a, b) => Number(b.running) - Number(a.running) || b.startedAt - a.startedAt)

/** How many rows run: the job item's count. */
export const runningRows = (rows: ReadonlyArray<Pick<JobRow, "running">>): number => rows.filter((row) => row.running).length

/** An item of the dock's line: the tab it opens, and its words. */
export type DockSegment = { readonly tab: string; readonly text: string }

/**
 * The dock's line, its items in order, each a tab: the subagents always; the jobs while one runs (`2 jobs`), and,
 * while the dock holds the keys, while ended ones are left to read (`0 jobs`); then the wakes' items (`wakes`).
 * None while nothing is active and no job is left to read, so the dock gives the keys back; with ended jobs only, the
 * subagents alone, the way in. The dock's tabs are these items' tabs, so each tab is named on the line and each item opens one.
 */
export function dockSegments(input: {
  readonly subagents: number
  readonly rows: ReadonlyArray<Pick<JobRow, "running">>
  readonly wakes: ReadonlyArray<DockSegment>
  readonly shown: boolean
  readonly focused: boolean
}): ReadonlyArray<DockSegment> {
  if (!input.shown && input.rows.length === 0) return []
  const running = runningRows(input.rows)
  const jobs = [{ tab: JOBS_TAB, text: plural(running, "job") }].filter(() => running > 0 || (input.focused && input.rows.length > 0))
  return [{ tab: HOME_TAB, text: plural(input.subagents, "subagent") }, ...jobs, ...input.wakes]
}
