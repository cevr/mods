// accept: deep (43.4 s alone on a quiet host: 1-minute load 8.8–11.3 on 12 cores; it boots real OpenCode and drives its scenario through events that take that long)
// Runs scenarios/prime-rows.ts with the Prime look and the orchestrate plugin
// against an OpenCode checkout and asserts on the unit rows beneath the
// composer: each worker is a unit of its own (its description), on its track at
// build, with what it does now and for how long, never its role, its model or a
// state word; the update follows a worker from thinking to a shell command; a
// worker running a command, by the command's description, beside one polling a
// file, by what it polls; a finished worker's unit (no lane) is done and hides.
// It needs OPENCODE_DEV, the fork with the plugin hook points.
import { readScratchFileSync } from "./read-path.ts"
import { beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/prime-rows.test.ts: skipped. Set OPENCODE_DEV to the prime-look fork to run it.")

const root = join(import.meta.dir, "..")
const names = ["thinking", "shell", "done"] as const
const STYLED = ["thinking", "shell", "done"] as const
const frames: Record<(typeof names)[number], ReadonlyArray<string>> = { thinking: [], shell: [], done: [] }

/** The row lines beneath the dock's count line, up to the first blank line. */
function rows(frame: ReadonlyArray<string>): ReadonlyArray<string> {
  const dock = frame.findIndex((line) => / ◆ \d+ subagents?\b/.test(line))
  if (dock < 0) return []
  const after = frame.slice(dock + 1)
  const blank = after.findIndex((line) => !line.trim())
  return (blank < 0 ? after : after.slice(0, blank)).map((line) => line.trim())
}

/** A unit at build: its track, its stage word and the gap after it. */
const BUILD = "●──◆──○──○  build   gpt-sim-model +\\d+s  "
/** The state words a row never says. */
const WORDS = /(^|\s)(working|waiting|blocked|idle|cancelled|done|failed)(\s|$)/

type Rgba = readonly [number, number, number, number]
type Styled = { lines: ReadonlyArray<{ spans: ReadonlyArray<{ text: string; fg: Rgba }> }> }
const styled: { thinking?: Styled; shell?: Styled; done?: Styled } = {}
/** The theme's warning colour. */
const WARNING = "#f59e0b"
const hex = (rgba: Rgba) => `#${rgba.slice(0, 3).map((value) => value.toString(16).padStart(2, "0")).join("")}`

/** The foreground of the first cell of `needle` on the first row line that contains `line`. */
function colour(frame: Styled | undefined, line: string, needle: string): string {
  const texts = (frame?.lines ?? []).map((row) => row.spans.map((span) => span.text).join(""))
  const y = texts.findIndex((text) => text.includes(line))
  if (y < 0) throw new Error(`no line contains ${line}`)
  const x = (texts[y] ?? "").indexOf(needle, (texts[y] ?? "").indexOf(line))
  let start = 0
  for (const span of frame?.lines[y]?.spans ?? []) {
    if (x < start + span.text.length) return hex(span.fg)
    start += span.text.length
  }
  throw new Error(`no span at ${y}:${x}`)
}

/** The foreground of the current stage's mark on the dock's row that names `unit` (its track follows its name). */
const mark = (frame: Styled | undefined, unit: string) => {
  const row = (frame?.lines ?? []).map((line) => line.spans.map((span) => span.text).join("")).find((text) => text.startsWith(` ${unit} `) && text.includes("●──")) ?? ""
  return colour(frame, row.trimEnd(), "◆")
}

describe.skipIf(!fork)("the live subagent rows in the Prime look (OPENCODE_DEV)", () => {
  const kept = keptScratch(Boolean(fork), "prime-rows-")
  beforeAll(kept.test(async () => {
    const out = kept.dir("prime-rows-")
    const run = owned(["bunx", "opencode-drive", "run", "scenarios/prime-rows.ts"], {
      cwd: root,
      env: { ...process.env, SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: join(out, "media") },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      run.exited,
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
    ])
    if (code !== 0) throw new Error(`the scenario exited ${code} (its frames and logs: ${out}):\n${(stdout + stderr).slice(-4000)}`)
    for (const name of names) frames[name] = readScratchFileSync(join(out, `rows-${name}.txt`), "utf8").split("\n")
    for (const name of STYLED) styled[name] = JSON.parse(readScratchFileSync(join(out, `rows-${name}.json`), "utf8"))
  }), hangGuard("acceptance"))

  test("each working worker is a unit: its name, its track at build, its model, its time working and its first thought; no role or state word", kept.test(() => {
    // Both work, so the newest activity goes first: which one is a race, so the rows are read in name order.
    const shown = rows(frames.thinking)
    expect(shown.toSorted()).toEqual([
      expect.stringMatching(new RegExp(`^Fix CSV quoting    ${BUILD}Check the CSV writer first\\.$`)),
      expect.stringMatching(new RegExp(`^Fix money parsing  ${BUILD}Check the money parser first\\.$`)),
    ])
    for (const line of shown) expect(line).not.toMatch(WORDS)
    // No role; the model once, in its column.
    for (const line of shown) expect(line).not.toMatch(/worker/)
    for (const line of shown) expect(line.match(/gpt-sim-model/g)).toHaveLength(1)
  }))

  test("side by side: the worker running a command works, by the command's description; the one polling a file waits on its shell, for how long", kept.test(() => {
    const shown = rows(frames.shell)
    expect(shown.toSorted()).toEqual([
      expect.stringMatching(/^Fix CSV quoting    ●──◆──○──○  build   gpt-sim-model +[\dhms ]+  waits on its shell$/),
      expect.stringMatching(new RegExp(`^Fix money parsing  ${BUILD}Run the money tests$`)),
    ])
    for (const line of shown) expect(line).not.toMatch(WORDS)
    // Never the one-liner itself.
    expect(frames.shell.join("\n")).not.toContain("[ -f out/csv.done ]")
  }))

  test("the mark is in its state's colour: a working unit's apart from a waiting one's, whose mark and wait are one dim colour, never the warning", kept.test(() => {
    expect(mark(styled.shell, "Fix money parsing")).not.toBe(mark(styled.shell, "Fix CSV quoting"))
    expect(colour(styled.shell, " Fix CSV quoting    ●──◆", "waits on its shell")).toBe(mark(styled.shell, "Fix CSV quoting"))
    expect(colour(styled.shell, " Fix CSV quoting    ●──◆", "waits on its shell")).not.toBe(WARNING)
  }))

  // A unit whose agents all ended and that names no lane is done: it hides until ctrl+o.
  test("a finished worker's unit hides, and the one still going stays", kept.test(() => {
    expect(rows(frames.done)).toEqual([expect.stringMatching(new RegExp(`^Fix CSV quoting  ${BUILD}.+$`))])
  }))
})
