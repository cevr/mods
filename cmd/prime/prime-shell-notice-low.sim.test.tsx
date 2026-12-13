// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A background shell's stop notice beside the tool-call groups in the Prime transcript on the simulated TUI
// (sim-tui/), at its first SEEDS seeds, at the default verbosity (low): the host folds each step's calls into
// its own activity row (`+ 2 commands`), which mounts none of Prime's groups, so the notice keeps its own row and is
// never left with no row and no label (mods/prime/tui/shown.ts).
import { Boolean as Bool, Effect, Schema } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, ranShell, text } from "../../sim-tui/server.ts"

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
const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
/** A background shell's stop notice as the shell tool delivers it: its answer inside the envelope, its command as its title. */
const shellNotice = (state: Ending) => ({
  text: `<background-result kind="shell" id="s" state="${state}" command="bun run build">\n${ANSWERS[state]}\n</background-result>`,
  description: "bun run build",
  metadata: asJson({ source: "shell", state }),
})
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

/** Each case's transcript at the level the file opens on. */
const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-shell-notice-low", seed, model, title: () => "shell" }, (tui) =>
    Effect.gen(function* () {
      deliver = (sessionID, state) => tui.server.notice(sessionID, shellNotice(state))
      const frames: Record<string, ReadonlyArray<string>> = {}
      for (const { ask } of CASES) {
        const root = tui.server.session({ title: ask })
        tui.server.enqueue(root, ask, "steer")
        yield* tui.advance(3_000)
        yield* tui.navigate(root)
        yield* tui.until(ask, has(DONE))
        yield* tui.advance(500)
        frames[ask] = transcript(tui.text())
      }
      return frames
    }),
  )

seeded("at the low verbosity a shell's notice keeps its own row beside the host's folded activity rows", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* play(seed)
    expect(frames[FINISHED]).toEqual([
      ` ┃ ${FINISHED}`,
      "",
      "  + 2 commands",
      "",
      "  ● Shell finished · bun run build",
      "  └ built in 2s",
      "",
      "  + 1 tool",
      "",
      "  All green.",
      "                                                10:00 AM ET · 15:00 UTC",
    ])
    expect(frames[FAILED]?.slice(4, 6)).toEqual(["  ✗ Shell failed · bun run build", "  └ 1 error"])
  }),
)

App.closeTest()
