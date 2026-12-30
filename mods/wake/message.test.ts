import { describe, expect, test } from "bun:test"
import { alarm, monitor, notice } from "./laws.ts"
import {
  alarmLetter,
  alarmReceipt,
  cancelReceipt,
  durationOf,
  excerpt,
  freshPrompt,
  jobLetter,
  jobReceipt,
  type JobView,
  lateBy,
  runPhrase,
  listing,
  monitorLetter,
  monitorReceipt,
  tailOf,
  unguarded,
} from "./message.ts"
import type { Run } from "./job.ts"
import { type Job, specOf } from "./wake.ts"

describe("an alarm's letter", () => {
  test("on time: what fired, when it was set and due, and the note verbatim", () => {
    const letter = alarmLetter(alarm, alarm.dueAt, alarm.dueAt + 200)
    expect(letter.text).toBe(
      [
        "⏰ Wake w000001 fired: the alarm you set at Nov 14, 2023, 5:13:20 PM EST, due Nov 14, 2023, 5:14:20 PM EST.",
        "Note: Check CI run 42: green means merge.",
      ].join("\n"),
    )
    expect(letter.description).toBe("wake w000001 · Check CI run 42: green means merge.")
    expect(letter.metadata).toMatchObject({
      source: "wake",
      id: "w000001",
      kind: "alarm",
      mode: "wake",
      setAt: 1_700_000_000_000,
      tick: 1_700_000_060_000,
      firedAt: 1_700_000_060_200,
      lateMs: 200,
    })
  })

  test("late: says how late, and that no server was running at its time", () => {
    const letter = alarmLetter(alarm, alarm.dueAt, alarm.dueAt + 2 * 3600_000 + 5 * 60_000)
    expect(letter.text).toContain("It fired 2h 5m late: no OpenCode server was running at Nov 14, 2023, 5:14:20 PM EST, so it went when one started.")
    expect(letter.description).toBe("wake w000001 · 2h 5m late · Check CI run 42: green means merge.")
  })

  test("a notify fire says it started no turn; a repeat says when it is next due and how to stop it", () => {
    expect(alarmLetter({ ...alarm, mode: "notify" }, alarm.dueAt, alarm.dueAt).text).toContain("it started no turn")
    expect(alarmLetter({ ...alarm, mode: "notify" }, alarm.dueAt, alarm.dueAt).description).toStartWith("notice w000001")
    const repeat = alarmLetter({ ...alarm, everySeconds: 300 }, alarm.dueAt, alarm.dueAt, alarm.dueAt + 300_000)
    expect(repeat.text).toContain('It repeats every 5m; the next is due Nov 14, 2023, 5:19:20 PM EST. Cancel it with wake_cancel({ id: "w000001" })')
  })

  test("a fresh session's prompt leads with what it was asked, then where it came from", () => {
    const prompt = freshPrompt(alarm, { directory: "/work/other", prompt: "Summarise the builds." }, alarm.dueAt, alarm.dueAt + 3 * 60_000)
    expect(prompt.split("\n")[0]).toBe("Summarise the builds.")
    expect(prompt).toContain("Started by wake w000001")
    expect(prompt).toContain("in session ses_a")
    expect(prompt).toContain("It went 3m late")
    expect(prompt).toContain("Its note: Check CI run 42")
  })
})

describe("a monitor's letter", () => {
  const check = { exitCode: 0, stdout: "booting\nok", stderr: "", timedOut: false }

  test("matched: the command, the checks, the note and the last output", () => {
    const letter = monitorLetter(monitor, "matched", 3, check, monitor.setAt + 90_000)
    expect(letter.text.split("\n")[0]).toBe("⏰ Monitor w000003 matched: `curl -fsS localhost:3000/health` printed a match for /ok/ after 3 checks.")
    expect(letter.text).toContain("Note: The deploy is live: tell the user.")
    expect(letter.text).toContain("Last output (exit 0):\nbooting\nok")
    expect(letter.metadata).toMatchObject({ outcome: "matched", checks: 3 })
  })

  test("timed out late: gave up, and how late", () => {
    const letter = monitorLetter(monitor, "timed-out", 1, { ...check, stdout: "", timedOut: true }, monitor.deadline + 10 * 60_000)
    expect(letter.text).toContain("timed out")
    expect(letter.text).toContain("It gave up 10m late")
    expect(letter.text).toContain("Last output (exit none: the check ran out of time):\n(none)")
  })

  test("a repeat's fire is short: what it saw and which fire, how it goes on, the note and the output's tail, the command only cut", () => {
    const long = `echo ${"21396 ".repeat(40)}| xargs gh pr view`
    const letter = monitorLetter({ ...monitor, mode: "wake", repeat: "change", fired: 2, command: long }, "matched", 9, { ...check, stdout: "21396 APPROVED" }, monitor.setAt + 90_000)
    expect(letter.text.split("\n")).toEqual([
      `⏰ Monitor w000003 changed (fire 3): \`${excerpt(long, 80)}\`.`,
      'It keeps checking every 30s until Nov 14, 2023, 5:43:20 PM EST; wake_cancel({ id: "w000003" }) stops it.',
      "Note: The deploy is live: tell the user.",
      "Output (exit 0):",
      "21396 APPROVED",
    ])
    expect(letter.text.length).toBeLessThan(400)
    expect(letter.description).toBe("monitor w000003 changed · The deploy is live: tell the user.")
    expect(letter.metadata).toMatchObject({ outcome: "matched", repeat: "change", fires: 3 })
    expect(monitorLetter({ ...monitor, repeat: "match" }, "matched", 1, check, monitor.setAt).text).toStartWith("⏰ Monitor w000003 matched (fire 1): ")
  })

  test("a repeat's end at its deadline says how many fires it made", () => {
    const letter = monitorLetter({ ...monitor, repeat: "match", fired: 1 }, "timed-out", 60, check, monitor.deadline)
    expect(letter.text.split("\n")[0]).toBe("⏰ Monitor w000003 ended: its deadline Nov 14, 2023, 5:43:20 PM EST passed after 1 fire; `curl -fsS localhost:3000/health`.")
    expect(letter.description).toBe("monitor w000003 ended · The deploy is live: tell the user.")
  })
})

describe("receipts and the listing", () => {
  const now = alarm.setAt

  test("a wake tells the agent to end its turn; notify and fresh sessions say how to cancel", () => {
    expect(alarmReceipt(alarm, now)).toBe(
      [
        "Alarm w000001 set: it wakes this session at Nov 14, 2023, 5:14:20 PM EST (in 1m).",
        "End your turn now unless there is other work: the alarm starts a new turn with your note.",
      ].join("\n"),
    )
    expect(alarmReceipt({ ...alarm, mode: "notify" }, now)).toContain("leaves a notice for this session")
    expect(alarmReceipt({ ...alarm, newSession: { directory: "/x", prompt: "p" } }, now)).toContain("starts a new session in /x")
    expect(alarmReceipt(alarm, now, unguarded("launchctl refused"))).toContain("No OS backstop was set (launchctl refused): it fires only while an OpenCode server runs.")
  })

  test("a monitor names its command, pattern and deadline", () => {
    expect(monitorReceipt(monitor, now)).toContain("runs `curl -fsS localhost:3000/health` in /work/app every 30s until its stdout matches /ok/, and gives up at Nov 14, 2023, 5:43:20 PM EST (in 30m)")
  })

  test("a repeating monitor says how it goes on and until when; the listing says it repeats", () => {
    expect(monitorReceipt({ ...monitor, repeat: "change" }, now).split("\n")[0]).toBe(
      "Monitor w000003 set: it runs `curl -fsS localhost:3000/health` in /work/app every 30s and fires each time its matching output changes (a match: stdout matches /ok/; the first match is the baseline), until Nov 14, 2023, 5:43:20 PM EST (in 30m).",
    )
    expect(monitorReceipt({ ...monitor, repeat: "match", until: undefined }, now)).toContain("fires on each new match (a match: exit 0)")
    expect(listing([{ ...monitor, repeat: "match", fired: 2 }], [], now)).toContain("· until /ok/ · repeats: fires on each new match, 2 so far · ends Nov 14, 2023, 5:43:20 PM EST (in 30m) ·")
  })

  test("the listing shows the whole prompt of an alarm that starts a session, on its own line", () => {
    const starts = { ...alarm, everySeconds: 86_400, newSession: { directory: "/work/other", prompt: "Read the brief whole.\nThen do exactly that." } }
    expect(listing([starts], [], now).split("\n").slice(2)).toEqual([
      "- w000001: alarm · wake · due Nov 14, 2023, 5:14:20 PM EST (in 1m) · every 1d · starts a session in /work/other · note: Check CI run 42: green means merge.",
      '  prompt: "Read the brief whole.\\nThen do exactly that."',
      "No other sessions' alarms that start a session are pending.",
    ])
    expect(listing([alarm], [], now)).not.toContain("prompt:")
  })

  test("cancel and list", () => {
    expect(cancelReceipt([])).toBe("Nothing was pending to cancel.")
    expect(cancelReceipt(["w000001", "w000003"])).toBe("Cancelled w000001, w000003.")
    const text = listing([monitor, alarm], [notice], now)
    expect(text.split("\n")).toEqual([
      "Now: Nov 14, 2023, 5:13:20 PM EST. This lists this session's alarms, monitors and jobs only.",
      "Pending (2):",
      "- w000001: alarm · wake · due Nov 14, 2023, 5:14:20 PM EST (in 1m) · note: Check CI run 42: green means merge.",
      "- w000003: monitor · notify · `curl -fsS localhost:3000/health` every 30s · until /ok/ · gives up Nov 14, 2023, 5:43:20 PM EST (in 30m) · note: The deploy is live: tell the user.",
      "No other sessions' alarms that start a session are pending.",
      "Unread notices (1), delivered to your next turn:",
      "- w000003: monitor w000003 matched · The deploy",
    ])
    expect(listing([], [], now)).toBe("Now: Nov 14, 2023, 5:13:20 PM EST. This lists this session's alarms, monitors and jobs only.\nNo alarms, monitors or latches pending.\nNo other sessions' alarms that start a session are pending.")
  })

  test("the listing names only this session's wakes on its first line and marks other sessions' session-starting alarms", () => {
    const foreignNote = `${"a".repeat(80)}tail`
    const foreign = { ...alarm, id: "w000009", sessionID: "ses_b", dueAt: alarm.setAt + 3_600_000, newSession: { directory: "/work/other", prompt: "Go." }, note: foreignNote }
    const text = listing([alarm], [], now, [foreign])
    const lines = text.split("\n")
    expect(lines[0]).toBe("Now: Nov 14, 2023, 5:13:20 PM EST. This lists this session's alarms, monitors and jobs only.")
    expect(lines).toContain("Other sessions' alarms that start a session (1):")
    expect(lines).toContain(`- w000009: due Nov 14, 2023, 6:13:20 PM EST (in 1h) · session ses_b · note: ${excerpt(foreignNote, 80)} · not cancellable from here`)
    expect(text).not.toContain("tail")
    expect(listing([], [], now, [])).toContain("No other sessions' alarms that start a session are pending.")
  })
})

describe("spans and cuts", () => {
  test("durationOf", () => {
    expect([45_000, 14 * 60_000, 2 * 3600_000 + 5 * 60_000, 3600_000, 3 * 86_400_000 + 4 * 3600_000, 86_400_000].map(durationOf)).toEqual(["45s", "14m", "2h 5m", "1h", "3d 4h", "1d"])
  })

  test("lateBy is undefined under a minute", () => {
    expect(lateBy(0, 59_999)).toBeUndefined()
    expect(lateBy(0, 60_000)).toBe(60_000)
  })

  test("excerpt flattens and cuts; tailOf keeps the end", () => {
    expect(excerpt("a\n b   c", 10)).toBe("a b c")
    expect(excerpt("abcdefghij", 5)).toBe("abcd…")
    expect(tailOf("abcdefghij", 3)).toBe("…hij")
  })
})

describe("a job's words", () => {
  const SET = Date.UTC(2026, 10, 6, 12)
  const job: Job = {
    kind: "job",
    id: "j000001",
    sessionID: "ses_a",
    directory: "/work/app",
    mode: "wake",
    note: "Read the failures.",
    setAt: SET,
    command: "bun run gate",
    cwd: "/work/app",
    heavy: false,
    timeoutSeconds: 3600,
    dripped: 0,
    drippedAt: SET,
  }
  const view = (run: Run): JobView => ({ spec: specOf(job), run, log: "/s/j000001/log", logTail: "ok\n", progress: "" })
  const exit = { exitCode: 0, startedAt: SET, endedAt: SET + 90_000, timedOut: false, killed: false }

  test("the receipt names the id, log, unit and $JOB_DRIP, and says to end the turn", () => {
    const receipt = jobReceipt(job, { log: "/s/j000001/log", drip: "/s/j000001/drip", how: "systemd", unit: "opencode-job-j000001" })
    expect(receipt.split("\n")[0]).toBe("Job j000001 started. Log: /s/j000001/log")
    expect(receipt).toContain("as the systemd user unit opencode-job-j000001, outside")
    expect(receipt).toContain("$JOB_DRIP (/s/j000001/drip)")
    expect(receipt).toContain("End your turn now")
    const fallback = jobReceipt(job, { log: "l", drip: "d", how: "detached", warning: "systemd-run --user refused (x)" })
    expect(fallback).toContain("in its own process group")
    expect(fallback).toContain("systemd-run --user refused (x)")
  })

  test("an end reads as its exit, a timeout, a kill or a loss", () => {
    expect(runPhrase({ state: "ended", exit }, SET)).toBe("exited 0 after 2m")
    expect(runPhrase({ state: "ended", exit: { ...exit, exitCode: null, signal: "SIGTERM", timedOut: true } }, SET)).toStartWith("was stopped at its timeout")
    expect(runPhrase({ state: "ended", exit: { ...exit, exitCode: null, killed: true } }, SET)).toStartWith("was killed")
    expect(runPhrase({ state: "lost", why: "its runner is gone" }, SET)).toBe("was lost: its runner is gone")
    const letter = jobLetter(job, view({ state: "ended", exit }), SET + 90_500)
    expect(letter.text.split("\n").at(0)).toBe("⏰ Job j000001 exited 0 after 2m: `bun run gate`.")
    expect(letter.text).toContain("Note: Read the failures.")
    expect(letter.metadata).toMatchObject({ kind: "job", state: "ended", exitCode: 0 })
  })
})
