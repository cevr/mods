// accept: deep (27.8 s alone on a quiet host: 1-minute load 11.1–13.9 on 12 cores; it boots real OpenCode and drives its scenario through events that take that long)
// Public UI seam: real OpenCode with the fork's background shells, Prime and a
// scripted model (scenarios/prime-shells.ts). Read off the frames: a
// foreground call past its limit moves to the background, returns its handle
// and its row says so; the agent lists the shells, checks, waits on and kills
// it through its handle, and starts one in the background; the reader's
// ctrl+b moves a blocking
// call; the dock's count opens its Jobs tab, where ctrl+d on a row kills one; the
// dock's count follows each move and kill, and its line goes once none runs.
import { readScratchFileSync } from "./read-path.ts"
import { beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { envelopesInJson } from "../sim/envelopes.ts"
import { dockOf, litLines } from "../scenarios/dock-frame.ts"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

const label = "prime-shells"
const names = ["moved", "list", "killed", "blocking", "user", "user-list", "user-killed"] as const
const frames = {} as Record<(typeof names)[number], ReadonlyArray<string>>
let requests: ReadonlyArray<string> = []
/** The list frame's lit words: the dock's caret, a highlight (cmd/prime/dock-lit.ts). */
let listLit: ReadonlyArray<string> = []
/** The shell stop notices a model request (as JSON) carries, in either envelope (envelope.ts). */
const shellNotices = (request: string) => envelopesInJson(request).filter((each) => each.kind === "shell")

/** The transcript's lines, without the sidebar's column. */
const transcript = (lines: ReadonlyArray<string>) => lines.map((line) => line.slice(0, 108).trimEnd())
const lineOf = (lines: ReadonlyArray<string>, needle: string | RegExp) =>
  transcript(lines)
    .map((line) => line.trim())
    .find((line) => (typeof needle === "string" ? line.includes(needle) : needle.test(line)))
const DOCK = /^◆ \d+ subagents?/
/**
 * The tool results the scripted model was sent, in order: each request's results after its last assistant
 * message. A host notice (the reader's ctrl+b) may follow a result in the same request.
 */
const results = () =>
  requests.flatMap((request) => {
    const body = JSON.parse(request) as { body?: { messages?: ReadonlyArray<{ role: string; content: unknown }> }; messages?: ReadonlyArray<{ role: string; content: unknown }> }
    const messages = body.body?.messages ?? body.messages ?? []
    const turn = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1)
    return turn.filter((message) => message.role === "tool").map((message) => String(message.content))
  })

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/prime-shells.test.ts: skipped. Set OPENCODE_DEV to the fork.")
describe.skipIf(!fork)("background shells in Prime", () => {
  const kept = keptScratch(Boolean(fork), "prime-shells-")
  beforeAll(kept.test(async () => {
    const out = kept.dir("prime-shells-")
    const child = owned(["bunx", "opencode-drive", "run", "scenarios/prime-shells.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: join(out, "media") },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    const timeout = join(out, `${label}-timeout.txt`)
    if (code !== 0) throw new Error(`prime-shells scenario exited ${code}:\n${(stdout + stderr).slice(-5000)}\n${existsSync(timeout) ? readFileSync(timeout, "utf8") : ""}`)
    for (const name of names) frames[name] = readScratchFileSync(join(out, `${label}-${name}.txt`), "utf8").split("\n")
    requests = JSON.parse(readFileSync(join(out, `${label}-requests.json`), "utf8"))
    listLit = litLines(readScratchFileSync(join(out, `${label}-list.lit.txt`), "utf8"))
  }), hangGuard("generated-schedule"))

  test("past its limit, a foreground call moves to the background: its row says so, and the dock counts it", kept.test(() => {
    const moved = frames.moved
    expect(lineOf(moved, "Ran printf")).toBe("● Ran printf 'tick 1\\n'; sleep 600 · moved to the background")
    // The row's body is the handle's output, without the header the row already says.
    expect(transcript(moved).join("\n")).toMatch(/moved to the background\n\s*│ tick 1\n\s*│ PID: \d+\n\s*│\n\s*│ Do not start another copy while it is running\.\n/)
    expect(lineOf(moved, "Started printf")).toBe("● Started printf 'bg\\n'; sleep 600 in the background")
    expect(lineOf(moved, DOCK)).toBe("◆ 0 subagents  ·  2 jobs")
  }))

  test("the agent gets the shell's handle at the move: its header, its output so far and how to act on it", kept.test(() => {
    const [moved] = results()
    expect(moved).toMatch(/^(sh_\w+) · running · \d+(?:\.\d)? s · moved to the background at its 2 s limit\ntick 1\nPID: \d+\n\nDo not start another copy while it is running\.\n\nIt keeps running, and you will be notified when it ends\. /)
    expect(moved).toMatch(/shell\(\{ action: "check", id: "sh_\w+" \}\) checks it, shell\(\{ action: "wait", id: "sh_\w+", ms: <ms> \}\) waits for it to end, shell\(\{ action: "kill", id: "sh_\w+" \}\) stops it\./)
    const started = results()[4]
    // Its `bg` line may or may not have been written by the time the handle is taken.
    expect(started).toMatch(/^sh_\w+ · running · \d+(?:\.\d)? s · started in the background\n(\(no output yet\)|bg)\nPID: \d+\n\nIt keeps running/)
  }))

  test("the agent lists, checks, waits on and kills through the handle; a kill it asked for sends it no stop notice", kept.test(() => {
    const [moved, listed, checked, waited, started, killedLong, killedBg] = results()
    const long = /^(sh_\w+) · /.exec(moved ?? "")?.[1]
    const bg = /^(sh_\w+) · /.exec(started ?? "")?.[1]
    expect(long).toBeDefined()
    expect(bg).toBeDefined()
    expect(listed).toBe(`${long} · running · ${/ · (\d+(?:\.\d)? s) · /.exec(listed ?? "")?.[1]} · 7 bytes · Long sleeper`)
    expect(checked).toMatch(new RegExp(`^${long} · running · \\d+(?:\\.\\d)? s · next 7\ntick 1\n$`))
    expect(waited).toMatch(new RegExp(`^${long} · running · \\d+(?:\\.\\d)? s · still running after waiting 0\\.5 s · next 7\n\\(no new output\\)$`))
    expect(killedLong).toMatch(new RegExp(`^${long} · killed SIGTERM · \\d+(?:\\.\\d)? s · next 7\n\\(no new output\\)$`))
    // The kill shows the `bg` line only if the start's handle didn't already.
    const seen = /started in the background\nbg\n/.test(started ?? "")
    expect(killedBg).toMatch(new RegExp(`^${bg} · killed SIGTERM · \\d+(?:\\.\\d)? s · next 3\n${seen ? "\\(no new output\\)$" : "bg\n$"}`))
    // Its rows, named for what they did.
    const killed = frames.killed
    expect(lineOf(killed, "Listed shells")).toBe("● Listed shells")
    expect(lineOf(killed, /^● Checked sh_/)).toBe(`● Checked ${long}`)
    expect(lineOf(killed, /^● Waited on sh_/)).toBe(`● Waited on ${long}`)
    expect(lineOf(killed, `● Killed ${long}`)).toBe(`● Killed ${long}`)
    expect(lineOf(killed, `● Killed ${bg}`)).toBe(`● Killed ${bg}`)
    // Nothing left active: the dock's count line is not drawn.
    expect(lineOf(killed, DOCK)).toBeUndefined()
    expect(requests.some((request) => shellNotices(request).some((each) => each.attributes.id === long || each.attributes.id === bg))).toBe(false)
    // The reader's kill later does send one: the check above can see a notice.
    expect(requests.some((request) => shellNotices(request).length > 0)).toBe(true)
  }))

  test("a click on the dock's count and → give the dock the keys on its Jobs tab, whose count the tab line names: each shell's kind, title, last line, state, time and start, newest first", kept.test(() => {
    const list = dockOf(transcript(frames.list))
    expect(list.tabs).toBe("◆ 0 subagents  ·  2 jobs")
    // The caret is on the Jobs tab: its count is the one label lit.
    expect(listLit).toEqual(["2 jobs"])
    expect(list.rows).toEqual([
      expect.stringMatching(/^[◇◈◆] shell +Background sleeper  bg +running +\d+s +started \d\d:\d\d$/),
      expect.stringMatching(/^[◇◈◆] shell +Long sleeper +tick 1 +running +\d+s +started \d\d:\d\d$/),
    ])
    expect(list.hints).toBe("Down rows · ←/→ tabs · Esc back")
  }))

  test("a blocking call has no limit; ctrl+b moves it, and the agent hears the reader did", kept.test(() => {
    expect(lineOf(frames.blocking, "Press ctrl+b")).toBe("Press ctrl+b to move running work to the background")
    const user = frames.user
    expect(lineOf(user, "Ran sleep 300")).toBe("● Ran sleep 300 · moved to the background")
    expect(transcript(user).join("\n")).toMatch(/Ran sleep 300 · moved to the background\n\s*│ \(no output yet\)\n/)
    expect(results().at(-1)).toMatch(/^sh_\w+ · running · \d+(?:\.\d)? s · moved to the background by the user\n\(no output yet\)\n/)
    expect(lineOf(user, DOCK)).toBe("◆ 0 subagents  ·  1 job")
  }))

  test("ctrl+d on the shell's row kills it; it leaves the dock with the count line; the agent is told with its final handle", kept.test(() => {
    expect(lineOf(frames["user-list"], DOCK)).toBeUndefined()
    expect(dockOf(transcript(frames["user-list"])).open).toBe(false)
    expect(lineOf(frames["user-killed"], "Heard the blocking sleeper was killed.")).toBeDefined()
    expect(
      requests.some((request) => shellNotices(request).some((each) => each.attributes.command === "sleep 300" && /^sh_\w+ · killed SIGTERM · /.test(each.body))),
    ).toBe(true)
    expect(lineOf(frames["user-killed"], DOCK)).toBeUndefined()
  }))
})
