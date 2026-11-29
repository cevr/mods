// accept: one at a time (its scenario drives a real TUI and waits on its frames under a deadline).
// Public UI seam: real OpenCode with the Prime look and the queue plugin, the
// sidebar hidden, a scripted model that keeps the queue through the `queue`
// tool and answers in one line (scenarios/queue-panel.ts). The queue shows
// where the owner looks and nowhere in the transcript: the dock under the
// composer counts it (`4 queued, 1 needs you`), `/queue` gives the dock the
// keys on its Queue tab with the plan (each item with its state, a unit's
// outcomes, the verifier after it nested under it) in the dock's row limit,
// Escape gives them back, and a click on the dock's count gives them to the
// tab again. Enter on an item opens the host's question form with its choices
// (the queue's own when the agent gave none) and a line of one's own; a pick
// or an answer typed reaches the agent as one message, and the tab marks the
// item answered; the last item, past the limit, shows once the caret is on it.
import { readScratchFileSync } from "./read-path.ts"
import { describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { CAP } from "../mods/prime/rows.ts"
import { PICKED, REPLY, TYPED } from "../scenarios/queue-panel.ts"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

/** The Queue tab's lines, in order. */
const PLAN = [
  "! Close old Claude panes · needs you",
  "● Money parsing r1 · running",
  "  on accepted ⇥ ○ Verify money parsing",
  "  on changes  ⇥ fix round 2",
  "│ ○ Verify money parsing · next",
  "│   on accepted ⇥ land + install",
  "○ Merge workers, run daily · next",
] as const

/** Every item's text: none is in the transcript. */
const TEXTS = ["Close old Claude panes", "Money parsing r1", "Verify money parsing", "Merge workers, run daily", "land + install"] as const

/** A frame's lines above the dock's rule: the transcript and the composer. */
const above = (frame: string) => frame.split("\n").slice(0, frame.split("\n").findIndex((line) => line.includes("────")))

/** The dock's lines while it holds the keys, its tab line to its hint line, the caret's column cut. */
const panel = (frame: string) => {
  const lines = frame.split("\n")
  const at = lines.findIndex((line) => /^ (?:› | {2})◆ \d+ subagents?  ·/.test(line))
  const end = lines.findIndex((line, index) => at >= 0 && index > at && line.includes("Esc back"))
  if (at < 0 || end < 0) return []
  const hint = (lines[end] ?? "").trim().split(/ {2,}/)[0] ?? ""
  return [...lines.slice(at, end).map((line) => line.replace(/^ (?:› | {2})/, "").trimEnd()), hint]
}

const ROOT = fileURLToPath(new URL("..", import.meta.url))

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/queue-panel.test.ts: skipped. Set OPENCODE_DEV to the fork.")
describe.skipIf(!fork)("the Queue tab", () => {
  const kept = keptScratch(Boolean(fork), "queue-panel-")
  test("the dock counts the queue, /queue and a click on the count open the plan, and the transcript holds none of it", kept.test(async () => {
    const out = kept.dir("queue-panel-")
    const child = owned(["bunx", "opencode-drive", "run", "scenarios/queue-panel.ts"], {
      cwd: ROOT,
      env: { ...process.env, SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: join(out, "media") },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const output = await new Response(child.stdout).text()
    const errors = await new Response(child.stderr).text()
    const code = await child.exited
    const timeouts = readdirSync(out)
      .filter((name) => name.endsWith(".timeout.txt"))
      .map((name) => readScratchFileSync(join(out, name), "utf8"))
    expect(code, `${output}${errors}`.slice(-5000) + timeouts.join("\n")).toBe(0)
    const frame = (name: string) => readScratchFileSync(join(out, `queue-panel-${name}.txt`), "utf8")

    const bar = frame("bar")
    expect(bar).toContain(REPLY)
    expect(bar).toMatch(/^ ◆ 0 subagents {2}· {2}0 shells {2}· {2}4 queued, 1 needs you$/m)
    for (const text of TEXTS) expect({ text, shown: above(bar).some((line) => line.includes(text)) }).toEqual({ text, shown: false })

    const tab = frame("tab")
    // The dock's tab line, the plan's first lines up to the dock's row limit, how many more, and the tab line's keys.
    expect(panel(tab)).toEqual([
      expect.stringMatching(/^◆ 0 subagents {2}· {2}0 shells {2}· {2}4 queued, 1 needs you$/),
      ...PLAN.slice(0, CAP),
      `+${PLAN.length - CAP} more`,
      "Down rows · ←/→ tabs · Esc back",
    ])
    // The transcript above the dock holds none of the queue.
    for (const text of TEXTS) expect({ text, shown: above(tab).some((line) => line.includes(text)) }).toEqual({ text, shown: false })

    expect(frame("closed")).not.toContain("on accepted ⇥")
    expect(frame("closed")).not.toContain("Esc back")
    expect(panel(frame("clicked"))).toContain(PLAN[2])

    // Enter answers an item: the agent's choices, else the queue's own, and a line of one's own; each answer reaches the agent as one message.
    for (const shown of ["Close old Claude panes", "Done / no longer needed", "Still needed", "Type your own answer"]) expect(frame("builtins")).toContain(shown)
    for (const shown of ["Merge workers, run daily", "Run it tonight", "After the merge", "Skip today", "Type your own answer"]) expect(frame("choices")).toContain(shown)
    expect(frame("typed")).toContain(TYPED.reply)
    expect(frame("picked")).toContain(PICKED.reply)
    expect(panel(frame("answered"))).toContain("! Close old Claude panes · needs you · answered: Keep the two newest")
    // The last item, past the row limit: the window follows the caret onto it and says where it is.
    const last = panel(frame("answered-last"))
    expect(last).toContain("○ Merge workers, run daily · next · answered: Run it tonight")
    expect(last).toContain("4 of 4")
    expect(last.at(-1)).toStartWith("Enter answer · ")
  }), hangGuard("fork-turn"))
})
