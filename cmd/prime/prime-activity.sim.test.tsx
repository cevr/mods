// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The low-verbosity activity row while a turn runs, on the simulated TUI
// (sim-tui/) with Prime loaded by path, each at its first SEEDS seeds: the
// model thinks and reads, then runs a command that the test holds. While it
// runs, the row folding the turn counts the work that finished (`1 thought,
// 1 read`), no `Running …` status stands in for the command, and the row does
// not spin: Prime's `Executing` row is the one loader on screen, and it turns.
// Once the command ends, the row counts it (`1 command, 1 thought, 1 read`). A
// fork that counts calls from their start (sim-tui/activity-rule.ts) names it
// while it runs too.
import { Effect, Option } from "effect"
import { type Counts, counts } from "../../sim-tui/activity-rule.ts"
import * as App from "../../sim-tui/app.ts"
import { longShell, type Model, ranRead, reasoning, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-activity.sim.test.tsx"
/** Seeds this file runs: a seed plays one short turn. */
const SEEDS = 4
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = {
  file: FILE,
  plugins: ["cmd/prime"],
  width: 100,
  height: 30,
  // The default verbosity (low) folds the turn into one activity row; spinners turn, as a real TUI's do.
  config: { animations: true },
}

App.bootTest(BOOT)

const ASK = "Thaw the workbox filesystem."
const COMMAND = "sleep 6; printf 'thawed\\n'"

const model: Model = ({ step }) =>
  [
    // A step that thinks and reads (it ends, so its thought is finished), then a step of the held command.
    [reasoning("The probe shows the filesystem frozen; thaw it."), ranRead({ id: "call_probe", path: "probe.txt", output: "frozen\n" })],
    [longShell({ id: "call_thaw", command: COMMAND })],
    [text("Thawed.")],
  ][step] ?? []

/** The activity row once the command ended, on either fork. */
const FINISHED = "+ 1 command, 1 thought, 1 read"
/** The activity row while the command runs, by the calls the fork counts. */
const RUNNING: Readonly<Record<Counts, string>> = { started: FINISHED, finished: "+ 1 thought, 1 read" }

const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u
/** The spinner glyph leading the first line that holds `label`, or "" when there is none. */
const glyph = (frame: ReadonlyArray<string>, label: string) => {
  const line = frame.find((each) => each.includes(label)) ?? ""
  return SPINNER.exec(line.slice(0, line.indexOf(label)))?.[0] ?? ""
}

interface Played {
  /** The activity row this fork owes while the command runs. */
  readonly owed: string
  /** The frame once the command runs. */
  readonly running: ReadonlyArray<string>
  /** The activity row's glyph and the Executing row's, at each of several clock readings while it runs. */
  readonly pairs: ReadonlyArray<readonly [string, string]>
  /** The frame once the turn answered. */
  readonly answered: ReadonlyArray<string>
}

/** The activity row of `frame`: the one line that counts the turn's thought, whole. */
const activity = (frame: ReadonlyArray<string>) => frame.flatMap((line) => [line.trimEnd()].filter((each) => each.includes("1 thought")))

const play_ = (seed: number) =>
  App.seed(BOOT, { key: "prime-activity", seed, model, title: () => "thaw" }, (tui) =>
    Effect.gen(function* () {
      const owed = RUNNING[yield* counts]
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("running", (frame) => frame.some((line) => line.includes(owed)) && frame.some((line) => line.includes("Executing")))
      const running = tui.text()
      const pairs: Array<readonly [string, string]> = []
      // Steps that are no multiple of the spinner's 80 ms, so the readings land at every phase of a frame.
      for (const ms of [0, 30, 50, 70, 110, 130, 170, 230, 290, 310]) {
        yield* tui.advance(ms)
        const frame = tui.text()
        pairs.push([glyph(frame, owed.slice(2)), glyph(frame, "Executing")])
      }
      tui.server.exit(tui.sessionID, "thawed\n")
      yield* tui.until("answered", (frame) => frame.join("\n").includes("Thawed.") && !frame.join("\n").includes("Executing"))
      return { owed, running, pairs, answered: tui.text() } satisfies Played
    }),
  )

seeded("beside a command running after a thought the activity row counts by the fork's rule, with no Running status, and counts the command once it ends", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { owed, running, answered } = yield* play(seed)
    expect(activity(running)).toEqual([`  ${owed}`])
    expect(activity(answered)).toEqual([`  ${FINISHED}`])
    expect(running.join("\n")).not.toMatch(/Running (kernel|command|shell)…/)
  }),
)

seeded("only the Executing row spins, and it turns; the activity row never does", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { pairs } = yield* play(seed)
    expect(pairs.every(([row, executing]) => row === "" && executing !== "")).toBe(true)
    // It turns: the readings span more than one frame.
    expect(new Set(pairs.map(([, executing]) => executing)).size).toBeGreaterThan(1)
  }),
)

/** The run at `seed`, played once a seed (both tests read the same run). */
const played = new Map<number, Played>()
const play = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play_(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

App.closeTest()
