// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A background shell that failed after its turn, its stop notice as the fork's shell makes it (sim-tui/server.ts
// `shellEnd`: no hand-written state), at verbosity low on the simulated TUI (sim-tui/) at 120 columns. Exit 3 counts
// as `1 shell failed` in the error tone everywhere the fold draws it: the stretch's activity row, the notice line of a
// stretch with no work (`✗ 1 shell failed`), and the transcript map (`Shell failed`); a command that ran past its
// timeout reads failed too; exit 0 reads finished, in no error tone.
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { type Model, ranShell, reasoning, shellEnd, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-shell-failed.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 120, height: 50 }

App.bootTest(BOOT)

const COMMAND = "sh /tmp/check.sh"
const ASK = { failed: "Run the check.", finished: "Run the check again.", alone: "Just say hi.", timedOut: "Say hi once more." } as const
type Case = keyof typeof ASK
/** How each case's background shell ended. */
const ENDS = {
  failed: { status: "exited", exit: 3 },
  finished: { status: "exited", exit: 0 },
  alone: { status: "exited", exit: 3 },
  timedOut: { status: "timeout" },
} as const
/** The line each case's notice counts on. */
const LINES = { failed: "1 shell failed", finished: "1 shell finished", alone: "1 shell failed", timedOut: "1 shell failed" } satisfies Record<Case, string>
/** A turn that ran a command after a thought, then ended; the two last asks' turns only answer, so no work is in their stretch. */
const WORKED = [[reasoning("Check it."), ranShell({ id: "call_a", command: COMMAND, output: "started\n" })], [text("")]]
const ANSWERED = [[text("Hi.")]]
const STEPS = new Map<string, typeof WORKED>([
  [ASK.failed, WORKED],
  [ASK.finished, WORKED],
  [ASK.alone, ANSWERED],
  [ASK.timedOut, ANSWERED],
])
const model: Model = ({ step, text: prompt }) => STEPS.get(prompt)?.[step] ?? []

type Span = { readonly text: string; readonly fg: string }
type Seen = { readonly line: string; readonly spans: ReadonlyArray<Span>; readonly map: string; readonly mapSpans: ReadonlyArray<Span> }
const lineOf = (frame: App.Frame, words: string) => frame.lines.find((line) => line.spans.map((span) => span.text).join("").includes(words))
const spansOf = (frame: App.Frame, words: string): ReadonlyArray<Span> => (lineOf(frame, words)?.spans ?? []).map((span) => ({ text: span.text, fg: span.fg }))
const textOf = (spans: ReadonlyArray<Span>) => spans.map((span) => span.text).join("").trimEnd()
/** The colour of the span holding `words`. */
const fgOf = (spans: ReadonlyArray<Span>, words: string) => spans.find((span) => span.text.includes(words))?.fg ?? "none"
const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-shell-failed", seed, model, title: () => "failed" }, (tui) =>
    Effect.gen(function* () {
      const seen: Partial<Record<Case, Seen>> = {}
      for (const each of ["failed", "finished", "alone", "timedOut"] as const) {
        const root = tui.server.session({ title: ASK[each] })
        tui.server.enqueue(root, ASK[each], "steer")
        yield* tui.advance(3_000)
        tui.server.notice(root, shellEnd({ id: "sh_1", command: COMMAND, output: "BAD_4", ...ENDS[each] }))
        yield* tui.navigate(root)
        yield* tui.until(ASK[each], has(LINES[each]))
        yield* tui.advance(500)
        const folded = tui.frame()
        yield* tui.press({ name: "x", ctrl: true })
        yield* tui.press({ name: "g" })
        yield* tui.until("the map", has("Shell "))
        yield* tui.advance(300)
        const mapped = tui.frame()
        yield* tui.press({ name: "escape" })
        yield* tui.until("the transcript", (frame) => !has("Shell ")(frame))
        const spans = spansOf(folded, LINES[each])
        const mapSpans = spansOf(mapped, "Shell ")
        seen[each] = { line: textOf(spans), spans, map: textOf(mapSpans), mapSpans }
      }
      return seen
    }),
  )

seeded("a shell that exits non-zero or times out reads failed in the error tone in the activity row, the notice line and the map", ({ seed, expect }) =>
  Effect.gen(function* () {
    const seen = yield* play(seed)
    const line = (each: Case) => seen[each]?.line
    const map = (each: Case) => seen[each]?.map
    const tone = (each: Case, words: string) => fgOf(seen[each]?.spans ?? [], words)
    const mapTone = (each: Case, words: string) => fgOf(seen[each]?.mapSpans ?? [], words)
    expect(line("failed")).toBe("  + 1 command, 1 thought, 1 shell failed")
    expect(line("finished")).toBe("  + 1 command, 1 thought, 1 shell finished")
    // No work in the stretch: Prime's notice line.
    expect(line("alone")).toBe("  ✗ 1 shell failed")
    expect(line("timedOut")).toBe("  ✗ 1 shell failed")
    // The error tone: the failure's words differ from a finish's and from the row's other counts.
    const failure = tone("failed", "1 shell failed")
    expect(failure).not.toBe(tone("finished", "1 shell finished"))
    expect(failure).not.toBe(tone("failed", "1 command"))
    expect(tone("alone", "1 shell failed")).toBe(failure)
    expect(tone("timedOut", "1 shell failed")).toBe(failure)
    // The map names it failed in the same tone; a finish is not.
    expect(map("failed")).toContain("Shell failed")
    expect(map("timedOut")).toContain("Shell failed")
    expect(map("finished")).toContain("Shell finished")
    expect(mapTone("failed", "failed")).toBe(failure)
    expect(mapTone("finished", "finished")).not.toBe(failure)
  }),
)

App.closeTest()
