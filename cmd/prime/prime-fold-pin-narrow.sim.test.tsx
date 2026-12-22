// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The open fold's header pinned over the transcript at 37 columns (sim-tui/fold-pin.ts plays it): once the
// reader scrolls into an opened activity row's rows its header draws pinned, as the transcript's first row at the
// bottom and under the pinned prompt scrolled up; a click on it folds the run again, its folded row in view, under
// the pinned prompt when the view stays scrolled up.
import { Effect, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import { ASK, DONE, FIRST, type Frames, header, play } from "../../sim-tui/fold-pin.ts"

const FILE = "cmd/prime/prime-fold-pin-narrow.sim.test.tsx"
/** Seeds this file runs: a seed plays two runs (a short answer and a tall one), opens each, scrolls and folds it. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const WIDTH = 37
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: WIDTH, height: 30 }

App.bootTest(BOOT)

/** Each scenario at `seed`, played once a seed: the tests read the same runs. */
const played = new Map<string, Frames>()
const scenario = (seed: number, tall = false) =>
  Option.match(Option.fromUndefinedOr(played.get(`${seed}-${tall}`)), {
    onSome: Effect.succeed,
    onNone: () => play(BOOT, "prime-fold-pin-narrow", seed, tall).pipe(Effect.tap((frames) => Effect.sync(() => played.set(`${seed}-${tall}`, frames)))),
  })
const headers = (shown: ReadonlyArray<string>, mark: "+" | "−") => shown.filter(header(mark))

seeded("with the opened row's header in view nothing is pinned: one header line", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { open } = yield* scenario(seed)
    expect(headers(open, "−")).toHaveLength(1)
    expect(open.findIndex(header("−"))).toBeGreaterThan(FIRST)
  }),
)

seeded("at the bottom, its header scrolled off, the first row is the header pinned as the open row reads, in its narrow form, never cut to nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { open, bottom } = yield* scenario(seed)
    expect(bottom.join("\n")).toContain(DONE)
    expect(bottom.join("\n")).not.toContain(`┃ ${ASK}`)
    expect(header("−")(bottom[FIRST] ?? "")).toBe(true)
    expect(headers(bottom, "−")).toHaveLength(1)
    expect(Array.from(bottom[FIRST] ?? "").length).toBeLessThanOrEqual(WIDTH)
    expect(bottom[FIRST]).toBe(open.find(header("−")) ?? "")
    expect(bottom[FIRST]?.trim()).toMatch(/^− \d+ \w+.*…$/)
  }),
)

seeded("scrolled up into its rows, the header pins directly under the pinned prompt", ({ seed, expect }) =>
  Effect.gen(function* () {
    for (const tall of [false, true]) {
      const { away } = yield* scenario(seed, tall)
      expect(away[FIRST]).toContain(`┃ ${ASK}`)
      expect(header("−")(away[FIRST + 1] ?? "")).toBe(true)
      expect(headers(away, "−")).toHaveLength(1)
    }
  }),
)

seeded("a click on the pinned header folds the run: the folded row in view, nothing pinned", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { folded } = yield* scenario(seed)
    expect(headers(folded, "+")).toHaveLength(1)
    expect(headers(folded, "−")).toHaveLength(0)
    expect(folded.join("\n")).toContain(DONE)
  }),
)

seeded("with an answer taller than the view, the folded row lands right under the pinned prompt, not hidden by it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { folded } = yield* scenario(seed, true)
    expect(folded[FIRST]).toContain(`┃ ${ASK}`)
    expect(header("+")(folded[FIRST + 1] ?? "")).toBe(true)
    expect(headers(folded, "−")).toHaveLength(0)
  }),
)

App.closeTest()
