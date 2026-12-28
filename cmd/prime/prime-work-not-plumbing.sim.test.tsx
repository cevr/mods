// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The owner's transcript shows the work, never the plumbing it ran in, on the simulated TUI (sim-tui/) with Prime
// loaded by path, at 120 and 40 columns: a kernel call that made three calls counts them on the collapsed activity
// row as the calls they were, beside the turn's thought, and opened draws each with its state and result under the
// call's description; a kernel call that called no tool is its code (`code · const total = 1 + 1`); while a kernel
// call runs, the loader names the call it has in flight (`Running bun run build`); a call kept running in the
// background, once its letter comes, reads as the work it was and how it ended (`shell bun test finished`), counted
// with the notices on the activity row. No frame says "cell" or "handle", and the row's counts are what opening it
// draws (mods/prime/group.ts, kernel.ts, notices.ts, pending.ts). Drawing only: what the model reads is unchanged.
import { Array as Arr, Effect, Schema } from "effect"
import { type Counts, counts } from "../../sim-tui/activity-rule.ts"
import * as App from "../../sim-tui/app.ts"
import { called, held, MODEL_REF, type Model, reasoning, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-work-not-plumbing.sim.test.tsx"
/** Seeds this file runs: a seed plays one turn and reads it at both widths. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 120, height: 60 }

App.bootTest(BOOT)

const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
const ASK = "Survey the repo and start the suite."
/** The same ask, played in a session the TUI opens only once its notices are in. */
const LATER = "Survey the repo again and start the suite."
const ASKS = [ASK, LATER]
const DONE = "Started."
/** A kernel call that made three calls (mods/kernel/operations.ts records them in its metadata). */
const SURVEY = asJson({
  operations: [
    { tool: "shell", status: "completed", input: { command: "git status --short" }, output: "M a.ts\n", metadata: { exit: 0 } },
    { tool: "read", status: "completed", input: { path: "README.md" }, output: "# Readme\n" },
    { tool: "grep", status: "completed", input: { pattern: "TODO", path: "src" }, output: "src/a.ts:1: TODO\n" },
  ],
})
/** A kernel call whose call a cut kept running in the background: its record says so, its answer names the handle. */
const SUITE = asJson({ operations: [{ tool: "shell", status: "running", input: { command: "bun test" }, output: "→ h_1", handle: "h_1" }] })
/** A kernel call in flight: one call done, one running. */
const BUILD = asJson({
  operations: [
    { tool: "read", status: "completed", input: { path: "package.json" }, output: "{}" },
    { tool: "shell", status: "running", input: { command: "bun run build" } },
  ],
})
/** The same call once it ended, its shell with it. */
const BUILT = asJson({
  operations: [
    { tool: "read", status: "completed", input: { path: "package.json" }, output: "{}" },
    { tool: "shell", status: "completed", input: { command: "bun run build" }, output: "", metadata: { exit: 0 } },
  ],
})
const STILL = "→ h_1\n[still running, each a handle whose end wakes this session: h_1]"

/**
 * The folded turn, by the calls the fork counts. The suite's call runs on past its kernel call: a fork that counts
 * calls from their start counts it as the command it is, one that counts finished calls counts its kernel call as a tool.
 */
const FOLDED: Readonly<Record<Counts, string>> = {
  started: "+ 3 commands, 1 thought, 2 reads, 3 tools",
  finished: "+ 2 commands, 1 thought, 2 reads, 4 tools",
}

/** The session whose turn holds a kernel call now. */
let holding = ""
const model: Model = ({ step, users, sessionID }) => {
  // A worker's session answers once.
  if (!ASKS.includes(users[0] ?? "")) return Arr.take([text("Reviewed.")], Number(step === 0))
  if (step === 1) holding = sessionID
  return (
    [
      [
        reasoning("Survey the repo first."),
        called({ id: "call_survey", tool: "kernel", input: { description: "Survey the repo", code: "await tools.shell({ command: 'git status --short' })" }, output: "M a.ts", metadata: SURVEY }),
        called({ id: "call_sum", tool: "kernel", input: { code: "const total = 1 + 1\ntotal" }, output: "2" }),
        called({ id: "call_suite", tool: "kernel", input: { description: "Start the suite", code: "tools.shell({ command: 'bun test' })" }, output: STILL, metadata: SUITE }),
        subagent({ id: "call_worker", input: { description: "Review the change", prompt: "Review it.", background: true }, title: "Review the change", agent: "worker", model: MODEL_REF }),
      ],
      [held({ id: "call_build", tool: "kernel", input: { description: "Build it", code: "await tools.read({ path: 'package.json' })" }, metadata: BUILD })],
      [text(DONE)],
    ][step] ?? []
  )
}

/** The kept call's end, in its letter (mods/wake/handle.ts `letterOf`), and a job's end. */
const LETTER = {
  text: "1 handle settled. Read each with `await tools.handles.get(id)`.\n- h_1 call shell: succeeded",
  description: "1 handle settled",
  metadata: asJson({
    source: "handles",
    handles: [{ id: "h_1", kind: "call", disposition: "succeeded", at: 1, tool: "shell", record: { tool: "shell", status: "completed", input: { command: "bun test" }, output: "12 pass", handle: "h_1" } }],
    more: 0,
  }),
}
const JOB = { text: "Job j1 ended.", description: "job j1 ended · suite", metadata: asJson({ source: "wake", kind: "job" }) }

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
const ctrlO = { name: "o", ctrl: true } as const
/** The transcript from the prompt to the answer's end, each line trimmed, blank lines dropped. */
const run = (frame: ReadonlyArray<string>) => {
  const lines = frame.map((line) => line.trim())
  const start = lines.findIndex((line) => line.includes("Survey the repo"))
  const end = lines.findIndex((line, at) => at > start && /\d{2}:\d{2} UTC$/.test(line))
  return lines.slice(start, end).filter((line) => line !== "")
}
const PLUMBING = [/\bcells?\b/i, /\bhandles?\b/i]

interface Played {
  /** Every frame read, by its name. */
  readonly frames: Readonly<Record<string, ReadonlyArray<string>>>
}

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-work-not-plumbing", seed, model, title: () => "survey" }, (tui) =>
    Effect.gen(function* () {
      const frames: Record<string, ReadonlyArray<string>> = {}
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("the build runs", has("bun run build"))
      yield* tui.advance(300)
      frames.running = tui.text()
      tui.server.exit(holding, "built", BUILT)
      yield* tui.until("the answer", has(DONE))
      // The same turn in a session the TUI has not opened; the kept call's letter and a job's end come after it, as
      // the wake delivers them, and the TUI reads them all when it opens the session.
      const later = tui.server.session({ title: "later" })
      tui.server.enqueue(later, LATER, "steer")
      yield* tui.advance(1_000)
      tui.server.exit(holding, "built", BUILT)
      yield* tui.advance(1_000)
      tui.server.notice(later, LETTER)
      tui.server.notice(later, JOB)
      yield* tui.navigate(later)
      yield* tui.until("the later turn", has(DONE))
      yield* tui.advance(500)
      for (const width of [120, 40]) {
        yield* tui.resize(width, 80)
        yield* tui.advance(300)
        frames[`collapsed ${width}`] = tui.text()
        yield* tui.press(ctrlO)
        yield* tui.advance(300)
        frames[`thoughts ${width}`] = tui.text()
        yield* tui.press(ctrlO)
        yield* tui.advance(300)
        frames[`open ${width}`] = tui.text()
        yield* tui.press(ctrlO)
        yield* tui.advance(300)
      }
      return { frames } satisfies Played
    }),
  )

seeded("the transcript shows the work a kernel call did and its background ends, never a cell or a handle", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { frames } = yield* play(seed)
    const frame = (name: string) => frames[name] ?? []
    const trimmed = (name: string) => frame(name).map((line) => line.trim())
    // (5) No frame, at either width and any level, says "cell" or "handle".
    expect(Object.keys(frames)).toHaveLength(7)
    for (const [name, lines] of Object.entries(frames))
      for (const word of PLUMBING) expect([name, lines.filter((line) => word.test(line))]).toEqual([name, []])

    // (3) While a kernel call runs, the loader names the call it has in flight.
    expect(trimmed("running")).toContain("⋯ Running bun run build · 0s")

    // (1) Folded, the turn is one row counting the calls its kernel calls made, beside its thought.
    expect(run(frame("collapsed 120"))).toEqual(["┃ Survey the repo again and start the suite.", FOLDED[yield* counts], DONE])
    // (4) The kept call's end and the job's are the work they were, counted on their line.
    expect(trimmed("collapsed 120")).toContain("◈ 1 shell finished, 1 job")

    // (2) Opened: each call with its state and result, under the description its kernel call carries; a kernel call
    // that called no tool is its code.
    const open = trimmed("open 120")
    for (const line of [
      "● Survey the repo · Start the suite",
      "├ ✓ shell · git status --short · ↑ 1 ↓ 1 lines · 0ms",
      "│ ╰─ M a.ts",
      "├ ✓ read · README.md · ↑ 1 ↓ 1 lines · 0ms",
      "├ ✓ grep · TODO in src · ↑ 1 ↓ 1 lines · 0ms",
      "├ ✓ code · const total = 1 + 1 · ↑ 2 ↓ 1 lines · 0ms",
      "├ ✓ shell · bun test · ↑ 1 ↓ 0 lines · 0ms",
      "● Build it",
      "└ ✓ shell · bun run build · ↑ 1 ↓ 0 lines · 1.0s",
      "◈ shell bun test finished",
      "◈ job j1 ended · suite",
    ])
      expect(open).toContain(line)

    // (6) The folded counts are what opening draws: each call row and thought, each notice row.
    const counted = (line: string) => line.replace(/^[+−◈] /, "").split(", ").reduce((sum, piece) => sum + Number.parseInt(piece, 10), 0)
    const activity = run(frame("collapsed 120"))[1] ?? ""
    expect(counted(activity)).toBe(open.filter((line) => /^[├└] [✓✗]/.test(line) || line.startsWith("∴ ")).length)
    expect(counted("◈ 1 shell finished, 1 job")).toBe(open.filter((line) => line.startsWith("◈ ") && !/^◈ \d/.test(line)).length)
    // Narrow, the same rows draw, and the line still counts no cell.
    expect(trimmed("open 40").filter((line) => /^[├└] [✓✗]/.test(line))).toHaveLength(8)
  }),
)

App.closeTest()
