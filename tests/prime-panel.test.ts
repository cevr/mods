// accept: one at a time (its scenario drives a real TUI and waits on its frames under a deadline).
// Runs scenarios/prime-panel.ts with the Prime look and the wake plugin against
// an OpenCode checkout: five background subagents, two background shells, an
// alarm and a monitor, then the dock under the composer holding the keys (Down
// on an empty prompt) at 160 and at 80 columns, → walking its tabs. Each row
// of every tab says its name, what it last did and its state, and a time that
// moves on with the clock, in columns the tab's rows share; the tab line
// counts each tab and the hint line words the keys of what the caret is on.
// The rows are asserted through `ROWS` in scenarios/prime-panel-rows.ts, which
// the scenario's waits read too. Needs OPENCODE_DEV, the fork.
import { describe, expect, test } from "bun:test"
import { readScratchFileSync as readFileSync, scratchExistsSync } from "./read-path.ts"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { dockOf, litLines } from "../scenarios/dock-frame.ts"
import { BAR, type Cols, FOOTERS, hintsFit, panelOf as panel, ROWS, SUBAGENTS, type Tab } from "../scenarios/prime-panel-rows.ts"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/prime-panel.test.ts: skipped. Set OPENCODE_DEV to the fork to run it.")

const LANES = [
  { role: "implementor", unit: "Corpus HP r1" },
  { role: "implementor", unit: "EX3 later clauses r1" },
  { role: "verifier", unit: "Corpus MD r2" },
  { role: "verifier", unit: "port phase d r1" },
  { role: "general", unit: "Fold the MONO1 IR-G pass" },
]
const NAMES = ["subagents", "tick", "jobs", "wakes", "monitors"] as const
/** At 80 columns the scenario keeps no tick frame. */
const NARROW = ["subagents", "jobs", "wakes", "monitors"] as const
const OTHER_TABS: ReadonlyArray<Tab> = ["jobs", "wakes", "monitors"]

/** Runs the scenario and reads each tab's frame at each width. */
const scenario = async (dir: string) => {
  const run = owned(["bunx", "opencode-drive", "run", "scenarios/prime-panel.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, SCENARIO_OUT: dir, OPENCODE_DRIVE_MEDIA_DIR: join(dir, "media") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const output = await new Response(run.stdout).text()
  const errors = await new Response(run.stderr).text()
  const code = await run.exited
  const last = join(dir, "panel-80-monitors.txt")
  expect({ code, ran: scratchExistsSync(last) }, `${output}${errors}`.slice(-4000)).toEqual({ code: 0, ran: true })
  const read = (name: string) => panel(readFileSync(join(dir, `panel-${name}.txt`), "utf8"), litLines(readFileSync(join(dir, `panel-${name}.lit.txt`), "utf8")))
  return {
    wide: Object.fromEntries(NAMES.map((name) => [name, read(`160-${name}`)])),
    narrow: Object.fromEntries(NARROW.map((name) => [name, read(`80-${name}`)])),
  }
}

/** A unit's row as the dock draws it: its name, its track, its stage, its model, its time in its column, then what its agent last did. */
const lane = (row: string) => /^(.+?) {2,}([●◆○─]{7}) {2}(\S+) {2,}(?:gpt-sim-model {2,})?(\d+s) {2}(\S.*?)$/.exec(row)
/** The stage a lane's role works its unit at. */
const stageOf = (role: string) => {
  if (role === "verifier") return ["verify", "●──◆──○"] as const
  return ["implement", "◆──○──○"] as const
}
const cellsOf = (line: string) => Array.from(line).length

type Panel = ReturnType<typeof panel>
type Shown = Readonly<Partial<Record<string, Panel>>>

/** Subagents: each lane a unit of its own, its name, its track and stage by its role, what it last did and its time, the tracks in one column. */
function expectSubagents(wide: Shown, narrow: Shown) {
  const rows = wide.subagents?.rows ?? []
  for (const { role, unit } of LANES) {
    const row = rows.find((each) => each.includes(unit)) ?? ""
    const [stage, track] = stageOf(role)
    expect(lane(row)?.slice(1, 4), row).toEqual([unit, track, stage])
    expect(lane(row)?.[5], row).toStartWith("Porting ")
  }
  // The columns line up: every track starts in one column.
  expect(new Set(LANES.map(({ unit }) => (rows.find((each) => each.includes(unit)) ?? "").search(/[●◆○]──/))).size).toBe(1)
  // The time moves on with the clock, the row redrawn in place.
  const time = (frame?: Panel) => lane(frame?.rows.find((each) => each.includes("Corpus HP")) ?? "")?.[4] ?? ""
  expect(time(wide.subagents)).toMatch(/^\d+s$/)
  expect(time(wide.tick)).toMatch(/^\d+s$/)
  expect(Number.parseInt(time(wide.tick), 10)).toBeGreaterThan(Number.parseInt(time(wide.subagents), 10))
  // At 80 columns every row fits the dock's 78 cells (the pane less its margin, tui/live.tsx); the name stays.
  for (const row of narrow.subagents?.rows ?? []) expect(cellsOf(row)).toBeLessThanOrEqual(78)
  for (const { unit } of LANES) expect(narrow.subagents?.rows.join("\n")).toContain(unit.slice(0, 12))
}

/**
 * The frame with the prompt holding the keys: `↓ subagents` is the dock's
 * first line, right under the composer's rail with the model at its right,
 * the line above the composer no longer holds it, and no hint line shows.
 */
function expectDownUnder(frame: string) {
  const lines = frame.split("\n")
  const rail = lines.findLastIndex((line) => line.startsWith(" ┃"))
  const first = lines.findIndex((line) => line.startsWith(" ┃"))
  expect(lines[rail + 1]?.trim()).toMatch(/^↓ subagents +gpt-sim-model(?: {2}|$)/)
  expect(lines[first - 1]?.trim()).toBe("")
  expect(lines.filter((line) => line.includes("↓ subagents"))).toHaveLength(1)
  expect(lines[rail + 3]?.trim()).toStartWith("◆ 5 subagents  ·  2 jobs")
  expect(dockOf(lines).open).toBe(false)
}

/**
 * Jobs, Wakes and Monitors at one width: each tab's rows as ROWS has them
 * (the scenario kept the frame on the same rows), the caret on the first.
 * Jobs: each job's kind, its command, its last output line, `running`, how long and when it started. Wakes:
 * the note, mode and repeat, `pending` and how long until due. Monitors: the
 * command, its newest output, `watching`, how long, and when it last checked.
 */
function expectOtherTabs(shown: Shown, cols: Cols) {
  for (const tab of OTHER_TABS) {
    expect(shown[tab]?.rows, tab).toEqual(ROWS[tab].map((row) => expect.stringMatching(row)))
    expect(shown[tab]?.carets, tab).toBe(1)
  }
  expect(hintsFit(shown.jobs?.footer ?? "", FOOTERS.jobs, cols), shown.jobs?.footer).toBe(true)
}

describe.skipIf(!fork)("the dock holding the keys in the Prime look (OPENCODE_DEV)", () => {
  const kept = keptScratch(Boolean(fork), "prime-panel-")

  test(
    "every row says its name, what it last did, its state and a time that moves on, in shared columns, at 160 and 80 columns",
    kept.test(async () => {
      const dir = kept.dir("prime-panel-")
      const { wide, narrow } = await scenario(dir)
      for (const cols of [160, 80]) expectDownUnder(readFileSync(join(dir, `panel-${cols}-dock.txt`), "utf8"))
      for (const [cols, shown] of [[160, wide], [80, narrow]] as const) {
        expect(shown.subagents?.bar).toMatch(BAR[cols])
        expect(shown.subagents?.onBar).toBe(true)
        expect(hintsFit(shown.subagents?.footer ?? "", FOOTERS.subagents, cols), shown.subagents?.footer).toBe(true)
        expect(shown.subagents?.rows).toHaveLength(SUBAGENTS)
        expectOtherTabs(shown, cols)
      }
      expectSubagents(wide, narrow)
    }),
    hangGuard("fork-session"),
  )
})
