import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { plural } from "./chrome.ts"
import { HOME_TAB } from "./dock.ts"
import { dockSegments, jobDetail, jobElapsed, type JobEntry, jobItem, jobRows, jobsOf, jobState, JOBS_TAB, logLines, runningJobs } from "./jobs.ts"
import { jobLine, jobRowLine, layout, widths } from "./panel.ts"
import type { ShellEntry } from "./shells.ts"

const job = (over: Partial<JobEntry> = {}): JobEntry => ({
  id: "jabc123",
  note: "Read the failures.\nThen fix them.",
  command: "bun test --parallel=4\necho done",
  cwd: "/work/app",
  setAt: 0,
  state: "running",
  exitCode: Option.none(),
  startedAt: Option.some(1000),
  endedAt: Option.none(),
  logTail: "",
  ...over,
})

describe("the dock's job item", () => {
  test("counts the running jobs and is gone while none runs", () => {
    const jobs = jobsOf(Option.some({ now: 0, jobs: [job(), job({ id: "j2", state: "starting" }), job({ id: "j3", state: "exited", exitCode: Option.some(0) })] }))
    expect(runningJobs(jobs)).toBe(2)
    expect(jobItem(runningJobs(jobs))).toEqual(Option.some("2 jobs"))
    expect(jobItem(1)).toEqual(Option.some("1 job"))
    expect(jobItem(runningJobs([job({ state: "killed" })]))).toEqual(Option.none())
    expect(runningJobs(jobsOf(Option.none()))).toBe(0)
  })
})

describe("a Jobs tab row", () => {
  test("says its state as a shell's row does, and how long it ran", () => {
    expect(jobState(job())).toBe("running")
    expect(jobState(job({ state: "exited", exitCode: Option.some(2) }))).toBe("exited 2")
    expect(jobState(job({ state: "timed out" }))).toBe("timed out")
    expect(jobElapsed(job(), 66_000)).toBe("1m 05s")
    expect(jobElapsed(job({ state: "killed", endedAt: Option.some(31_000) }), 999_000)).toBe("30s")
    expect(jobElapsed(job({ state: "starting", startedAt: Option.none() }), 4000)).toBe("4s")
  })

  test("lays out its id, note, command, state and time; a running one's diamond turns, an exit 0 is muted, a failure an error", () => {
    const line = jobLine(job(), 66_000, "⠋")
    expect(line).toMatchObject({ glyph: "⠋", tone: "success", role: "jabc123", name: "Read the failures.", status: "bun test --parallel=4", state: "running", time: "1m 05s" })
    const drawn = layout(line, widths([line]), 120)
      .map((cell) => cell.text)
      .join("")
    expect(drawn).toMatch(/^⠋ jabc123 {2}Read the failures\. {2}bun test --parallel=4 +running {2}1m 05s$/)
    expect([...drawn]).toHaveLength(120)
    const ended = { endedAt: Option.some(5000) }
    expect(jobLine(job({ ...ended, state: "exited", exitCode: Option.some(0) }), 9000, "⠋").tone).toBe("muted")
    expect(jobLine(job({ ...ended, state: "exited", exitCode: Option.some(1) }), 9000, "⠋").tone).toBe("error")
    expect(jobLine(job({ ...ended, state: "killed" }), 9000, "⠋")).toMatchObject({ tone: "error", state: "killed", time: "4s" })
  })

  test("the selected job's log tail is its last lines with text", () => {
    expect(logLines("a\n\nb\nc  \nd\ne\n\n")).toEqual(["b", "c", "d", "e"])
    expect(logLines("")).toEqual([])
  })

  test("Enter shows the whole job", () => {
    const shown = jobDetail(job({ state: "exited", exitCode: Option.some(3), endedAt: Option.some(4000), logTail: "x\ny\n" }), 9000)
    expect(shown.title).toBe("Job jabc123")
    expect(shown.message).toBe(["Command: bun test --parallel=4\necho done", "In: /work/app", "State: exited 3 · 3s", "", "Note: Read the failures.\nThen fix them.", "", "x\ny"].join("\n"))
    expect(jobDetail(job(), 2000).message).toEndWith("(no output yet)")
  })
})

describe("one source and one tab for jobs and shells", () => {
  const JOB_STATES: ReadonlyArray<JobEntry["state"]> = ["starting", "running", "exited", "killed"]
  const SHELL_STATES: ReadonlyArray<ShellEntry["status"]> = ["running", "exited", "killed"]
  const shell = (id: string, status: ShellEntry["status"], started: number): ShellEntry => ({ id, status, command: "bun test", metadata: { sessionID: "s" }, time: { started } })
  // Every mix of up to two jobs and two shells, each in every state, the dock holding the keys or not, the line shown or not.
  const mixes = JOB_STATES.flatMap((a) => JOB_STATES.flatMap((b) => SHELL_STATES.flatMap((c) => SHELL_STATES.map((d) => [a, b, c, d] as const))))
  const sized = (count: number) => mixes.flatMap(([a, b, c, d]) => [0, 1, 2].map((jobsIn) => ({
    jobs: [job({ id: "j1", state: a, startedAt: Option.some(10) }), job({ id: "j2", state: b, startedAt: Option.some(30) })].slice(0, jobsIn),
    shells: [shell("sh1", c, 20), shell("sh2", d, 40)].slice(0, count),
  })))
  const cases = [0, 1, 2].flatMap(sized).flatMap((mix) => [true, false].flatMap((focused) => [true, false].map((shown) => ({ ...mix, focused, shown }))))

  test("the tabs are the line's items, and the job item counts exactly the Jobs tab's running rows, each job and shell once", () => {
    for (const mix of cases) {
      const rows = jobRows(mix.jobs, mix.shells)
      const segments = dockSegments({ subagents: 2, rows, wakes: [{ tab: "wakes", text: "3 wakes" }], shown: mix.shown, focused: mix.focused })
      const tabs = segments.map((segment) => segment.tab)
      // No tab twice, none the line does not name (a Shells tab of its own), and the jobs' tab named whenever one runs.
      expect(new Set(tabs).size).toBe(tabs.length)
      expect(tabs.every((tab) => [HOME_TAB, JOBS_TAB, "wakes"].includes(tab))).toBe(true)
      expect(rows.map((row) => row.id).toSorted()).toEqual([...mix.jobs.map((each) => each.id), ...mix.shells.map((each) => each.id)].toSorted())
      const running = rows.filter((row) => row.running).length
      expect(running).toBe(mix.jobs.filter((each) => each.state === "starting" || each.state === "running").length + mix.shells.filter((each) => each.status === "running").length)
      const item = segments.find((segment) => segment.tab === JOBS_TAB)
      // The item is the running rows counted, `0 jobs` only while the dock holds the keys over ended ones.
      const want = [plural(running, "job")].filter(() => running > 0 || (mix.focused && rows.length > 0))
      expect(segments.filter((segment) => segment.tab === JOBS_TAB).map((segment) => segment.text)).toEqual(want)
      if (!mix.shown && rows.length === 0) expect(tabs).toEqual([])
    }
  })

  test("running rows first, newest first; a row says which it is, its state and when it started", () => {
    const rows = jobRows([job({ id: "j1", state: "exited", exitCode: Option.some(0), startedAt: Option.some(0) })], [shell("sh1", "running", 60_000)])
    expect(rows.map((row) => row.id)).toEqual(["sh1", "j1"])
    expect(rows.map((row) => jobRowLine(row, 120_000, "", "◐", "UTC")).map((line) => [line.role, line.state, line.stale])).toEqual([
      ["shell", "running", "started 00:01"],
      ["job", "exited 0", "started 00:00"],
    ])
  })
})
