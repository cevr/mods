// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock on a phone (owner, 2026-12-07, by a recording at a phone's width), on
// the simulated TUI (sim-tui/): the fork's real TUI in this process with Prime and
// the escape plugin loaded by path, in front of the server double, on a virtual
// clock. The root starts eight background workers, seven saying more than a
// phone's row holds and one saying "ok", and the wake server's stand-in answers
// one running job: `◆ 8 subagents · 1 job`.
//
// L4: a click on a count, or the caret on a tab (Down onto the tab line, ←/→),
// shows that tab's rows without Down into them, the same rows Down shows; Up or
// Escape from the tab line hides them. L2: a row keeps its name and track put
// and the rest moves a cell a step, so every word of it is read in turn; the row
// that fits never moves. L3: a sideways wheel step over a row, or shift+→ on the
// caret's row, moves it by hand and holds it there; once it leaves view the hold
// is gone and it moves again. L5: one marquee timer for the strip, at 250 ms,
// none while the dock is hidden or while no row moves.
import { Effect, Option, Schema } from "effect"
import type { JobShown } from "@dotfiles/opencode-wake/job"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, type Rpc, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-marquee.sim.test.tsx"
/** Seeds this file runs: a seed starts eight workers and walks the dock through the marquee's cycle. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
/** A phone's width: under rows.ts's COMPACT_WIDTH (60), tall enough that the height alone would not collapse it. */
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 45, height: 44 }

App.bootTest(BOOT)

const ASK = "Fix the eight parsers in eight workers."
const STARTED = "All eight workers are on it."
const WORKERS = Array.from({ length: 8 }, (_, at) => ({ id: `call_w${at}`, title: `Parser ${at + 1} fix`, brief: `Worker brief ${at + 1}.`, working: [`Reading parser ${at + 1} and its grammar tables`, "ok"][Number(at === 6)] ?? "" }))
/** The workers as the dock lists them: the newest first. */
const SHOWN = WORKERS.toReversed()
const JOB = { id: "jnar01", note: "Build the parsers.", command: "bun run build" }

const Session = Schema.Struct({ sessionID: Schema.String })
/** The wake server's stand-in: no wakes, and one job running from the epoch. */
const wakes: Rpc = (call) => {
  if (call.rpcID !== WAKES.id) return Option.none()
  if (call.method === "pending") return Option.some({ now: App.EPOCH, entries: [], notices: [] })
  if (call.method !== "jobs") return Option.none()
  return Schema.decodeUnknownOption(Session)(call.input).pipe(
    Option.map(({ sessionID }) => ({
      now: App.EPOCH,
      jobs: [
        { ...JOB, sessionID, cwd: "/nonexistent/loop-probe-x", setAt: App.EPOCH, startedAt: App.EPOCH, logTail: "", state: "running" } satisfies JobShown,
      ],
    })),
  )
}

const model: Model = ({ text: prompt, step }) => {
  if (prompt === ASK)
    return (
      [
        WORKERS.map((worker) =>
          subagent({ id: worker.id, input: { agent: "general", description: worker.title, prompt: worker.brief, background: true }, title: worker.title, agent: "general", model: MODEL_REF }),
        ),
        [text(STARTED)],
      ][step] ?? []
    )
  const worker = WORKERS.find((each) => prompt.includes(each.brief))
  if (worker && step === 0) return [text(worker.working), stall]
  return []
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The dock's tab line. */
const tabLine = (frame: ReadonlyArray<string>) => frame.find((line) => /◆ \d+ subagents?/.test(line)) ?? ""
/** Everything from the tab line down: the dock's rows and its hint line. */
const dock = (frame: ReadonlyArray<string>) => frame.slice(Math.max(0, frame.indexOf(tabLine(frame))))
/** The dock holding the keys: its hints show. */
const holds = (frame: ReadonlyArray<string>) => dock(frame).some((line) => /Down rows|Enter open|Esc back/.test(line))
/** The workers whose rows the dock draws. */
const rows = (frame: ReadonlyArray<string>) => SHOWN.filter((worker) => has(worker.title)(dock(frame)))
/** The job's row on a phone cuts its name at its end, and moves the rest of it: its first words stay put. */
const jobRow = (frame: ReadonlyArray<string>) => dock(frame).some((line) => line.includes(JOB.note.slice(0, 12)))
/** A worker's row on screen, its y, or none. */
const rowOf = (frame: ReadonlyArray<string>, title: string) => frame.findIndex((line) => line.includes(title) && !line.includes("┃"))
const lineOf = (frame: ReadonlyArray<string>, title: string) => frame[rowOf(frame, title)] ?? ""
/** A row's lead (its name and track) and the rest after it. */
const LEAD = /^(.*?[●◆○]──[●◆○]──[●◆○] {2})(.*)$/
const leadOf = (line: string) => LEAD.exec(line)?.[1] ?? ""
const restOf = (line: string) => LEAD.exec(line)?.[2] ?? ""
/** A line with its digits masked: the time column turns every second, the marquee and the hand do not. */
const masked = (line: string) => line.replace(/\d/g, "#")
/** The cell a count starts at on the tab line, a cell into it. */
const tabCell = (frame: ReadonlyArray<string>, shown: string) => {
  const line = tabLine(frame)
  return { x: Array.from(line.slice(0, line.indexOf(shown))).length + 1, y: frame.indexOf(line) }
}
/** The marquee's timers set so far: the strip's `every 250`. */
const marquees = (tui: App.Tui) => tui.trace().filter((entry) => entry.kind === "timer" && entry.value === "every 250").length
const STEP_MS = 250
const LONG = SHOWN[0]!
const SHORT = WORKERS[6]!

type Shot = { readonly text: ReadonlyArray<string>; readonly timers: number }

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-dock-marquee", seed, model, title: () => "parsers", rpc: wakes }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<string, Shot>()
      const save = (name: string) => Effect.sync(() => shots.set(name, { text: tui.text(), timers: marquees(tui) }))
      /** The frames of `count` marquee steps from now. */
      const steps = (name: string, count: number) =>
        Effect.gen(function* () {
          for (let at = 0; at < count; at++) {
            yield* save(`${name}-${at}`)
            yield* tui.advance(STEP_MS)
          }
        })
      const click = (shown: string) =>
        Effect.gen(function* () {
          const at = tabCell(tui.text(), shown)
          yield* tui.mouse({ action: "down", ...at })
          yield* tui.mouse({ action: "up", ...at })
        })
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("started", (frame) => has(STARTED)(frame) && has("8 subagents")(frame) && has("1 job")(frame))
      yield* tui.advance(500)
      yield* save("rest")
      // L4: a click on `1 job`: the Jobs tab's rows, without Down.
      yield* click("1 job")
      yield* tui.until("the job's row", jobRow)
      yield* save("job-click")
      // Up from the tab line: hidden again.
      yield* tui.press({ name: "up" })
      yield* tui.until("hidden", (frame) => !jobRow(frame) && !holds(frame))
      yield* tui.advance(500)
      yield* save("job-up")
      // A click on the subagents count: their rows.
      yield* click("8 subagents")
      yield* tui.until("the subagents' rows", (frame) => rows(frame).length === 6)
      yield* save("subagents-click")
      yield* tui.press({ name: "escape" })
      yield* tui.until("hidden", (frame) => rows(frame).length === 0 && !holds(frame))
      yield* tui.advance(500)
      yield* save("hidden")
      // Down onto the tab line: the rows show; Down into them: the same rows.
      yield* tui.press({ name: "down" })
      yield* tui.until("the tab line's rows", (frame) => rows(frame).length === 6)
      // L3 first, while the marquee rests at its start: a sideways step right over the long row moves it four cells.
      yield* save("tab-line")
      yield* tui.mouse({ action: "scroll", direction: "right", x: 10, y: rowOf(tui.text(), LONG.title) })
      yield* save("wheel-right")
      yield* steps("held", 12)
      // shift+→ on the caret's row moves it four more.
      yield* tui.press({ name: "down" })
      yield* tui.until("the first row", (frame) => dock(frame).some((line) => line.includes("Enter open")))
      yield* save("row")
      yield* tui.press({ name: "right", shift: true })
      yield* save("shift-right")
      // The wheel down twice takes the long row out of view, up twice brings it back: its hold is gone, it moves again.
      const y = rowOf(tui.text(), SHOWN[3]!.title)
      yield* tui.mouse({ action: "scroll", direction: "down", x: 10, y })
      yield* tui.mouse({ action: "scroll", direction: "down", x: 10, y })
      yield* tui.until("the long row out of view", (frame) => rowOf(frame, LONG.title) < 0)
      yield* save("out")
      yield* tui.mouse({ action: "scroll", direction: "up", x: 10, y })
      yield* tui.mouse({ action: "scroll", direction: "up", x: 10, y })
      yield* tui.until("the long row back", (frame) => rowOf(frame, LONG.title) >= 0)
      yield* steps("back", 48)
      // Up from the first row: the tab line, the rows still shown; Up again: hidden.
      yield* tui.press({ name: "up" })
      yield* tui.advance(300)
      yield* save("up-row")
      yield* tui.press({ name: "up" })
      yield* tui.until("hidden again", (frame) => rows(frame).length === 0)
      yield* tui.advance(2_000)
      yield* save("up-tabs")
      // → along the tab line from a fresh Down: the job's rows without Down.
      yield* tui.press({ name: "down" })
      yield* tui.until("the tab line's rows", (frame) => rows(frame).length === 6)
      yield* tui.press({ name: "right" })
      yield* tui.until("the job's row", jobRow)
      yield* save("right")
      yield* tui.press({ name: "escape" })
      yield* tui.until("hidden", (frame) => !jobRow(frame) && rows(frame).length === 0)
      // A little wider, still a phone: the row that says "ok" fits, the long one does not.
      yield* tui.resize(57, 44)
      yield* tui.advance(300)
      yield* tui.press({ name: "down" })
      yield* tui.until("the tab line's rows", (frame) => rows(frame).length === 6)
      yield* steps("fit", 24)
      yield* tui.press({ name: "escape" })
      yield* tui.until("hidden", (frame) => rows(frame).length === 0)
      // L5: wide, the rows show and none moves: no marquee timer.
      yield* tui.resize(140, 44)
      yield* tui.until("wide rows", (frame) => rows(frame).length === 6)
      yield* tui.advance(2_000)
      yield* save("wide")
      yield* tui.resize(45, 44)
      yield* tui.until("a phone again", (frame) => rows(frame).length === 0)
      return (name: string): Shot => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => ({ text: [], timers: -1 }))
    }),
  )

/** The scenario at `seed`, played once a seed (the tests read the same run). */
const played = new Map<number, (name: string) => Shot>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })
const texts = (shot: (name: string) => Shot, name: string, count: number) => Array.from({ length: count }, (_, at) => shot(`${name}-${at}`).text)

seeded("L4: on a phone a click on a count, or the caret on a tab, shows that tab's rows without Down; Up or Escape from the tab line hides them", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    expect(rows(shot("rest").text)).toEqual([])
    expect(jobRow(shot("job-click").text)).toBe(true)
    expect(jobRow(shot("job-up").text)).toBe(false)
    expect(rows(shot("job-up").text)).toEqual([])
    // The tab's rows are the ones Down into them shows.
    expect(rows(shot("subagents-click").text).map((worker) => worker.title)).toEqual(SHOWN.slice(0, 6).map((worker) => worker.title))
    expect(rows(shot("tab-line").text)).toEqual(rows(shot("row").text))
    expect(rows(shot("hidden").text)).toEqual([])
    // Up from the first row: the tab line, the rows still shown; Up from there hides them.
    expect(rows(shot("up-row").text).length).toBe(6)
    expect(rows(shot("up-tabs").text)).toEqual([])
    expect(jobRow(shot("right").text)).toBe(true)
  }),
)

seeded("L2: a row that does not fit keeps its name and track put, and moves the rest a cell a step until every word is read; the row that fits never moves", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    const frames = texts(shot, "back", 48)
    const long = frames.map((frame) => lineOf(frame, LONG.title))
    // The lead never moves: the name and the track in the same cells; the stage word is not on a phone's row.
    expect(new Set(long.map(leadOf)).size).toBe(1)
    expect(leadOf(long[0]!)).toContain(LONG.title)
    expect(long[0]).not.toContain("implement")
    // Over the cycle the status is read whole: its start at the rest, its end at the far end.
    const status = LONG.working
    expect(long.some((line) => restOf(line).includes(status.slice(0, 12)))).toBe(true)
    expect(long.some((line) => restOf(line).endsWith(status.slice(-12)))).toBe(true)
    // It moves a cell a step: consecutive frames differ by at most one cell's shift.
    expect(new Set(long.map((line) => masked(restOf(line)))).size).toBeGreaterThan(10)
    // A little wider, the row that fits says all it says in every frame, in the same cells, while the long one moves.
    const fit = texts(shot, "fit", 24)
    const short = fit.map((frame) => lineOf(frame, SHORT.title))
    expect(new Set(short.map(masked)).size).toBe(1)
    expect(short[0]).toMatch(/ok$/)
    expect(new Set(fit.map((frame) => masked(lineOf(frame, LONG.title)))).size).toBeGreaterThan(2)
  }),
)

seeded("L3: a sideways step over a row, or shift+→ on the caret's row, moves it four cells and holds it; out of view and back, it moves again", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    const before = restOf(lineOf(shot("tab-line").text, LONG.title))
    const after = restOf(lineOf(shot("wheel-right").text, LONG.title))
    expect(masked(after).startsWith(masked(before).slice(4))).toBe(true)
    expect(masked(after)).not.toBe(masked(before))
    // Held: the marquee leaves it while another row moves.
    const held = texts(shot, "held", 12)
    expect(new Set(held.map((frame) => masked(lineOf(frame, LONG.title)))).size).toBe(1)
    expect(new Set(held.map((frame) => masked(lineOf(frame, SHOWN[2]!.title)))).size).toBeGreaterThan(1)
    const row = restOf(lineOf(shot("row").text, LONG.title))
    const shifted = restOf(lineOf(shot("shift-right").text, LONG.title))
    expect(masked(shifted).startsWith(masked(row).slice(4))).toBe(true)
    expect(masked(shifted)).not.toBe(masked(row))
    expect(rowOf(shot("out").text, LONG.title)).toBe(-1)
    // Back in view it starts again from the marquee's own place: it moves.
    const back = texts(shot, "back", 48).map((frame) => masked(lineOf(frame, LONG.title)))
    expect(new Set(back).size).toBeGreaterThan(2)
  }),
)

seeded("L5: one marquee timer for the strip at 250 ms, none while the dock is hidden or no row moves", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    // Hidden, or no rows: no timer.
    expect(shot("rest").timers).toBe(0)
    // The job's row moves on a phone too: its tab's list sets one timer, and Up mounts it away without another.
    expect(shot("job-click").timers).toBe(1)
    expect(shot("job-up").timers).toBe(1)
    // The subagents' rows on screen: one timer for the whole strip, however many rows move.
    expect(shot("subagents-click").timers).toBe(2)
    expect(shot("hidden").timers).toBe(2)
    // Shown again: one more; a hand holding one row sets none, the others still move on the same timer.
    expect(shot("tab-line").timers).toBe(3)
    expect(shot("held-11").timers).toBe(3)
    expect(shot("back-47").timers).toBe(3)
    // Down onto the tab line shows the subagents again (one more), → to the Jobs tab mounts its list (one more).
    expect(shot("right").timers).toBe(5)
    // A little wider, the subagents' rows on the tab line again: one more.
    expect(shot("fit-0").timers).toBe(6)
    // Wide: the rows show, none moves, no timer set.
    expect(shot("wide").timers).toBe(6)
  }),
)

App.closeTest()
