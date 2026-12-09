// Runs scenarios/prime-composer.ts with the Prime look and the wake plugin
// against an OpenCode checkout: the root sets an alarm and a monitor; ↓ on the
// empty prompt puts the dock's caret on its tab line, which counts the two
// automations; → reaches Automations, which lists the alarm and the monitor;
// Enter on the alarm's row shows it whole; ctrl+d cancels it and the count
// falls to one; the tab still lists the monitor with its newest output; with
// the prompt holding the keys again the dock counts the monitor alone; with
// the monitor cancelled too the count line is gone, and a turn that sets one
// alarm alone brings it back. It needs OPENCODE_DEV, the fork.
import { readScratchFileSync } from "./read-path.ts"
import { beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { litLines } from "../scenarios/dock-frame.ts"
import { ALARM, alignedRows, CLOSED, closedDock, DETAIL, panel, PANEL, underRule, type Want } from "../scenarios/prime-composer-frames.ts"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/prime-composer.test.ts: skipped. Set OPENCODE_DEV to the fork to run it.")

const root = join(import.meta.dir, "..")
const names = ["panel", "automations", "detail", "cancelled", "monitor", "closed", "none", "alarm"] as const
const frames = {} as Record<(typeof names)[number], ReadonlyArray<string>>
/** Each frame's lit words: the dock's caret, a highlight (cmd/prime/dock-lit.ts), as the scenario read them. */
const lits = new Map<string, ReadonlyArray<string>>()
const litOf = (name: (typeof names)[number]) => lits.get(name) || []

/** An expected line as a matcher (scenarios/prime-composer-frames.ts; the scenario waits on the same). */
const matcher = (want: Want) => expect.stringMatching(want)

describe.skipIf(!fork)("the composer panel's Automations tab (OPENCODE_DEV)", () => {
  const kept = keptScratch(Boolean(fork), "prime-composer-")
  beforeAll(kept.test(async () => {
    const out = kept.dir("prime-composer-")
    const run = owned(["bunx", "opencode-drive", "run", "scenarios/prime-composer.ts"], {
      cwd: root,
      env: { ...process.env, SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: join(out, "media") },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()])
    if (code !== 0) throw new Error(`the scenario exited ${code}:\n${(stdout + stderr).slice(-4000)}`)
    for (const name of names) frames[name] = readScratchFileSync(join(out, `composer-${name}.txt`), "utf8").split("\n")
    for (const name of names) lits.set(name, litLines(readScratchFileSync(join(out, `composer-${name}.lit.txt`), "utf8")))
  }), hangGuard("acceptance"))

  test("↓ on the empty prompt puts the caret on the dock's tab line, which counts the automations", kept.test(() => {
    // The tab line: each tab with how many it lists between faint dots; the alarm and the monitor are pending.
    expect(panel(frames.panel, litOf("panel")).tabs).toMatch(PANEL.panel.tabs)
    expect(panel(frames.panel, litOf("panel")).rows).toEqual(PANEL.panel.rows.map(matcher))
    expect(panel(frames.panel, litOf("panel")).caret).toBe("tabs")
    expect(frames.panel.some((line) => /^\s*┃\s+Subagents(\s|$)/.test(line))).toBe(false)
  }))

  test("Automations lists the alarm and the monitor, soonest first, in the dock's columns", kept.test(() => {
    expect(panel(frames.automations, litOf("automations")).rows).toEqual(PANEL.automations.rows.map(matcher))
    expect(alignedRows(panel(frames.automations, litOf("automations")).rows)).toBe(true)
    expect(panel(frames.automations, litOf("automations")).hints).toMatch(PANEL.automations.hints)
    expect(panel(frames.automations, litOf("automations")).caret).toBe("row 0")
  }))

  test("Enter shows the alarm whole", kept.test(() => {
    // The wake's id, its repeat and its mode in words.
    for (const want of DETAIL) expect(frames.detail.join("\n")).toMatch(want)
  }))

  test("ctrl+d cancels it: the count falls to one and the caret stays on the first row, now the monitor's", kept.test(() => {
    expect(panel(frames.cancelled, litOf("cancelled")).tabs).toMatch(PANEL.cancelled.tabs)
    expect(panel(frames.cancelled, litOf("cancelled")).rows).toEqual(PANEL.cancelled.rows.map(matcher))
    expect(panel(frames.cancelled, litOf("cancelled")).hints).toMatch(PANEL.cancelled.hints)
    expect(panel(frames.cancelled, litOf("cancelled")).caret).toBe("row 0")
  }))

  test("the tab still lists the monitor with its newest output, how long it has watched and when it last checked", kept.test(() => {
    expect(panel(frames.monitor, litOf("monitor")).rows).toEqual(PANEL.monitor.rows.map(matcher))
    expect(panel(frames.monitor, litOf("monitor")).caret).toBe("row 0")
  }))

  test("with the prompt holding the keys, the dock counts the monitor alone", kept.test(() => {
    expect(closedDock(frames.closed)).toBe(CLOSED)
  }))

  test("with the monitor cancelled too, nothing is active: the dock's count line is not drawn", kept.test(() => {
    const none = frames.none
    expect(none.some((line) => /◆ \d+ subagents?|\d+ shells?\b|\d+ automations?\b/.test(line))).toBe(false)
    // No blank row stands in for it: under the rule, only the one gap row the dock always leaves before the host's footer.
    const rule = none.findLastIndex((line) => /^ ─{20,}$/.test(line))
    expect(rule).toBeGreaterThan(0)
    expect(none.slice(rule + 1, rule + 3).map((line) => line.trim())).toEqual(["", expect.stringContaining("Server")])
  }))

  test("one automation alone brings the line back, counting it, right under the rule", kept.test(() => {
    expect(underRule(frames.alarm, ALARM.length)).toEqual(ALARM.map(matcher))
  }))
})
