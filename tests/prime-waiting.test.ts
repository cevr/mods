// accept: deep (16.1 s alone on a quiet host: 1-minute load 13.7–14.0 on 12 cores; it boots real OpenCode and drives its scenario through events that take that long)
// Runs scenarios/prime-waiting.ts with the Prime look and the orchestrate
// plugin against an OpenCode checkout: a worker backgrounds a long shell and a
// short one and ends its turn, so its row waits and the dock (Down twice:
// its caret on the row) lists it as active, waiting; woken by the short one's notice, it
// kills the long one with shell({ action: "kill", id }), which sends no notice, and stops. Its
// row then leaves the live rows, the dock's count line goes and Down's tab
// line counts no active subagent: whether it works is the host's live state, never
// a notice that did not come. It needs OPENCODE_DEV, the fork whose live
// state counts a subagent waiting on its own running work as active.
import { readScratchFileSync } from "./read-path.ts"
import { beforeAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { envelopesInJson } from "../sim/envelopes.ts"
import { dockOf, litLines } from "../scenarios/dock-frame.ts"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/prime-waiting.test.ts: skipped. Set OPENCODE_DEV to the fork to run it.")

const root = join(import.meta.dir, "..")
const names = ["waiting-rows", "waiting-panel", "ended-rows", "ended-panel"] as const
const frames = {} as Record<(typeof names)[number], ReadonlyArray<string>>
let requests: ReadonlyArray<string> = []
/** The waiting-panel frame's lit words: the dock's caret, a highlight (cmd/prime/dock-lit.ts). */
let panelLit: ReadonlyArray<string> = []

/** Under the dock's rule: its count line (undefined while nothing is active) and the row lines beneath, up to the first line that is no row. */
function dock(frame: ReadonlyArray<string>) {
  const rule = frame.findLastIndex((line) => /^ ─{20,}$/.test(line))
  if (rule < 0) return { count: undefined, rows: [] }
  const counted = /^ ◆ \d+ subagents?\b/.test(frame[rule + 1] ?? "")
  const after = frame.slice(rule + (counted ? 2 : 1))
  const end = after.findIndex((line) => !/^ \S.*  [●◆]──/.test(line))
  return { count: counted ? frame[rule + 1]!.trim() : undefined, rows: (end < 0 ? after : after.slice(0, end)).map((line) => line.trim()) }
}
/** The dock holding the keys (mods/prime/tui/chrome.tsx, read by scenarios/dock-frame.ts): its tab line's words and its rows. */
function panel(frame: ReadonlyArray<string>) {
  const shown = dockOf(frame)
  if (!shown.open) return { tab: "", rows: [] }
  return { tab: shown.tabs, rows: shown.rows.filter((line) => line !== "") }
}

describe.skipIf(!fork)("a waiting subagent's wait ends with no notice (OPENCODE_DEV)", () => {
  const kept = keptScratch(Boolean(fork), "prime-waiting-")
  beforeAll(kept.test(async () => {
    const out = kept.dir("prime-waiting-")
    const run = owned(["bunx", "opencode-drive", "run", "scenarios/prime-waiting.ts"], {
      cwd: root,
      env: { ...process.env, SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: join(out, "media") },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()])
    if (code !== 0) throw new Error(`the scenario exited ${code}:\n${(stdout + stderr).slice(-4000)}`)
    for (const name of names) frames[name] = readScratchFileSync(join(out, `${name}.txt`), "utf8").split("\n")
    requests = JSON.parse(readFileSync(join(out, "prime-waiting-requests.json"), "utf8"))
    panelLit = litLines(readScratchFileSync(join(out, "waiting-panel.lit.txt"), "utf8"))
  }), hangGuard("acceptance"))

  test("while its shells run, its row waits and the dock counts it", kept.test(() => {
    expect(dock(frames["waiting-rows"])).toEqual({
      count: "◆ 1 subagent",
      rows: [expect.stringMatching(/^Run the proof  ●──◆──○  implement  gpt-sim-model m… +[\dhms ]+  waits on its shell$/)],
    })
  }))

  test("the dock, Down giving it the keys, lists it as active, waiting, the caret on its row", kept.test(() => {
    // One active unit at build, waiting on its shells, with its time; the tab line counts it as the closed dock does.
    expect(panel(frames["waiting-panel"])).toEqual({
      tab: "◆ 1 subagent",
      rows: [expect.stringMatching(/^Run the proof  ●──◆──○  implement  gpt-sim-model m… +[\dhms ]+  waits on its shell$/)],
    })
    // The caret's underline on that row.
    expect(panelLit).toEqual([expect.stringMatching(/^Run the proof  ●──◆──○  implement  gpt-sim-model m… +[\dhms ]+  waits on its shell$/)])
  }))

  test("killed through its handle, the proof wait sends no notice: the worker only ever heard of the short shell", kept.test(() => {
    const last = requests.findLast((request) => request.includes("Worker brief P.") && request.includes("call_kill")) ?? ""
    expect(envelopesInJson(last).filter((each) => each.kind === "shell")).toHaveLength(1)
  }))

  test("once it stopped, its row is no longer live and the dock's count line goes: Down then finds nothing to put the caret on", kept.test(() => {
    expect(dock(frames["ended-rows"])).toEqual({ count: undefined, rows: [] })
    expect(dock(frames["ended-panel"])).toEqual(dock(frames["ended-rows"]))
    expect(panel(frames["ended-panel"]).tab).toBe("")
    expect(frames["ended-panel"].some((line) => /^\s*┃\s+Subagents(\s|$)/.test(line))).toBe(false)
  }))
})
