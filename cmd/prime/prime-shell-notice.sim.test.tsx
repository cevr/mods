// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A background shell's stop notice beside the tool-call groups in the Prime transcript on the simulated TUI
// (sim-tui/), at its first SEEDS seeds, at verbosity medium, where each step's calls are Prime's own group: a
// shell that finished, failed or was cancelled just below a group is that group's node, one piece of its header
// (`· 1 shell finished`, `· 1 shell failed`) and its last row, `└ Shell finished · <command>` over its answer, never
// a row of its own; at All its whole answer. A notice with no group just above (the first thing in a turn) is a
// member of the notice fold instead (mods/prime/notice.ts `noticeHost`, mods/prime/notices.ts): `● 1 shell finished`.
import { Boolean as Bool, Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, ranShell, shellEnd, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-shell-notice.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = {
  file: FILE,
  plugins: ["cmd/prime"],
  width: 72,
  height: 40,
  // Each step's calls Prime's own group; the default (low) folds them into the host's activity row.
  config: { session: { verbosity: "medium" } },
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

/** Each case's transcript at the level the file opens on, and the first case's at All. */
const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-shell-notice", seed, model, title: () => "shell" }, (tui) =>
    Effect.gen(function* () {
      deliver = (sessionID, state) => tui.server.notice(sessionID, shellNotice(state))
      const frames: Record<string, ReadonlyArray<string>> = {}
      const roots: Record<string, string> = {}
      for (const { ask } of CASES) {
        const root = tui.server.session({ title: ask })
        roots[ask] = root
        tui.server.enqueue(root, ask, "steer")
        yield* tui.advance(3_000)
        yield* tui.navigate(root)
        yield* tui.until(ask, has(DONE))
        yield* tui.advance(500)
        frames[ask] = transcript(tui.text())
      }
      // The first case again, then Ctrl+O twice: All.
      yield* tui.navigate(roots[FINISHED]!)
      yield* tui.until(FINISHED, has(FINISHED))
      yield* tui.press(ctrlO)
      yield* tui.advance(500)
      yield* tui.press(ctrlO)
      yield* tui.advance(500)
      frames.all = transcript(tui.text())
      // Back to where the plugin started, for the next seed.
      yield* tui.press(ctrlO)
      yield* tui.advance(500)
      return frames
    }),
  )

/** A case's transcript: its prompt, the first step's group with the shell's notice as its last node, the second step, the answer. */
const joined = (ask: string, glyph: string, ending: string, answer: string, tail: ReadonlyArray<string> = []) => [
  ` ┃ ${ask}`,
  "",
  `  ${glyph} Ran 2 commands · 1 shell ${ending}`,
  "  ├ Ran bun test, bun lint",
  "  │ │ ok",
  `  └ Shell ${ending} · bun run build`,
  `    ${answer}`,
  "",
  ...tail,
  "  ● todowrite",
  "",
  "  All green.",
  "                                                10:00 AM ET · 15:00 UTC",
]

seeded("a shell that ended below a group is its last node and a piece of its header, finished, failed or cancelled; first in a turn it keeps its own row", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* play(seed)
    expect(frames[FINISHED]).toEqual(joined(FINISHED, "●", "finished", "built in 2s"))
    // A failure reads in the header's failure grammar: the error glyph and tone, as a failed call's count does.
    expect(frames[FAILED]).toEqual(joined(FAILED, "✗", "failed", "1 error"))
    expect(frames[CANCELLED]).toEqual(joined(CANCELLED, "●", "cancelled", "built in 2s"))
    expect(frames[FIRST]).toEqual([
      ` ┃ ${FIRST}`,
      "",
      "  ● 1 shell finished",
      "",
      "  ● Ran bun test, bun lint",
      "    │ ok",
      "",
      "  ● todowrite",
      "",
      "  All green.",
      "                                                10:00 AM ET · 15:00 UTC",
    ])
    // At All the shell stays the group's last node, its answer whole under it.
    expect(frames.all?.slice(0, 9)).toEqual([
      ` ┃ ${FINISHED}`,
      "",
      "  ● Ran 2 commands · 1 shell finished",
      "  ├ ✓ shell · bun test · ↑ 1 ↓ 1 lines · 0ms",
      "  │ ╰─ ok",
      "  ├ ✓ shell · bun lint · ↑ 1 ↓ 1 lines · 0ms",
      "  │ ╰─ ok",
      "  └ Shell finished · bun run build",
      "    built in 2s",
    ])
  }),
)

App.closeTest()
