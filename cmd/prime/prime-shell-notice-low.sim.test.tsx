// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A background shell's stop notice beside the tool-call groups in the Prime transcript on the simulated TUI
// (sim-tui/), at its first SEEDS seeds, at the default verbosity (low): the host folds the turn's work into one
// activity row, and a shell's notice in that stretch of work joins that row (Prime's layout
// `transcript.activityItem`, mods/prime/notices.ts `activityWords`): counted in it (`+ 2 commands, 1 tool, 1 shell
// finished`), no row of its own, and drawn once when the row opens, as the last node of Prime's call group above it
// (tui/notice.tsx). A notice first in a turn joins the row too, once the calls come, and opens where it came.
import { Boolean as Bool, Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, ranShell, shellEnd, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-shell-notice-low.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = {
  file: FILE,
  plugins: ["cmd/prime"],
  width: 72,
  height: 40,
}

App.bootTest(BOOT)

type Ending = "completed" | "error" | "cancelled"
const DONE = "All green."
const FINISHED = "Build it, then tidy."
const FAILED = "Build it again, then tidy."
const CANCELLED = "Build it once more, then tidy."
const FIRST = "Tidy after the build."
/** Each prompt's ending, and whether its shell's notice lands between the two steps (else before the first). */
const CASES = [
  { ask: FINISHED, state: "completed", between: true },
  { ask: FAILED, state: "error", between: true },
  { ask: CANCELLED, state: "cancelled", between: true },
  { ask: FIRST, state: "completed", between: false },
] satisfies ReadonlyArray<{ readonly ask: string; readonly state: Ending; readonly between: boolean }>
/** What each ending's shell answered. */
const ANSWERS = { completed: "built in 2s", error: "1 error", cancelled: "built in 2s" } satisfies Record<Ending, string>
/** How each ending's command ended: exit 0, exit 1, or stopped on request. */
const ENDS = { completed: { status: "exited", exit: 0 }, error: { status: "exited", exit: 1 }, cancelled: { status: "killed" } } as const
/** A background shell's stop notice as the fork's shell makes it for that end: its answer inside the envelope, its command as its title. */
const shellNotice = (state: Ending) => shellEnd({ id: "sh_1", command: "bun run build", output: ANSWERS[state], ...ENDS[state] })
let deliver: (sessionID: string, state: Ending) => void = () => {}
const model: Model = ({ sessionID, text: prompt, step }) => {
  const played = CASES.find((each) => each.ask === prompt)
  if (played && step === Bool.match(played.between, { onTrue: () => 1, onFalse: () => 0 })) deliver(sessionID, played.state)
  return [
    [ranShell({ id: "call_test", command: "bun test", output: "ok\n" }), ranShell({ id: "call_lint", command: "bun lint", output: "ok\n" })],
    [called({ id: "call_plan", tool: "todowrite", input: { todos: [] }, output: "[]" })],
    [text(DONE)],
  ][step] ?? []
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The transcript's lines: after the session's header to the composer, the ends trimmed and the blank tail dropped. */
const transcript = (frame: ReadonlyArray<string>) => {
  const lines = frame.map((line) => line.trimEnd())
  const start = lines.findIndex((line) => line.startsWith("  cwd ")) + 1
  const composer = lines.findLastIndex((line) => line === " ┃")
  const shown = lines.slice(start, composer)
  return shown.slice(shown.findIndex((line) => line !== ""), shown.findLastIndex((line) => line !== "") + 1)
}

const ctrlO = { name: "o", ctrl: true } as const
/** Prime's fold levels at the low verbosity, in the order Ctrl+O steps through them (mods/prime/detail.ts). */
const LEVELS = ["collapsed", "thoughts", "open"] as const

/** Each case's transcript at each fold level, the file's level last again. */
const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-shell-notice-low", seed, model, title: () => "shell" }, (tui) =>
    Effect.gen(function* () {
      deliver = (sessionID, state) => tui.server.notice(sessionID, shellNotice(state))
      const frames: Record<string, Record<(typeof LEVELS)[number], ReadonlyArray<string>>> = {}
      for (const { ask } of CASES) {
        const root = tui.server.session({ title: ask })
        tui.server.enqueue(root, ask, "steer")
        yield* tui.advance(3_000)
        yield* tui.navigate(root)
        yield* tui.until(ask, has(DONE))
        yield* tui.advance(500)
        const collapsed = transcript(tui.text())
        yield* tui.press(ctrlO)
        yield* tui.advance(500)
        const thoughts = transcript(tui.text())
        yield* tui.press(ctrlO)
        yield* tui.advance(500)
        const open = transcript(tui.text())
        yield* tui.press(ctrlO)
        yield* tui.advance(500)
        frames[ask] = { collapsed, thoughts, open }
      }
      return frames
    }),
  )

/** The opened group's glyph by how its shell ended. */
const GLYPHS = { completed: "●", error: "✗", cancelled: "●" } satisfies Record<Ending, string>
const END = ["", "  All green.", "                                                10:00 AM ET · 15:00 UTC"]

seeded("at the low verbosity a shell's notice joins the activity row above it, and draws once when the row opens", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* play(seed)
    const words = { completed: "finished", error: "failed", cancelled: "cancelled" } as const
    for (const { ask, state, between } of CASES) {
      if (!between) continue
      const word = words[state]
      const row = `2 commands, 1 tool, 1 shell ${word}`
      expect(frames[ask]?.collapsed).toEqual([` ┃ ${ask}`, "", `  + ${row}`, ...END])
      expect(frames[ask]?.thoughts).toEqual([` ┃ ${ask}`, "", `  + ${row}`, ...END])
      expect(frames[ask]?.open).toEqual([
        ` ┃ ${ask}`,
        "",
        `  − ${row}`,
        `  ${GLYPHS[state]} Ran 2 commands · 1 shell ${word}`,
        "  ├ ✓ shell · bun test · ↑ 1 ↓ 1 lines · 0ms",
        "  │ ╰─ ok",
        "  ├ ✓ shell · bun lint · ↑ 1 ↓ 1 lines · 0ms",
        "  │ ╰─ ok",
        `  └ Shell ${word} · bun run build`,
        `    ${ANSWERS[state]}`,
        "",
        "  ✓ todowrite  · ↑ 0 ↓ 1 lines · 0ms",
        "    ╰─ []",
        ...END,
      ])
    }
    // First in its turn, before any call: the stretch's row is the notice's too, once the calls come.
    expect(frames[FIRST]?.collapsed).toEqual([` ┃ ${FIRST}`, "", "  + 2 commands, 1 tool, 1 shell finished", ...END])
    // Opened, it draws first, where it came, its own group with what it answered.
    expect(frames[FIRST]?.open.slice(2, 8)).toEqual([
      "  − 2 commands, 1 tool, 1 shell finished",
      "",
      "  ● Shell finished · bun run build",
      "  └ built in 2s",
      "",
      "  ● Ran 2 commands",
    ])
  }),
)

App.closeTest()
